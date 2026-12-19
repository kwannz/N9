// 职责：建群对话框：名称、按需挂载的 0/1/N 个目录及每目录权限、回复策略与移交上限；创建后把新房间交给页面选中。
// 边界：只调用 rooms.create，且不带宿主线程：服务端为独立群聊创建宿主线程。
// 不变量：允许 0 目录纯群聊且绝不回退 projects[0] 或 projectId "__chat__"；名称非空；移交上限为非负整数。
import {
  ROOM_DEFAULT_HANDOFF_LIMIT,
  type EnvironmentId,
  type ProjectId,
  type RoomFolderAccessMode,
  type RoomReplyPolicy,
} from "@n9tools/contracts";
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
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

interface RoomFolderSelection {
  readonly projectId: ProjectId;
  readonly access: RoomFolderAccessMode;
}

interface CreateRoomFormState {
  readonly name: string;
  /** Folders mounted on the new room; empty means a chat-only room. */
  readonly folders: ReadonlyArray<RoomFolderSelection>;
  readonly replyPolicy: RoomReplyPolicy;
  readonly handoffLimit: string;
  readonly submitting: boolean;
  readonly error: string | null;
}

const EMPTY_FORM: CreateRoomFormState = {
  name: "",
  folders: [],
  replyPolicy: "mentions",
  handoffLimit: String(ROOM_DEFAULT_HANDOFF_LIMIT),
  submitting: false,
  error: null,
};

export function CreateRoomDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated: (roomId: string) => void;
  /** Folder offered first, e.g. the project of the thread the person came from. */
  readonly defaultProjectId?: ProjectId | null;
}) {
  const gt = useGT();
  const create = useAtomCommand(roomEnvironment.create, { reportFailure: false });
  const canCreate = useAtomValue(roomEnvironment.create.permissionAtom(props.environmentId));
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const initialForm: CreateRoomFormState =
    props.defaultProjectId == null
      ? EMPTY_FORM
      : { ...EMPTY_FORM, folders: [{ projectId: props.defaultProjectId, access: "read-write" }] };
  const scopeKey = `${props.environmentId}\u0000${props.open ? "open" : "closed"}\u0000${props.defaultProjectId ?? ""}`;
  const [storedForm, setStoredForm] = useState<{
    readonly scope: string;
    readonly form: CreateRoomFormState;
  }>(() => ({ scope: scopeKey, form: initialForm }));
  const form = storedForm.scope === scopeKey ? storedForm.form : initialForm;
  const updateForm = (patch: Partial<CreateRoomFormState>) => {
    setStoredForm((current) => {
      const base = current.scope === scopeKey ? current.form : initialForm;
      return { scope: scopeKey, form: { ...base, ...patch } };
    });
  };
  const activeScopeRef = useRef(scopeKey);
  const mountedRef = useRef(true);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- guards late create callbacks after the dialog closes or switches environment
  useEffect(() => {
    activeScopeRef.current = scopeKey;
  }, [scopeKey]);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- ignores async command results after unmount
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const { name, folders, replyPolicy, handoffLimit, submitting, error } = form;
  const projects = (snapshot?.projects ?? [])
    .filter((project) => (project.archivedAt ?? null) === null)
    .toSorted((left, right) => left.title.localeCompare(right.title));
  const selected = folders.filter((folder) =>
    projects.some((project) => project.id === folder.projectId),
  );
  const limit = Number.parseInt(handoffLimit, 10);
  const valid = name.trim().length > 0 && Number.isFinite(limit) && limit >= 0 && !submitting;

  const resetAndClose = () => {
    if (submitting) return;
    setStoredForm({ scope: scopeKey, form: initialForm });
    props.onOpenChange(false);
  };

  const submit = async () => {
    if (!valid) return;
    const submitScope = scopeKey;
    updateForm({ submitting: true, error: null });
    const result = await create({
      environmentId: props.environmentId,
      input: {
        name: name.trim(),
        mountedFolders: selected.map(({ projectId, access }) => ({ projectId, access })),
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
    setStoredForm({ scope: submitScope, form: initialForm });
    if (result._tag === "Success") {
      props.onCreated(result.value.room.id);
    }
    props.onOpenChange(false);
  };

  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open && submitting) return;
        if (!open) setStoredForm({ scope: scopeKey, form: initialForm });
        props.onOpenChange(open);
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        <form
          className="flex min-h-0 flex-col"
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
                A room gathers bots around your messages. Bots work in the room's folders; each
                mounted folder has its own read-only or read-write access.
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
            <fieldset className="flex flex-col gap-1.5 text-sm">
              <legend className="mb-1.5 font-medium">
                <T>Folders (optional)</T>
              </legend>
              {projects.length === 0 ? (
                <span className="text-xs text-muted-foreground">
                  <T>No projects available. You can still create a chat-only room.</T>
                </span>
              ) : (
                <div className="flex max-h-56 flex-col gap-1.5 overflow-y-auto">
                  {projects.map((project) => {
                    const selectedFolder =
                      selected.find((folder) => folder.projectId === project.id) ?? null;
                    return (
                      <div key={project.id} className="flex items-center gap-2">
                        <label className="flex cursor-pointer items-center gap-2">
                          <Checkbox
                            checked={selectedFolder !== null}
                            disabled={submitting}
                            onCheckedChange={(checked) =>
                              updateForm({
                                folders:
                                  checked === true
                                    ? [
                                        ...selected.filter(
                                          (folder) => folder.projectId !== project.id,
                                        ),
                                        { projectId: project.id, access: "read-write" },
                                      ]
                                    : selected.filter((folder) => folder.projectId !== project.id),
                              })
                            }
                          />
                          <span className="truncate">{project.title}</span>
                        </label>
                        {selectedFolder === null ? null : (
                          <Select
                            value={selectedFolder.access}
                            disabled={submitting}
                            onValueChange={(value) =>
                              updateForm({
                                folders: selected.map((folder) =>
                                  folder.projectId === project.id && value === "read-only"
                                    ? { ...folder, access: "read-only" }
                                    : folder.projectId === project.id && value === "read-write"
                                      ? { ...folder, access: "read-write" }
                                      : folder,
                                ),
                              })
                            }
                          >
                            <SelectTrigger aria-label={`${gt`Folder access`}: ${project.title}`}>
                              <SelectValue>
                                {selectedFolder.access === "read-only" ? (
                                  <T>Read-only</T>
                                ) : (
                                  <T>Read-write</T>
                                )}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectPopup>
                              <SelectItem value="read-only">
                                <T>Read-only</T>
                              </SelectItem>
                              <SelectItem value="read-write">
                                <T>Read-write</T>
                              </SelectItem>
                            </SelectPopup>
                          </Select>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </fieldset>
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
          </DialogPanel>
          {error !== null ? (
            <p role="alert" className="px-6 pb-2 text-sm text-destructive">
              {error}
            </p>
          ) : null}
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
