import { useAtomValue } from "@effect/atom-react";
import {
  GATEWAY_ACCOUNTS,
  type EnvironmentId,
  type GatewayAccountId,
  type NoexpGroupStatus,
} from "@n9tools/contracts";
import { formatCurrency } from "@n9tools/shared/usageFormat";
import { plural, useGT, useLocale } from "gt-react";
import { XIcon } from "lucide-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";

const COLLAPSED_MODEL_COUNT = 8;
const MAX_CUSTOM_MODELS = 100;
const MAX_MODEL_ID_LENGTH = 200;

/** Model ids each signed-in group offers, with the user's own ids added or removed per group. */
export function GatewayGroupModels({
  environmentId,
  gateway,
  groups,
  refreshing,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly gateway: GatewayAccountId;
  readonly groups: ReadonlyArray<NoexpGroupStatus>;
  readonly refreshing: boolean;
  readonly onChanged: () => void;
}) {
  const canEdit = useAtomValue(
    serverEnvironment.noexpSetCustomModels.permissionAtom(environmentId),
  );
  if (groups.length === 0) return null;
  return (
    <ul className="space-y-3">
      {groups.map((group) => (
        <GatewayGroupRow
          key={group.groupId}
          environmentId={environmentId}
          gateway={gateway}
          group={group}
          canEdit={canEdit}
          refreshing={refreshing}
          onChanged={onChanged}
        />
      ))}
    </ul>
  );
}

function GatewayGroupRow({
  environmentId,
  gateway,
  group,
  canEdit,
  refreshing,
  onChanged,
}: {
  readonly environmentId: EnvironmentId;
  readonly gateway: GatewayAccountId;
  readonly group: NoexpGroupStatus;
  readonly canEdit: boolean;
  readonly refreshing: boolean;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const setCustomModels = useAtomCommand(serverEnvironment.noexpSetCustomModels, {
    reportFailure: false,
  });
  const [draft, setDraft] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const custom = group.customModels ?? [];
  const customSet = new Set(custom);
  // Custom ids lead and never collapse, so one just added is always in view.
  const listed = (group.models ?? []).filter((model) => !customSet.has(model));
  const models = [...custom, ...listed];
  // Until the re-queried status lands, `custom` is stale and a second save would drop the first.
  const busy = pending || refreshing;
  const visible = expanded ? models : models.slice(0, custom.length + COLLAPSED_MODEL_COUNT);
  const trimmed = draft.trim();
  const canAdd =
    !busy &&
    trimmed !== "" &&
    !models.includes(trimmed) &&
    !custom.includes(trimmed) &&
    custom.length < MAX_CUSTOM_MODELS;

  const save = async (next: ReadonlyArray<string>) => {
    setPending(true);
    setError(null);
    const result = await setCustomModels({
      environmentId,
      input: { gateway, groupId: group.groupId, models: [...next] },
    });
    setPending(false);
    if (result._tag !== "Success") {
      setError(gt`Couldn't update the custom models. Try again.`);
      return false;
    }
    onChanged();
    return true;
  };

  const add = async () => {
    if (!canAdd) return;
    if (await save([...custom, trimmed])) setDraft("");
  };

  return (
    <li className="space-y-1.5 text-xs">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium text-foreground">{group.label}</span>
        {group.state === "invalid" ? (
          <Badge variant="error" size="sm">
            {gt`Key rejected`}
          </Badge>
        ) : group.state === "unavailable" ? (
          <Badge variant="warning" size="sm">
            {gt({ context: "gateway key state" })`Unavailable`}
          </Badge>
        ) : null}
        {group.monthSpend !== null ? (
          <span className="text-muted-foreground">
            {gt`This month ${{ amount: formatCurrency(group.monthSpend, GATEWAY_ACCOUNTS[gateway].currency, locale) }}`}
          </span>
        ) : null}
        <span className="text-muted-foreground">
          {gt`${{ count: models.length }} ${plural({ count: models.length }, { one: "model", other: "models" })}`}
        </span>
      </div>
      {models.length === 0 ? (
        <div className="text-muted-foreground">{gt`No models listed for this group.`}</div>
      ) : (
        <ul
          className="flex flex-wrap gap-1"
          aria-label={gt`Model ids for ${{ group: group.label }}`}
        >
          {visible.map((model) => {
            const isCustom = customSet.has(model);
            return (
              <li
                key={model}
                className={
                  isCustom
                    ? "inline-flex max-w-full items-center gap-1 rounded-sm border border-dashed border-info/40 px-1.5 py-0.5"
                    : "inline-flex max-w-full items-center gap-1 rounded-sm border border-border px-1.5 py-0.5"
                }
              >
                <span className="truncate font-mono text-foreground select-all">{model}</span>
                {isCustom ? (
                  <Badge variant="info" size="sm">
                    {gt({ context: "user-added model id" })`Custom`}
                  </Badge>
                ) : null}
                {isCustom && canEdit ? (
                  <Button
                    size="icon-tiny"
                    variant="ghost-muted"
                    aria-label={gt`Remove ${{ model }}`}
                    disabled={busy}
                    onClick={() => void save(custom.filter((id) => id !== model))}
                  >
                    <XIcon />
                  </Button>
                ) : null}
              </li>
            );
          })}
          {listed.length > COLLAPSED_MODEL_COUNT ? (
            <li className="inline-flex items-center">
              <InlineButton tone="muted" onClick={() => setExpanded(!expanded)}>
                {expanded ? gt`Show less` : gt`Show all (${{ count: models.length }})`}
              </InlineButton>
            </li>
          ) : null}
        </ul>
      )}
      {canEdit ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <Input
            className="min-w-40 flex-1"
            size="sm"
            placeholder={gt`Custom model id`}
            aria-label={gt`Custom model id for ${{ group: group.label }}`}
            autoComplete="off"
            spellCheck={false}
            maxLength={MAX_MODEL_ID_LENGTH}
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              setError(null);
            }}
            disabled={busy}
          />
          <Button type="submit" size="sm" variant="outline" disabled={!canAdd}>
            {pending ? gt`Saving…` : gt({ context: "add a custom model id" })`Add`}
          </Button>
        </form>
      ) : null}
      {error ? <div className="text-destructive">{error}</div> : null}
    </li>
  );
}
