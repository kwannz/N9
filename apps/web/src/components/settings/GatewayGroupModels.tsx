import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type GatewayAccountId,
  type NoexpGroupStatus,
} from "@n9tools/contracts";
import { formatGatewayAccountBalance } from "@n9tools/shared/usageFormat";
import { plural, useGT, useLocale } from "gt-react";
import { XIcon } from "lucide-react";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";

const COLLAPSED_MODEL_COUNT = 8;

/** Model ids each signed-in group offers, with ids the user added earlier removable per group. */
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
    serverEnvironment.gatewaySetCustomModels.permissionAtom(environmentId),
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
  const setCustomModels = useAtomCommand(serverEnvironment.gatewaySetCustomModels, {
    reportFailure: false,
  });
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const custom = group.customModels ?? [];
  const customSet = new Set(custom);
  // Custom ids lead and never collapse, so each stays removable.
  const listed = (group.models ?? []).filter((model) => !customSet.has(model));
  const models = [...custom, ...listed];
  // Until the re-queried status lands, `custom` is stale and a second save would drop the first.
  const busy = pending || refreshing;
  const visible = expanded ? models : models.slice(0, custom.length + COLLAPSED_MODEL_COUNT);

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
      return;
    }
    onChanged();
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
            {gt`This month ${{ amount: formatGatewayAccountBalance(gateway, group.monthSpend, locale) }}`}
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
      {error ? <div className="text-destructive">{error}</div> : null}
    </li>
  );
}
