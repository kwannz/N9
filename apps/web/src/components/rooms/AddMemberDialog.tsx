// 职责：拉成员对话框：选一个现有 bot 或新建 bot，再绑定房间项目里的一个线程。
// 边界：只调用 rooms.createBot / rooms.addMember；线程的模式上限与服务端校验保持一致。
// 不变量：已在本房间的 bot 与线程不再列出；成员线程模式高于宿主线程时禁止添加并说明原因。
import {
  isRuntimeModeAbove,
  type BotId,
  type EnvironmentId,
  type RoomSummary,
  type RuntimeMode,
  type ThreadId,
} from "@n9tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { environmentSnapshotAtom } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { botModelChoices, selectPreferredBotModel } from "../chat/threadN9BotsPanel.logic";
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
import { Textarea } from "../ui/textarea";
import { BotAdminBadge } from "./BotAdminBadge";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

const NEW_BOT = "__new__";
const DEFAULT_RUNTIME_MODE_LIMIT: RuntimeMode = "approval-required";

type MemberThreadMode = "auto" | "existing";

interface AddMemberFormState {
  readonly botChoice: string;
  readonly newBotName: string;
  readonly persona: string;
  readonly modelKey: string;
  readonly runtimeModeLimit: RuntimeMode;
  readonly admin: boolean;
  readonly memberThreadMode: MemberThreadMode;
  readonly threadId: ThreadId | null;
  readonly createdBotId: BotId | null;
  readonly submitting: boolean;
  readonly error: string | null;
}

const EMPTY_FORM: AddMemberFormState = {
  botChoice: NEW_BOT,
  newBotName: "",
  persona: "",
  modelKey: "",
  runtimeModeLimit: DEFAULT_RUNTIME_MODE_LIMIT,
  admin: false,
  memberThreadMode: "auto",
  threadId: null,
  createdBotId: null,
  submitting: false,
  error: null,
};

export function AddMemberDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly room: RoomSummary;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  // 房间页面不在 SettingsScopeProvider 内；用环境设置即可满足 provider 条目的项目覆盖。
  const settings = useEnvironmentSettings(props.environmentId);
  const snapshot = useAtomValue(environmentSnapshotAtom(props.environmentId));
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? [];
  const botsQuery = useEnvironmentQuery(
    roomEnvironment.bots({ environmentId: props.environmentId, input: {} }),
  );
  const createBot = useAtomCommand(roomEnvironment.createBot, { reportFailure: false });
  const addMember = useAtomCommand(roomEnvironment.addMember, { reportFailure: false });
  const canAdd = useAtomValue(roomEnvironment.addMember.permissionAtom(props.environmentId));

  const scopeKey = `${props.environmentId}\u0000${props.room.room.id}\u0000${props.open ? "open" : "closed"}`;
  const [storedForm, setStoredForm] = useState<{
    readonly scope: string;
    readonly form: AddMemberFormState;
  }>(() => ({ scope: scopeKey, form: EMPTY_FORM }));
  const form = storedForm.scope === scopeKey ? storedForm.form : EMPTY_FORM;
  const updateForm = (patch: Partial<AddMemberFormState>) => {
    setStoredForm((current) => {
      const base = current.scope === scopeKey ? current.form : EMPTY_FORM;
      return { scope: scopeKey, form: { ...base, ...patch } };
    });
  };
  const resetForm = () => setStoredForm({ scope: scopeKey, form: EMPTY_FORM });
  const activeScopeRef = useRef(scopeKey);
  const mountedRef = useRef(true);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- guards late create/add callbacks after the dialog closes or switches environment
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

  const {
    botChoice,
    newBotName,
    persona,
    modelKey,
    runtimeModeLimit,
    admin,
    memberThreadMode,
    threadId,
    createdBotId,
    submitting,
    error,
  } = form;
  const hasCreatedBot = createdBotId !== null;

  const memberBotIds = new Set(
    props.room.members.flatMap((member) => (member.botId === null ? [] : [member.botId])),
  );
  const bots = (botsQuery.data?.bots ?? []).filter((bot) => !memberBotIds.has(bot.id));
  const usedThreadIds = new Set(props.room.members.map((member) => member.threadId));
  const threads = (snapshot?.threads ?? [])
    .filter(
      (thread) =>
        thread.projectId === props.room.room.projectId &&
        thread.deletedAt === null &&
        thread.archivedAt === null &&
        !usedThreadIds.has(thread.id),
    )
    .sort((left, right) => left.title.localeCompare(right.title));
  const hostMember = props.room.members.find((member) => member.kind === "human") ?? null;
  const hostThread =
    hostMember === null
      ? null
      : (snapshot?.threads.find((thread) => thread.id === hostMember.threadId) ?? null);
  const thread = threads.find((candidate) => candidate.id === threadId) ?? null;
  const modeAboveHost =
    thread !== null &&
    hostThread !== null &&
    isRuntimeModeAbove(thread.runtimeMode, hostThread.runtimeMode);

  const modelChoices = botModelChoices(
    providerInstanceEntriesFor(providers, settings, props.room.room.projectId),
  );
  const creatingNew = botChoice === NEW_BOT;
  const existingBot = bots.find((bot) => bot.id === botChoice) ?? null;
  const preferredSelection = selectPreferredBotModel(existingBot, modelChoices, null);
  const manualModel =
    modelKey === "" ? null : (modelChoices.find((choice) => choice.key === modelKey) ?? null);
  const selectedModel = manualModel ?? preferredSelection ?? modelChoices[0] ?? null;
  const valid =
    !submitting &&
    (memberThreadMode === "auto" || (thread !== null && !modeAboveHost)) &&
    (hasCreatedBot ||
      (creatingNew
        ? newBotName.trim().length > 0 && selectedModel !== null
        : existingBot !== null));

  const resetAndClose = () => {
    if (submitting) return;
    resetForm();
    props.onOpenChange(false);
  };

  const submit = async () => {
    if (!valid) return;
    if (memberThreadMode === "existing" && thread === null) return;
    const submitScope = scopeKey;
    updateForm({ submitting: true, error: null });
    let botId = existingBot?.id ?? createdBotId;
    if (creatingNew && botId === null && selectedModel !== null) {
      const created = await createBot({
        environmentId: props.environmentId,
        input: {
          name: newBotName.trim(),
          persona,
          defaultModel: {
            instanceId: selectedModel.instanceId,
            model: selectedModel.model,
          },
          runtimeModeLimit,
          ...(admin ? { admin } : {}),
        },
      });
      if (!mountedRef.current || activeScopeRef.current !== submitScope) return;
      const failure = roomCommandFailure(created);
      if (failure !== null || created._tag !== "Success") {
        updateForm({ submitting: false, error: failure });
        return;
      }
      botId = created.value.id;
      updateForm({ createdBotId: botId });
      botsQuery.refresh();
    }
    if (botId === null) {
      updateForm({ submitting: false });
      return;
    }
    const added = await addMember({
      environmentId: props.environmentId,
      input: {
        roomId: props.room.room.id,
        botId,
        ...(memberThreadMode === "existing" && thread !== null ? { threadId: thread.id } : {}),
        ...(selectedModel === null
          ? {}
          : {
              modelSelection: {
                instanceId: selectedModel.instanceId,
                model: selectedModel.model,
              },
            }),
      },
    });
    if (!mountedRef.current || activeScopeRef.current !== submitScope) return;
    const failure = roomCommandFailure(added);
    if (failure !== null) {
      updateForm({ submitting: false, error: failure });
      if (creatingNew) botsQuery.refresh();
      return;
    }
    if (creatingNew) botsQuery.refresh();
    resetForm();
    props.onOpenChange(false);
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
              <T>Add a member</T>
            </DialogTitle>
            <DialogDescription>
              <T>A bot becomes a room member through one thread in this room's project.</T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Bot</T>
              </span>
              <Select
                value={botChoice}
                disabled={submitting || hasCreatedBot}
                onValueChange={(value) => {
                  updateForm({ botChoice: String(value), modelKey: "" });
                }}
              >
                <SelectTrigger aria-label={gt`Bot`}>
                  <SelectValue>
                    {creatingNew ? (
                      <T>New bot…</T>
                    ) : existingBot === null ? (
                      gt`Pick a bot`
                    ) : (
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate">{existingBot.name}</span>
                        {existingBot.admin ? <BotAdminBadge /> : null}
                      </span>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value={NEW_BOT}>
                    <T>New bot…</T>
                  </SelectItem>
                  {bots.map((bot) => (
                    <SelectItem key={bot.id} value={bot.id}>
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate">{bot.name}</span>
                        {bot.admin ? <BotAdminBadge /> : null}
                      </span>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              {botsQuery.error !== null ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 text-xs text-destructive"
                >
                  <span className="[overflow-wrap:anywhere]">{botsQuery.error}</span>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => botsQuery.refresh()}
                  >
                    <T>Retry</T>
                  </Button>
                </div>
              ) : botsQuery.data === null ? (
                <span role="status" className="text-xs text-muted-foreground">
                  <T>Loading bots…</T>
                </span>
              ) : null}
            </label>
            {creatingNew ? (
              <>
                <label className="flex flex-col gap-1.5 text-sm">
                  <span className="font-medium">
                    <T>Name</T>
                  </span>
                  <Input
                    value={newBotName}
                    disabled={submitting || hasCreatedBot}
                    onChange={(event) => updateForm({ newBotName: event.currentTarget.value })}
                    placeholder={gt`reviewer`}
                  />
                  <span className="text-xs text-muted-foreground">
                    <T>Letters, digits, underscores or dashes, and unique on this machine.</T>
                  </span>
                </label>
                <label className="flex flex-col gap-1.5 text-sm">
                  <span className="font-medium">
                    <T>Persona</T>
                  </span>
                  <Textarea
                    rows={3}
                    value={persona}
                    disabled={submitting || hasCreatedBot}
                    onChange={(event) => updateForm({ persona: event.currentTarget.value })}
                    placeholder={gt`How this bot should work in rooms.`}
                  />
                </label>

                <label className="flex flex-col gap-1.5 text-sm">
                  <span className="font-medium">
                    <T>Runtime mode limit</T>
                  </span>
                  <Select
                    value={runtimeModeLimit}
                    disabled={submitting || hasCreatedBot}
                    onValueChange={(value) =>
                      updateForm({
                        runtimeModeLimit: runtimeModeOptions.includes(value as RuntimeMode)
                          ? (value as RuntimeMode)
                          : DEFAULT_RUNTIME_MODE_LIMIT,
                      })
                    }
                  >
                    <SelectTrigger aria-label={gt`Runtime mode limit`}>
                      <SelectValue>{m(runtimeModeConfig[runtimeModeLimit].label)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {runtimeModeOptions.map((mode) => (
                        <SelectItem key={mode} value={mode}>
                          {m(runtimeModeConfig[mode].label)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </label>
                <label className="flex cursor-pointer items-start gap-2 text-sm">
                  <Checkbox
                    className="mt-0.5"
                    checked={admin}
                    disabled={submitting || hasCreatedBot}
                    onCheckedChange={(checked) => updateForm({ admin: checked === true })}
                  />
                  <span className="flex flex-col gap-0.5">
                    <span>
                      <T>Admin: may work in any folder</T>
                    </span>
                    <span className="text-xs text-muted-foreground">
                      <T>Other bots only work in this room's folders.</T>
                    </span>
                  </span>
                </label>
              </>
            ) : null}
            <label className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Default model</T>
              </span>
              <Select
                value={selectedModel?.key ?? ""}
                disabled={submitting || hasCreatedBot}
                onValueChange={(value) => updateForm({ modelKey: String(value) })}
              >
                <SelectTrigger aria-label={gt`Default model`}>
                  <SelectValue>{selectedModel?.label ?? <T>No model available</T>}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {modelChoices.map((choice) => (
                    <SelectItem key={choice.key} value={choice.key}>
                      {choice.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </label>
            <div className="flex flex-col gap-1.5 text-sm">
              <span className="font-medium">
                <T>Member thread</T>
              </span>
              <label className="flex cursor-pointer items-start gap-2">
                <input
                  type="radio"
                  name={`member-thread-mode-${props.room.room.id}`}
                  className="mt-1"
                  checked={memberThreadMode === "auto"}
                  disabled={submitting}
                  onChange={() => updateForm({ memberThreadMode: "auto" })}
                />
                <span className="flex flex-col gap-0.5">
                  <span>
                    <T>Auto-create dedicated thread for this N9 Bot</T>
                  </span>
                  <span className="text-xs text-muted-foreground">
                    <T>
                      The server creates a new thread in this project, capped by the host thread's
                      runtime mode.
                    </T>
                  </span>
                </span>
              </label>
              <label className="flex cursor-pointer items-start gap-2">
                <input
                  type="radio"
                  name={`member-thread-mode-${props.room.room.id}`}
                  className="mt-1"
                  checked={memberThreadMode === "existing"}
                  disabled={submitting}
                  onChange={() => updateForm({ memberThreadMode: "existing" })}
                />
                <span>
                  <T>Bind existing thread</T>
                </span>
              </label>
              {memberThreadMode === "existing" ? (
                <>
                  <Select
                    value={threadId}
                    disabled={submitting}
                    onValueChange={(value) =>
                      updateForm({
                        threadId: typeof value === "string" ? (value as ThreadId) : null,
                      })
                    }
                  >
                    <SelectTrigger aria-label={gt`Member thread`}>
                      <SelectValue>
                        {thread === null ? <T>Pick a thread</T> : thread.title}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {threads.map((candidate) => (
                        <SelectItem key={candidate.id} value={candidate.id}>
                          {candidate.title}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  {modeAboveHost ? (
                    <span className="text-xs text-destructive">
                      <T>
                        This thread runs in a broader mode than the room's host thread. Lower its
                        mode first.
                      </T>
                    </span>
                  ) : null}
                  {threads.length === 0 ? (
                    <span className="text-xs text-muted-foreground">
                      <T>Start another thread in this room's project first.</T>
                    </span>
                  ) : null}
                </>
              ) : null}
            </div>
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
            <Button type="submit" disabled={!valid || !canAdd}>
              <T>Add member</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
