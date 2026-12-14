// 职责：建群对话框：名称、宿主线程、回复策略与移交上限；创建后把新房间交给页面选中。
// 边界：只调用 rooms.create；项目由宿主线程推导，客户端不另选项目。
// 不变量：必须选一个未删除未归档的线程；名称非空；移交上限为非负整数。
import type { EnvironmentId, RoomReplyPolicy, ThreadId } from "@t4tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import { useEffect, useRef, useState } from "react";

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

interface CreateRoomFormState {
  readonly name: string;
  readonly hostThreadId: ThreadId | null;
  readonly replyPolicy: RoomReplyPolicy;
  readonly handoffLimit: string;
  readonly submitting: boolean;
  readonly error: string | null;
}

const EMPTY_FORM: CreateRoomFormState = {
  name: "",
  hostThreadId: null,
  replyPolicy: "mentions",
  handoffLimit: String(DEFAULT_HANDOFF_LIMIT),
  submitting: false,
  error: null,
};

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
  const scopeKey = `${props.environmentId}\u0000${props.open ? "open" : "closed"}`;
  const [storedForm, setStoredForm] = useState<{
    readonly scope: string;
    readonly form: CreateRoomFormState;
  }>(() => ({ scope: scopeKey, form: EMPTY_FORM }));
  const form = storedForm.scope === scopeKey ? storedForm.form : EMPTY_FORM;
  const updateForm = (patch: Partial<CreateRoomFormState>) => {
    setStoredForm((current) => {
      const base = current.scope === scopeKey ? current.form : EMPTY_FORM;
      return { scope: scopeKey, form: { ...base, ...patch } };
    });
  };
  const resetForm = () => setStoredForm({ scope: scopeKey, form: EMPTY_FORM });
  const activeScopeRef = useRef(scopeKey);
  const mountedRef = useRef(true);
  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- guards late create callbacks after the dialog closes or switches environment
  useEffect(() => {
    activeScopeRef.current = scopeKey;
  }, [scopeKey]);
  // oxlint-disable-next-line t4code/no-unreasoned-state-sync -- ignores async command results after unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const { name, hostThreadId, replyPolicy, handoffLimit, submitting, error } = form;

  const projectTitles = new Map(snapshot?.projects.map((project) => [project.id, project.title]));
  const threads = (snapshot?.threads ?? [])
    .filter((thread) => thread.deletedAt === null && thread.archivedAt === null)
    .sort((left, right) => left.title.localeCompare(right.title));
  const host = threads.find((thread) => thread.id === hostThreadId) ?? null;
  const limit = Number.parseInt(handoffLimit, 10);
  const valid =
    name.trim().length > 0 && host !== null && Number.isFinite(limit) && limit >= 0 && !submitting;

  const resetAndClose = () => {
    if (submitting) return;
    resetForm();
    props.onOpenChange(false);
  };

  const submit = async () => {
    if (!valid || host === null) return;
    const submitScope = scopeKey;
    updateForm({ submitting: true, error: null });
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
    if (!mountedRef.current || activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(result);
    if (failure !== null) {
      updateForm({ submitting: false, error: failure });
      return;
    }
    if (result._tag === "Success") {
      resetForm();
      props.onCreated(result.value.room.id);
      return;
    }
    updateForm({ submitting: false });
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open && submitting) return;
        if (!open) resetForm();
        props.onOpenChange(open);
      }}
    >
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
                disabled={submitting}
                onChange={(event) => updateForm({ name: event.currentTarget.value })}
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
                disabled={submitting}
                onValueChange={(value) =>
                  updateForm({
                    hostThreadId: typeof value === "string" ? (value as ThreadId) : null,
                  })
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
                disabled={submitting}
                onValueChange={(value) =>
                  updateForm({ replyPolicy: value === "all" ? "all" : "mentions" })
                }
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
                disabled={submitting}
                value={handoffLimit}
                onChange={(event) => updateForm({ handoffLimit: event.currentTarget.value })}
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
            <Button type="button" variant="ghost" disabled={submitting} onClick={resetAndClose}>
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
