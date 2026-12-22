// 职责：为命令面板“添加项目 → SSH 主机”这一步生成主机行（已保存的 SSH 环境、~/.ssh/config 与 known_hosts 发现的主机、手动输入的 user@host[:port]）。
// 边界：纯函数，不触达 desktop bridge / 连接注册表；连接与项目创建由 CommandPalette.tsx 复用既有 SSH 环境机制完成。
// 不变量：每个已保存 SSH 环境恰好出现一次；与已保存环境同名/同址的发现主机不重复列出；行 key 唯一；手动行被隐藏时，必有一行的标签或地址与输入完全相同（不会搜不到）。
import type {
  DesktopDiscoveredSshHost,
  DesktopSshEnvironmentTarget,
  EnvironmentId,
} from "@n9tools/contracts";

import { parseManualDesktopSshTarget } from "./settings/ConnectionsSettings.logic";

export interface SavedSshEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly target: DesktopSshEnvironmentTarget;
}

export type AddProjectSshHostChoice =
  | {
      readonly kind: "environment";
      readonly key: string;
      readonly label: string;
      readonly address: string;
      readonly environment: SavedSshEnvironment;
    }
  | {
      readonly kind: "discovered";
      readonly key: string;
      readonly label: string;
      readonly address: string;
      readonly host: DesktopDiscoveredSshHost;
    }
  | {
      readonly kind: "manual";
      readonly key: string;
      readonly label: string;
      readonly address: string;
      readonly target: DesktopSshEnvironmentTarget;
    };

export function buildAddProjectSshHostChoices(input: {
  readonly hosts: ReadonlyArray<DesktopDiscoveredSshHost>;
  readonly savedEnvironments: ReadonlyArray<SavedSshEnvironment>;
  readonly manualTarget: DesktopSshEnvironmentTarget | null;
  readonly formatAddress: (target: DesktopSshEnvironmentTarget) => string;
}): {
  readonly hosts: ReadonlyArray<AddProjectSshHostChoice>;
  readonly manual: AddProjectSshHostChoice | null;
} {
  const { formatAddress } = input;
  const savedByName = new Map<string, SavedSshEnvironment>();
  for (const saved of input.savedEnvironments) {
    for (const name of [saved.target.alias, formatAddress(saved.target)]) {
      if (!savedByName.has(name)) savedByName.set(name, saved);
    }
  }

  const choices: AddProjectSshHostChoice[] = [];
  const listedEnvironments = new Set<EnvironmentId>();
  const listedKeys = new Set<string>();
  const pushEnvironment = (saved: SavedSshEnvironment) => {
    if (listedEnvironments.has(saved.environmentId)) return;
    listedEnvironments.add(saved.environmentId);
    const key = `environment:${saved.environmentId}`;
    listedKeys.add(key);
    choices.push({
      kind: "environment",
      key,
      label: saved.label,
      address: formatAddress(saved.target),
      environment: saved,
    });
  };

  for (const host of input.hosts) {
    const address = formatAddress(host);
    // An ssh-config alias carries its own settings, so only a known_hosts entry matches by address.
    const saved =
      savedByName.get(host.alias) ??
      (host.source === "known-hosts" ? savedByName.get(address) : undefined);
    if (saved) {
      pushEnvironment(saved);
      continue;
    }
    const key = `host:${host.source}:${host.alias}:${host.port ?? ""}`;
    if (listedKeys.has(key)) continue;
    listedKeys.add(key);
    choices.push({ kind: "discovered", key, label: host.alias, address, host });
  }
  for (const saved of input.savedEnvironments) pushEnvironment(saved);

  const manual = input.manualTarget;
  if (manual === null) return { hosts: choices, manual: null };
  const manualAddress = formatAddress(manual);
  // Hide the typed row only behind a row shown under the same text; an alias match alone would
  // drop `root@host:22` for a bare known_hosts `host` that the search then filters out too.
  const alreadyListed = choices.some(
    (choice) => choice.address === manualAddress || choice.label === manualAddress,
  );
  return {
    hosts: choices,
    manual: alreadyListed
      ? null
      : {
          kind: "manual",
          key: "manual",
          label: manualAddress,
          address: manualAddress,
          target: manual,
        },
  };
}

/** What the user typed as a new host (`host`, `user@host`, `user@host:port`), or null when it is not one. */
export function parseSshHostQuery(query: string): DesktopSshEnvironmentTarget | null {
  const trimmed = query.trim();
  if (trimmed.length === 0 || /\s/u.test(trimmed)) return null;
  try {
    return parseManualDesktopSshTarget({ host: trimmed, username: "", port: "" });
  } catch {
    return null;
  }
}
