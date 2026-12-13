// 职责：建群对话框：名称、宿主线程、回复策略与移交上限；创建后把新房间交给页面选中。
// 边界：只调用 rooms.create；项目由宿主线程推导，客户端不另选项目。
// 不变量：必须选一个未删除未归档的线程；名称非空；移交上限为非负整数。
import type { EnvironmentId, RoomReplyPolicy, ThreadId } from "@t4tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

const DEFAULT_HANDOFF_LIMIT = 8;

export function CreateRoomDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated: (roomId: string) => void;
}) {
  const gt = useGT();
  const create = useAtomCommand(roomEnvironment.create, { reportFailure: false });
  const canCreate = useAtomValue(roomEnvironment.create.permissionAtom(props.environmentId));
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const [name, setName] = useState("");
  const [hostThreadId, setHostThreadId] = useState<ThreadId | null>(null);
  const [replyPolicy, setReplyPolicy] = useState<RoomReplyPolicy>("mentions");
  const [handoffLimit, setHandoffLimit] = useState(String(DEFAULT_HANDOFF_LIMIT));
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const projectTitles = new Map(snapshot?.projects.map((project) => [project.id, project.title]));
  const threads = (snapshot?.threads ?? [])
    .filter((thread) => thread.deletedAt === null && thread.archivedAt === null)
    .sort((left, right) => left.title.localeCompare(right.title));
  const host = threads.find((thread) => thread.id === hostThreadId) ?? null;
  const limit = Number.parseInt(handoffLimit, 10);
  const valid =
    name.trim().length > 0 && host !== null && Number.isFinite(limit) && limit >= 0 && !submitting;

  const submit = async () => {
    if (!valid || host === null) return;
    setSubmitting(true);
    setError(null);
    const result = await create({
      environmentId: props.environmentId,
      input: {
        name: name.trim(),
        projectId: host.projectId,
        hostThreadId: host.id,
        replyPolicy,
        handoffLimit: limit,
      },
    });
    setSubmitting(false);
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      setError(failure);
      return;
    }
    if (result._tag === "Success") {
      setName("");
      setHostThreadId(null);
      props.onCreated(result.value.room.id);
    }
  };

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="sm:max-w-lg">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>New room</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                A room gathers bot threads. Its host thread speaks for you and keeps the room's
                authority.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Name</T>
              </span>
              <Input
                value={name}
                onChange={(event) => setName(event.currentTarget.value)}
                placeholder={gt`release room`}
                autoFocus
              />
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Host thread</T>
              </span>
              <Select
                value={hostThreadId}
                onValueChange={(value) =>
                  setHostThreadId(typeof value === "string" ? (value as ThreadId) : null)
                }
              >
                <SelectTrigger aria-label={gt`Host thread`}>
                  <SelectValue>{host === null ? <T>Pick a thread</T> : host.title}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {threads.map((thread) => (
                    <SelectItem key={thread.id} value={thread.id}>
                      {thread.title}
                      <span className="ms-2 text-xs text-muted-foreground">
                        {projectTitles.get(thread.projectId) ?? thread.projectId}
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {threads.length === 0 ? (
                <span className="text-xs text-muted-foreground">
                  <T>Start a thread in a project first.</T>
                </span>
              ) : null}
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Who replies</T>
              </span>
              <Select
                value={replyPolicy}
                onValueChange={(value) => setReplyPolicy(value === "all" ? "all" : "mentions")}
              >
                <SelectTrigger aria-label={gt`Who replies`}>
                  <SelectValue>
                    {replyPolicy === "mentions" ? (
                      <T>Only @-mentioned bots</T>
                    ) : (
                      <T>Every bot member</T>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="mentions">
                    <T>Only @-mentioned bots</T>
                  </SelectItem>
                  <SelectItem value="all">
                    <T>Every bot member</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            </label>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Handoff limit</T>
              </span>
              <Input
                type="number"
                min={0}
                value={handoffLimit}
                onChange={(event) => setHandoffLimit(event.currentTarget.value)}
                aria-label={gt`Handoff limit`}
              />
              <span className="text-xs text-muted-foreground">
                <T>Bot-to-bot handoffs pause the room at this count.</T>
              </span>
            </label>
            {error !== null ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => props.onOpenChange(false)}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={!valid || !canCreate}>
              <T>Create room</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
