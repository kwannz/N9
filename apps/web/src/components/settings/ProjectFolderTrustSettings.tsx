// 职责：在项目设置里显示每个检出文件夹的信任状态，并能随时改成信任或不信任。
// 边界：读写都走服务端 RPC；改动对下一条消息生效，由服务端负责换会话。
// 不变量：文件夹没带任何 Agent 配置且没回答过时不显示，免得让人以为有事要处理。
import { squashAtomCommandFailure } from "@n9tools/client-runtime/state/runtime";
import { AuthTerminalOperateScope, type FolderTrust } from "@n9tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useEnvironments } from "../../state/environments";
import { filesystemEnvironment, useFilesystemReadAccess } from "../../state/filesystem";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const STATES: Record<
  FolderTrust["state"],
  { readonly label: string; readonly description: string; readonly loads: boolean }
> = {
  trusted: {
    label: msg("Trusted"),
    description: msg(
      "Agents load the settings this folder brings, and Git may run its programs. A conversation with background work loads them once that work ends or is stopped.",
    ),
    loads: true,
  },
  "in-use": {
    label: msg("In use"),
    description: msg(
      "Agents already loaded these settings before N9 asked, so they still do. You are asked once any of them changes.",
    ),
    loads: true,
  },
  undecided: {
    label: msg("Not trusted yet"),
    description: msg(
      "Claude, OpenCode, Muse Code and Antigravity leave out the settings this folder brings until you trust it.",
    ),
    loads: false,
  },
  declined: {
    label: msg("Not trusted"),
    description: msg(
      "Claude, OpenCode, Muse Code and Antigravity leave out the settings this folder brings.",
    ),
    loads: false,
  },
};

export function ProjectFolderTrustSettings({
  members,
}: {
  members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  return members
    .filter((member) => !member.isScratch)
    .map((member) => <CheckoutFolderTrust key={member.physicalProjectKey} member={member} />);
}

function CheckoutFolderTrust({ member }: { member: SidebarProjectGroupMember }) {
  const gt = useGT();
  const m = useMessages();
  const environmentId = member.environmentId;
  const { environments } = useEnvironments();
  const isConnected =
    environments.find((entry) => entry.environmentId === environmentId)?.connection.phase ===
    "connected";
  const access = useFilesystemReadAccess(environmentId);
  const canAnswer = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const query = useEnvironmentQuery(
    access.canReadFiles
      ? filesystemEnvironment.folderTrust({
          environmentId,
          input: { cwd: member.workspaceRoot },
        })
      : null,
  );
  const setTrust = useAtomCommand(filesystemEnvironment.setFolderTrust, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  // Nothing to answer for a folder that brings no settings.
  const shown =
    query.data === null
      ? []
      : [query.data, ...(query.data.separateCheckouts ?? [])].filter(
          ({ files, state }) => files.length > 0 || state !== "undecided",
        );
  if (shown.length === 0) return null;

  const save = async (cwd: string, trusted: boolean) => {
    setSaving(true);
    const result = await setTrust({ environmentId, input: { cwd, trusted } });
    setSaving(false);
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: gt`Could not save the answer for this folder`,
        ...(error instanceof Error ? { description: error.message } : {}),
      });
    }
    query.refresh();
  };

  return (
    <SettingsSection id="project-folder-trust" title={gt`Folder trust`}>
      {shown.map((trust) => (
        <SettingsRow
          key={trust.folder}
          title={
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 truncate">{trust.folder}</span>
              <Badge size="sm" variant={STATES[trust.state].loads ? "success" : "warning"}>
                {m(STATES[trust.state].label)}
              </Badge>
            </span>
          }
          description={m(STATES[trust.state].description)}
          control={
            <span className="flex gap-2">
              {trust.state === "trusted" ? null : (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={!canAnswer || !isConnected || saving}
                  onClick={() => void save(trust.folder, true)}
                >
                  <T>Trust</T>
                </Button>
              )}
              {trust.state === "declined" ? null : (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={!canAnswer || !isConnected || saving}
                  onClick={() => void save(trust.folder, false)}
                >
                  <T>Don't trust</T>
                </Button>
              )}
            </span>
          }
        >
          {trust.files.length === 0 ? null : (
            <ul className="mb-2 max-h-48 overflow-auto rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs">
              {trust.files.map((file) => (
                <li key={file.path} className="wrap-anywhere">
                  {file.path}
                </li>
              ))}
            </ul>
          )}
        </SettingsRow>
      ))}
      {canAnswer ? null : (
        <p className="px-3 py-2 text-xs text-muted-foreground sm:px-4">
          <T>This connection cannot change trust. Use a client that can use the terminal.</T>
        </p>
      )}
    </SettingsSection>
  );
}
