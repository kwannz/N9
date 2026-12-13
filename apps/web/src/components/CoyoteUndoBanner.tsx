// 职责：延迟提交的撤回条：一句话说明待提交的动作、Undo 按钮，以及一次性的倒计时进度条。
// 边界：只渲染，不持有计时器；到点提交由调用方的状态机负责，这里只按 graceMs 画进度。
// 不变量：只在动作已武装时出现；进度条只动 transform，一次播放，reduced motion 下不播。
import { Undo2Icon } from "lucide-react";
import type { ReactNode } from "react";
import { T } from "gt-react";

import { Button } from "./ui/button";
import { ComposerBanner } from "./chat/ComposerBanner";

export function CoyoteUndoBanner(props: {
  readonly graceMs: number;
  readonly onUndo: () => void;
  readonly children: ReactNode;
}) {
  return (
    <ComposerBanner.Root detached variant="warning" width="fill">
      <ComposerBanner.Row layout="wrap-actions">
        <ComposerBanner.Icon>
          <Undo2Icon />
        </ComposerBanner.Icon>
        <ComposerBanner.Content>{props.children}</ComposerBanner.Content>
        <ComposerBanner.Actions>
          <Button size="xs" variant="outline" onClick={props.onUndo}>
            <T>Undo</T>
          </Button>
        </ComposerBanner.Actions>
      </ComposerBanner.Row>
      <span
        aria-hidden
        data-slot="coyote-undo-countdown"
        className="pointer-events-none absolute inset-x-3 bottom-0.5 h-0.5 origin-left rounded-full bg-warning opacity-70 motion-safe:animate-coyote-drain"
        style={{ animationDuration: `${props.graceMs}ms` }}
      />
    </ComposerBanner.Root>
  );
}
