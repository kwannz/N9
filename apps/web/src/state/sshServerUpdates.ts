// 职责：记录仍在运行旧版 N9 服务器、更新被推迟的 SSH 主机，供通知与设置页显示。
// 边界：由 SSH 连接层写入，界面只读；不持久化，下一次连接会重新得出结果。
// 不变量：同一主机重复连接且原因不变时不产生新值，否则已关闭的通知会反复弹出。
import { sshTargetKey } from "@n9tools/client-runtime/connection";
import type {
  DesktopSshEnvironmentBootstrap,
  DesktopSshEnvironmentTarget,
  EnvironmentId,
} from "@n9tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";

type SshServerWork = NonNullable<DesktopSshEnvironmentBootstrap["serverUpdateWaiting"]>;
interface WaitingSshServerUpdate {
  readonly work: SshServerWork;
  readonly targetKey: string;
}

export const waitingSshServerUpdatesAtom = Atom.make<
  ReadonlyMap<EnvironmentId, WaitingSshServerUpdate>
>(new Map()).pipe(Atom.keepAlive, Atom.withLabel("web-waiting-ssh-server-updates"));

export function recordSshServerUpdate(
  environmentId: EnvironmentId,
  target: DesktopSshEnvironmentTarget,
  work: SshServerWork | undefined,
): void {
  const current = appAtomRegistry.get(waitingSshServerUpdatesAtom);
  const targetKey = sshTargetKey(target);
  const known = current.get(environmentId);
  if (known?.work === work && (known === undefined || known.targetKey === targetKey)) return;
  const next = new Map(current);
  if (work === undefined) next.delete(environmentId);
  else next.set(environmentId, { work, targetKey });
  appAtomRegistry.set(waitingSshServerUpdatesAtom, next);
}

/** A disconnect stops the older server, so nothing waits there any more. */
export function forgetSshServerUpdate(target: DesktopSshEnvironmentTarget): void {
  const targetKey = sshTargetKey(target);
  const current = appAtomRegistry.get(waitingSshServerUpdatesAtom);
  const next = new Map([...current].filter(([, update]) => update.targetKey !== targetKey));
  if (next.size !== current.size) appAtomRegistry.set(waitingSshServerUpdatesAtom, next);
}
