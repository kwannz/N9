/**
 * 职责：列出因某个客户端的访问结束而更换的触发地址，写明是谁引起的，给出新地址供复制，处理完可逐条移除。
 * 边界：只在“共享与访问”页使用，数据与移除命令来自 authEnvironment；不负责更换地址。
 * 不变量：没有更换过时不渲染任何内容；只对能管理访问权限的会话挂载。
 */
import type { AuthChangedTriggerAddress, EnvironmentId } from "@n9tools/contracts";
import { webhookAddress } from "@n9tools/client-runtime/webhook-address";
import { CheckIcon, CopyIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { authEnvironment } from "~/state/auth";
import { useEnvironmentHttpBaseUrl } from "~/state/environments";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { formatAccessTimestamp } from "./ConnectionsSettings.logic";
import { ITEM_ROW_CLASSNAME } from "./itemRows";
import { SettingsSection } from "./settingsLayout";

export function ChangedTriggerAddresses({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(
    authEnvironment.changedTriggerAddresses({ environmentId, input: {} }),
    m,
  );
  const dismiss = useAtomCommand(authEnvironment.dismissTriggerAddress, {
    label: "dismiss changed webhook address",
  });
  const changes = query.data?.changes ?? [];
  if (changes.length === 0) return null;
  return (
    <SettingsSection id="changed-trigger-addresses" title={gt`Webhook addresses that changed`}>
      <div className={ITEM_ROW_CLASSNAME}>
        <p className="text-xs text-muted-foreground">
          <T>
            Someone whose access ended knew the old addresses, so they no longer work. Give the new
            ones to whatever calls them.
          </T>
        </p>
      </div>
      {changes.map((change) => (
        <ChangedAddressRow
          key={`${change.kind}:${change.id}:${change.changedAt}`}
          environmentId={environmentId}
          change={change}
          onDone={async () => {
            const { kind, id, changedAt } = change;
            const result = await dismiss({ environmentId, input: { kind, id, changedAt } });
            if (result._tag === "Success") query.refresh();
          }}
        />
      ))}
    </SettingsSection>
  );
}

function ChangedAddressRow({
  environmentId,
  change,
  onDone,
}: {
  readonly environmentId: EnvironmentId;
  readonly change: AuthChangedTriggerAddress;
  readonly onDone: () => Promise<void>;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const httpBaseUrl = useEnvironmentHttpBaseUrl(environmentId);
  const { address, copyable } = webhookAddress({ ...change, hasSecret: false }, httpBaseUrl, m);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "webhook URL",
      unavailableMessage: msg("Clipboard API is unavailable while copying webhook URL."),
      failureMessage: msg("Failed to copy webhook URL to the clipboard."),
    },
  });
  const name = change.clientLabel ?? gt`an unnamed client`;
  const time = formatAccessTimestamp(change.changedAt, timestampFormat);
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className="space-y-2">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-medium text-foreground">{change.name}</h3>
          <p className="text-xs text-muted-foreground">
            {
              {
                revoked: gt`Changed ${{ time }}: access for ${{ name }} was revoked`,
                left: gt`Changed ${{ time }}: ${{ name }} removed this environment or linked again`,
                narrowed: gt`Changed ${{ time }}: ${{ name }} paired again with less access`,
              }[change.reason]
            }
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
          <Input
            readOnly
            aria-label={gt`New address of ${{ name: change.name }}`}
            value={address}
            onFocus={(event) => event.currentTarget.select()}
          />
          <Button
            size="sm"
            variant="outline"
            disabled={!copyable}
            onClick={() => copyToClipboard(address, undefined)}
          >
            {isCopied ? <CheckIcon /> : <CopyIcon />}
            {isCopied ? gt`Copied` : gt`Copy`}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => void onDone()}>
            <T>Done</T>
          </Button>
        </div>
      </div>
    </div>
  );
}
