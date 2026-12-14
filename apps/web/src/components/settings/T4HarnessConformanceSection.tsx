// 职责：T4 Harness 实例设置里的准入测试区间：选模型、跑全部探针或只跑 C11，并展示档位与失败项。
// 边界：只经 serverEnvironment.runT4HarnessConformance 调用服务端；显示逻辑在 *.logic.ts。
// 不变量：运行中禁用两个入口；无 operate 权限或只读时不发请求；失败时显示原因而不是静默。

import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ProviderInstanceId,
} from "@t4tools/contracts";
import { errorDisplayMessage } from "@t4tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t4tools/client-runtime/state/runtime";
import { useState } from "react";
import { msg, T, useGT, useMessages, Var } from "gt-react";

import { useAtomCommand } from "../../state/use-atom-command";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";
import {
  type ConformanceActionKind,
  type ConformanceResultSummary,
  conformanceActionView,
  conformanceProbeCount,
  probesForConformanceAction,
  reconcileConformanceModel,
  summarizeConformanceResult,
  t4HarnessConformanceModels,
} from "./T4HarnessConformanceSection.logic";

function ConformanceResult({ summary }: { readonly summary: ConformanceResultSummary }) {
  const gt = useGT();
  return (
    <div className="grid gap-1.5 rounded-lg border border-border/70 p-2.5 text-xs">
      <p className="font-medium text-foreground">
        {summary.tier === null ? (
          <T>Workflow authoring check</T>
        ) : (
          <T>
            Tier <Var>{summary.tier}</Var>
          </T>
        )}
      </p>
      {summary.failedProbes.length > 0 ? (
        <ul className="grid gap-1">
          {summary.failedProbes.map((failed) => (
            <li key={failed.probe} className="flex min-w-0 gap-1.5">
              <code className="shrink-0 font-mono text-2xs text-foreground">{failed.probe}</code>
              <span className="min-w-0 [overflow-wrap:anywhere] text-muted-foreground">
                {failed.reason}
              </span>
            </li>
          ))}
        </ul>
      ) : summary.tier === null ? null : (
        <p className="text-muted-foreground">
          <T>All checked probes passed.</T>
        </p>
      )}
      {summary.c11 === null ? null : (
        <p className={summary.c11.verdict === "pass" ? "text-muted-foreground" : "text-warning"}>
          {summary.c11.verdict === "pass" ? (
            <T>Workflow authoring (C11): passed.</T>
          ) : (
            gt`Workflow authoring (C11) failed: ${{ reason: summary.c11.reason }}`
          )}
        </p>
      )}
      <p className="text-muted-foreground">
        {gt`${{ probes: summary.probeCount }} probes · about ${{ estimated: summary.estimatedTokens }} tokens estimated · ${{ used: summary.tokens }} used · ${{ seconds: (summary.durationMs / 1000).toFixed(1) }}s`}
      </p>
    </div>
  );
}

export function T4HarnessConformanceSection(props: {
  readonly instanceId: ProviderInstanceId;
  readonly config: unknown;
  readonly environmentId: EnvironmentId | undefined;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const run = useAtomCommand(serverEnvironment.runT4HarnessConformance);
  const canRun = useEnvironmentScope(props.environmentId ?? null, AuthOrchestrationOperateScope);
  const models = t4HarnessConformanceModels(props.config);
  const [selectedModel, setSelectedModel] = useState(() => models[0] ?? "");
  const [runningKind, setRunningKind] = useState<ConformanceActionKind | null>(null);
  const [summary, setSummary] = useState<ConformanceResultSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const model = reconcileConformanceModel(models, selectedModel);
  const view = conformanceActionView({
    running: runningKind !== null,
    canRun: canRun && !props.readOnly,
    model,
    probeCount: conformanceProbeCount(runningKind ?? "all"),
  });
  if (props.environmentId === undefined) return null;
  const environmentId = props.environmentId;

  const execute = async (kind: ConformanceActionKind) => {
    if (runningKind !== null || view.primaryDisabled) return;
    setRunningKind(kind);
    setSummary(null);
    setError(null);
    const probes = probesForConformanceAction(kind);
    const outcome = await run({
      environmentId,
      input: {
        instanceId: props.instanceId,
        model,
        ...(probes === undefined ? {} : { probes }),
      },
    });
    if (outcome._tag === "Success") {
      setSummary(summarizeConformanceResult(outcome.value));
    } else if (!isAtomCommandInterrupted(outcome)) {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(outcome), messages) ??
          messages(msg("The conformance check failed.")),
      );
    }
    setRunningKind(null);
  };

  return (
    <SettingsRow
      title={gt`Model admission`}
      description={
        <T>
          Runs the conformance probes against this instance's endpoint and records the result. The
          probes spend tokens on the API key saved for this instance.
        </T>
      }
      control={
        <div className="flex w-full flex-col items-stretch gap-2">
          <Select value={model} onValueChange={(value) => setSelectedModel(String(value))}>
            <SelectTrigger
              size="sm"
              aria-label={gt`Model to check`}
              className="min-w-0 max-w-full"
              disabled={models.length === 0 || runningKind !== null}
            >
              <SelectValue>
                {(value: string | null) => value ?? gt`No models configured`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {models.map((slug) => (
                <SelectItem key={slug} value={slug}>
                  {slug}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={view.primaryDisabled}
              onClick={() => void execute("all")}
            >
              {runningKind === "all" ? <Spinner /> : null}
              <T>Check this model</T>
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={view.c11Disabled}
              onClick={() => void execute("c11")}
            >
              {runningKind === "c11" ? <Spinner /> : null}
              <T>Check workflow authoring (C11)</T>
            </Button>
          </div>
        </div>
      }
    >
      {models.length === 0 ? (
        <p className="text-xs text-warning">
          <T>Add a model to this instance before running admission tests.</T>
        </p>
      ) : null}
      {view.running === null ? null : (
        <p aria-live="polite" className="text-xs text-muted-foreground">
          {gt`Running ${{ count: view.running.probeCount }} probes…`}
        </p>
      )}
      {error === null ? null : (
        <p role="alert" className="text-xs text-warning [overflow-wrap:anywhere]">
          {error}
        </p>
      )}
      {summary === null ? null : <ConformanceResult summary={summary} />}
    </SettingsRow>
  );
}
