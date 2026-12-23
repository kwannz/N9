// 职责：Bot 创建对话框的单一全局宿主状态，供侧栏与命令面板共同打开。
// 边界：只保存打开请求，不执行 RPC。
import type { EnvironmentId } from "@n9tools/contracts";
import { create } from "zustand";

export interface BotCreateDialogRequest {
  readonly environmentId: EnvironmentId;
  readonly key: number;
}

export const useBotCreateDialogRequest = create<{
  request: BotCreateDialogRequest | null;
}>(() => ({ request: null }));

let nextKey = 0;

export function openBotCreateDialog(environmentId: EnvironmentId): void {
  nextKey += 1;
  useBotCreateDialogRequest.setState({ request: { environmentId, key: nextKey } });
}

export function closeBotCreateDialog(): void {
  useBotCreateDialogRequest.setState({ request: null });
}

/** The same request while the host is closing it; an ignored close leaves a newer open alone. */
export function clearBotCreateDialog(request: BotCreateDialogRequest): void {
  if (useBotCreateDialogRequest.getState().request === request) {
    useBotCreateDialogRequest.setState({ request: null });
  }
}
