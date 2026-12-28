// 职责：建群对话框：名称、主文件夹与更多文件夹、回复策略与移交上限；创建后把新房间交给页面选中。
// 边界：只调用 rooms.create，且不带宿主线程：服务端为独立群聊创建宿主线程。
// 不变量：必须选一个未归档的主文件夹；更多文件夹不含主文件夹；名称非空；移交上限为非负整数。
import {
  ROOM_DEFAULT_HANDOFF_LIMIT,
  type EnvironmentId,
  type ProjectId,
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
import { NoAgentNotice, useRoomLacksAgent } from "./NoAgentNotice";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

interface CreateRoomFormState {
  readonly name: string;
  /** Null until the person picks one; the dialog's default folder stands in. */
  readonly homeProjectId: ProjectId | null;
  readonly moreFolders: ReadonlyArray<ProjectId>;
  readonly replyPolicy: RoomReplyPolicy;
  readonly handoffLimit: string;
  readonly submitting: boolean;
  readonly error: string | null;
}

const EMPTY_FORM: CreateRoomFormState = {
  name: "",
  homeProjectId: null,
  moreFolders: [],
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
  /** The home folder offered first, e.g. the project of the thread the person came from. */
  readonly defaultProjectId?: ProjectId | null;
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

  const { name, homeProjectId, moreFolders, replyPolicy, handoffLimit, submitting, error } = form;

  const projects = (snapshot?.projects ?? [])
    .filter((project) => (project.archivedAt ?? null) === null)
    .toSorted((left, right) => left.title.localeCompare(right.title));
  const home =
    projects.find((project) => project.id === (homeProjectId ?? props.defaultProjectId)) ??
    projects[0] ??
    null;
  const otherProjects = projects.filter((project) => project.id !== home?.id);
  const folders = moreFolders.filter((folder) => folder !== home?.id);
  const lacksAgent = useRoomLacksAgent(props.environmentId, home?.id ?? null);
  const limit = Number.parseInt(handoffLimit, 10);
  const valid =
    !lacksAgent &&
    name.trim().length > 0 &&
    home !== null &&
    Number.isFinite(limit) &&
    limit >= 0 &&
    !submitting;

  const resetAndClose = () => {
    if (submitting) return;
    resetForm();
    props.onOpenChange(false);
  };

  const submit = async () => {
    if (!valid || home === null) return;
    const submitScope = scopeKey;
    updateForm({ submitting: true, error: null });
    const result = await create({
      environmentId: props.environmentId,
      input: {
        name: name.trim(),
        projectId: home.id,
        ...(folders.length === 0 ? {} : { folders }),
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
                A room gathers bots around your messages. Bots work in the room's folders; admin
                bots may work in any folder.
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
                <T>Home folder</T>
              </span>
              <Select
                value={home?.id ?? null}
                disabled={submitting}
                onValueChange={(value) =>
                  updateForm({
                    homeProjectId: typeof value === "string" ? (value as ProjectId) : null,
                  })
                }
              >
                <SelectTrigger aria-label={gt`Home folder`}>
                  <SelectValue>{home === null ? <T>Pick a folder</T> : home.title}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {projects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.title}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {projects.length === 0 ? (
                <span className="text-xs text-muted-foreground">
                  <T>Add a project first.</T>
                </span>
              ) : null}
            </label>
            {otherProjects.length === 0 ? null : (
              <fieldset className="flex flex-col gap-1.5 text-sm">
                <legend className="mb-1.5 font-medium">
                  <T>More folders</T>
                </legend>
                <div className="flex max-h-36 flex-col gap-1 overflow-y-auto">
                  {otherProjects.map((project) => (
                    <label key={project.id} className="flex cursor-pointer items-center gap-2">
                      <Checkbox
                        checked={folders.includes(project.id)}
                        disabled={submitting}
                        onCheckedChange={(checked) =>
                          updateForm({
                            moreFolders:
                              checked === true
                                ? [...folders, project.id]
                                : folders.filter((folder) => folder !== project.id),
                          })
                        }
                      />
                      <span className="truncate">{project.title}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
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
            {lacksAgent ? (
              <NoAgentNotice environmentId={props.environmentId} onLeave={resetAndClose} />
            ) : null}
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
