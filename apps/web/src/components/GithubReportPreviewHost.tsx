// 职责：错误报告发往公开仓库前的确认弹窗，原样展示服务端将要发送的 title 与 body。
// 边界：只读展示，不改内容；确认/取消回传给 githubReportPreviewQueue；默认聚焦取消，发送为次要按钮。
// 不变量：框里显示的就是服务端成品全文；关闭或 Escape 记为取消，绝不自动发送。
import { T } from "gt-react";
import { useRef, useSyncExternalStore } from "react";

import { githubReportPreviewQueue } from "../githubReportPreview";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";

export function GithubReportPreviewHost() {
  const state = useSyncExternalStore(
    githubReportPreviewQueue.subscribe,
    githubReportPreviewQueue.read,
    githubReportPreviewQueue.read,
  );
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  const confirming = state.status === "confirming";
  const onCancel = () => githubReportPreviewQueue.respond(state, false);
  const onSend = () => githubReportPreviewQueue.respond(state, true);

  return (
    <Dialog
      open={confirming}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      onOpenChangeComplete={(open) => {
        if (!open) githubReportPreviewQueue.completeClose(state);
      }}
    >
      <DialogPopup className="max-w-[min(42rem,calc(100vw-2rem))]" initialFocus={cancelRef}>
        <DialogHeader>
          <DialogTitle>
            <T>Review before sending to GitHub</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              This exact title and body will be posted to the public GitHub repository. Nothing else
              is sent.
            </T>
          </DialogDescription>
        </DialogHeader>
        {state.status === "idle" ? null : (
          <DialogPanel>
            <div className="flex flex-col gap-2">
              <div className="text-xs font-medium text-muted-foreground">
                <T>Title</T>
              </div>
              <pre className="whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-2 text-sm">
                {state.title}
              </pre>
              <div className="text-xs font-medium text-muted-foreground">
                <T>Body</T>
              </div>
              <pre className="whitespace-pre-wrap break-words rounded-md border bg-muted/40 p-2 font-mono text-xs">
                {state.body}
              </pre>
            </div>
          </DialogPanel>
        )}
        <DialogFooter>
          <Button ref={cancelRef} variant="outline" onClick={onCancel}>
            <T>Cancel</T>
          </Button>
          <Button variant="destructive" onClick={onSend}>
            <T>Send to GitHub</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
