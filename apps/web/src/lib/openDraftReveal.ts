// 职责：用户新建对话、而该空白草稿已在屏幕上时，通知它的输入框给出可见回应。
// 边界：只传递事件，不读写草稿；由 useHandleNewThread 发出，由草稿的输入框订阅。
// 不变量：只在没有发生路由跳转时发出；只有同一 draftId 的输入框会响应。
import type { DraftId } from "../composerDraftStore";

const listeners = new Set<(draftId: DraftId) => void>();

export function revealOpenDraft(draftId: DraftId): void {
  for (const listener of listeners) listener(draftId);
}

export function subscribeOpenDraftReveal(draftId: DraftId, onReveal: () => void): () => void {
  const listener = (revealed: DraftId) => {
    if (revealed === draftId) onReveal();
  };
  listeners.add(listener);
  return () => listeners.delete(listener);
}
