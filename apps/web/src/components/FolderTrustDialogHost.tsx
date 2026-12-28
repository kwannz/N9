// 职责：显示“是否信任这个文件夹”的对话框，列出会被加载的文件。
// 边界：只渲染 folderTrust.ts 里的待答问题并回传选择；不读写服务端。
// 不变量：关闭或按 Esc 等于没回答，消息不发送；“不信任”是明确回答，对话照常进行。
import { T } from "gt-react";
import { useSyncExternalStore } from "react";

import {
  readFolderTrustState,
  respondToFolderTrust,
  subscribeFolderTrustHost,
  type FolderTrustAnswer,
} from "../folderTrust";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";
import { DialogWindow } from "./DialogWindow";

/** Asks before agents load a folder's own settings for the first time. */
export function FolderTrustDialogHost() {
  const { request, open } = useSyncExternalStore(
    subscribeFolderTrustHost,
    readFolderTrustState,
    readFolderTrustState,
  );
  // The request this render shows, not whichever is pending by the time of the press.
  const answer = (value: FolderTrustAnswer) => {
    if (request !== null) respondToFolderTrust(request.id, value);
  };

  return (
    <DialogWindow open={open} onWindowClosed={() => answer("dismissed")}>
      <AlertDialog
        open={open}
        onOpenChange={(next) => {
          if (!next) answer("dismissed");
        }}
      >
        <AlertDialogPopup className="max-w-xl">
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Trust this folder?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                This folder brings its own agent settings. They can run commands on this
                environment's machine with your permissions, even before the agent asks for
                approval. Trust it only if you know where it came from.
              </T>
            </AlertDialogDescription>
            <div className="flex max-h-64 flex-col gap-3 overflow-auto pt-2 text-left">
              {request?.folders.map((entry) => (
                <div key={entry.folder} className="flex min-w-0 flex-col gap-1">
                  <span className="wrap-anywhere text-xs text-muted-foreground">
                    {entry.folder}
                  </span>
                  <ul className="rounded-md border bg-muted/40 px-3 py-2 font-mono text-xs">
                    {entry.files.map((file) => (
                      <li key={file.path} className="wrap-anywhere">
                        {file.path}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
            <p className="pt-1 text-left text-xs text-muted-foreground">
              <T>
                Without trust the agent still works, but leaves out the settings of every folder in
                the conversation. Trust also covers the folder's worktrees, other repositories
                inside it, and the programs its Git settings name. You can change this in the
                project's settings.
              </T>
            </p>
          </AlertDialogHeader>
          {/* New buttons for each request: a press begun on one request cannot answer the next. */}
          <AlertDialogFooter key={request?.id}>
            <AlertDialogClose render={<Button variant="ghost" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="outline" onClick={() => answer("decline")}>
              <T>Continue without trusting</T>
            </Button>
            <Button onClick={() => answer("trust")}>
              <T>Trust and continue</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </DialogWindow>
  );
}
