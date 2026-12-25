// 职责：已打开的空白草稿被再次“新建”时，聚焦输入框并播放一次落锤反馈，避免点击看似无效。
// 边界：只渲染在草稿输入框的表面内；事件来自 lib/openDraftReveal，动画来自 ImpactFrame。
// 不变量：触屏上不抢焦点，以免弹出键盘；没有事件时不渲染任何节点。
import { useEffect, useState } from "react";

import type { DraftId } from "../../composerDraftStore";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { subscribeOpenDraftReveal } from "../../lib/openDraftReveal";
import { ImpactFrame } from "../ImpactFrame";

export function OpenDraftReveal(props: {
  readonly draftId: DraftId;
  readonly focusComposer: () => void;
}) {
  const { draftId, focusComposer } = props;
  const isCoarsePointer = useMediaQuery({ pointer: "coarse" });
  const [nonce, setNonce] = useState(0);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- subscribes to new-thread requests that land on this already open draft
  useEffect(
    () =>
      subscribeOpenDraftReveal(draftId, () => {
        if (!isCoarsePointer) focusComposer();
        setNonce((current) => current + 1);
      }),
    [draftId, focusComposer, isCoarsePointer],
  );
  return <ImpactFrame nonce={nonce} />;
}
