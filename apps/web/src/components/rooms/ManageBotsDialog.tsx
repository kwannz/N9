// 职责：管理 Bots 弹窗：左侧 Bot 列表与新建入口，右侧单个 Bot 的启停、待审批、身份、记忆、技能与 MCP、心跳与定时。
// 边界：读写走 openClawBots.*；记忆与心跳复用房间面板的编辑器；放行只有两条现有途径：接受房间移交、去线程里处理审批。
// 不变量：未保存的草稿按 Bot 分开，切换 Bot 不串；无操作权限时全部只读；暂停与权限上限都写明从下一轮起生效。
import {
  roomEnvelopePayload,
  type EnvironmentId,
  type OpenClawBot,
  type OpenClawBotLifecycle,
  type ProjectId,
} from "@n9tools/contracts";
import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useRoomSnapshotRefresh } from "../../hooks/useRoomSnapshotRefresh";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { botModelChoices, selectPreferredBotModel } from "../chat/threadN9BotsPanel.logic";
import { setThreadWorkspaceMode } from "../chat/workspaceModeStore";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Switch } from "../ui/switch";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { BotNotesEditor } from "./BotNotesEditor";
import { BotPluginsSection } from "./BotPluginsSection";
import { BotScheduleSection } from "./BotScheduleSection";
import { botManagementEnvironment } from "./botManagementAtoms";
import { BotModelSelect, EMPTY_NEW_BOT, NewBotFields, newBotInput } from "./NewBotFields";
import { roomEnvironment } from "./roomAtoms";
import { roomCommandFailure } from "./roomCommandResult";

const TABS = [
  ["identity", msg("Identity")],
  ["memory", msg({ context: "what a bot remembers between turns" })`Memory`],
  ["plugins", msg("Skills and MCP")],
  ["schedule", msg("Heartbeat and schedule")],
] as const;
type Tab = (typeof TABS)[number][0];

const LIFECYCLE: Record<
  OpenClawBotLifecycle,
  { readonly label: string; readonly badge: "secondary" | "success" | "warning" | "error" }
> = {
  paused: { label: msg("Paused"), badge: "secondary" },
  awaiting_approval: { label: msg("Waiting for approval"), badge: "warning" },
  working: { label: msg("Working"), badge: "success" },
  stalled: { label: msg("No recent activity"), badge: "warning" },
  failed: { label: msg("Last run failed"), badge: "error" },
  idle: { label: msg("Idle"), badge: "secondary" },
};

export function ManageBotsDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly botId?: string | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogPopup className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            <T>Manage bots</T>
          </DialogTitle>
          <DialogDescription>
            <T>Bots belong to this machine and can join rooms in any of its projects.</T>
          </DialogDescription>
        </DialogHeader>
        <ManageBotsBody
          environmentId={props.environmentId}
          projectId={props.projectId}
          initialBotId={props.botId ?? null}
          onClose={() => props.onOpenChange(false)}
        />
      </DialogPopup>
    </Dialog>
  );
}

function ManageBotsBody(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly initialBotId: string | null;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const { environmentId } = props;
  const query = useEnvironmentQuery(botManagementEnvironment.bots({ environmentId, input: {} }), m);
  const canEdit = useAtomValue(
    botManagementEnvironment.updateIdentity.permissionAtom(environmentId),
  );
  const [selectedId, setSelectedId] = useState(props.initialBotId);
  const [creating, setCreating] = useState(false);
  const bots = query.data?.bots ?? [];
  const selected = bots.find(({ bot }) => bot.id === selectedId) ?? bots[0] ?? null;
  useRoomSnapshotRefresh({ signature: "", refresh: query.refresh });

  return (
    <div className="flex min-h-0 flex-1 flex-col border-t sm:h-[36rem] sm:flex-initial sm:flex-row">
      <nav
        aria-label={m(msg("Bots"))}
        className="flex shrink-0 items-center gap-1 overflow-x-auto border-b p-2 [scrollbar-width:none] sm:w-52 sm:items-stretch sm:[scrollbar-width:thin] sm:flex-col sm:overflow-y-auto sm:border-e sm:border-b-0"
      >
        {bots.map((entry) => (
          <button
            key={entry.bot.id}
            type="button"
            aria-current={!creating && entry === selected ? "true" : undefined}
            className="flex min-w-32 cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-start hover:bg-accent aria-[current=true]:bg-accent sm:min-w-0"
            onClick={() => {
              setCreating(false);
              setSelectedId(entry.bot.id);
            }}
          >
            <span className="truncate font-medium text-sm">
              {entry.identity.emoji === undefined ? null : `${entry.identity.emoji} `}
              {entry.bot.name}
            </span>
            <span className="truncate text-muted-foreground text-xs">
              {m(LIFECYCLE[entry.lifecycle].label)}
            </span>
          </button>
        ))}
        <div className="shrink-0 max-sm:order-first sm:pt-1">
          <Button
            size="compact"
            variant="ghost"
            disabled={!canEdit}
            aria-pressed={creating}
            onClick={() => setCreating(true)}
          >
            <PlusIcon />
            <T>New bot</T>
          </Button>
        </div>
      </nav>
      <ScrollArea className="min-h-0 min-w-0 flex-1">
        <div className="flex flex-col gap-4 p-4 sm:p-5">
          {creating ? (
            <CreateBotForm
              environmentId={environmentId}
              onDone={(botId) => {
                setCreating(false);
                if (botId !== null) setSelectedId(botId);
              }}
            />
          ) : query.error !== null && query.data === null ? (
            <div role="alert" className="flex flex-col items-start gap-2 text-destructive text-sm">
              <p>{query.error}</p>
              <Button size="compact" variant="outline" onClick={query.refresh}>
                <T>Retry</T>
              </Button>
            </div>
          ) : query.data === null ? (
            <p role="status" className="text-muted-foreground text-sm">
              <T>Loading bots…</T>
            </p>
          ) : selected === null ? (
            <p className="text-muted-foreground text-sm">
              <T>No bots yet. Create one to get started.</T>
            </p>
          ) : (
            <BotDetails
              key={selected.bot.id}
              environmentId={environmentId}
              projectId={props.projectId}
              entry={selected}
              canEdit={canEdit}
              onChanged={query.refresh}
              onClose={props.onClose}
            />
          )}
        </div>
      </ScrollArea>
    </div>
  );
}

function CreateBotForm(props: {
  readonly environmentId: EnvironmentId;
  readonly onDone: (botId: string | null) => void;
}) {
  const { environmentId } = props;
  const create = useAtomCommand(botManagementEnvironment.create, { reportFailure: false });
  const choices = useBotModelChoices(environmentId);
  const [draft, setDraft] = useState(EMPTY_NEW_BOT);
  const [modelKey, setModelKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const model =
    choices.find((choice) => choice.key === modelKey) ??
    selectPreferredBotModel(null, choices, null) ??
    choices[0] ??
    null;
  const canSubmit = !busy && model !== null && draft.newBotName.trim().length > 0;
  const submit = async () => {
    if (!canSubmit || model === null) return;
    setBusy(true);
    setError(null);
    const created = await create({ environmentId, input: newBotInput(draft, model) });
    setBusy(false);
    if (created._tag !== "Success") {
      setError(roomCommandFailure(created));
      return;
    }
    props.onDone(created.value.bot.id);
  };
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <NewBotFields
        draft={draft}
        disabled={busy}
        adminHint={<T>Other bots only work in the folders of their rooms.</T>}
        onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
      />
      <BotModelSelect choices={choices} selected={model} disabled={busy} onChange={setModelKey} />
      <FormError error={error} />
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" disabled={busy} onClick={() => props.onDone(null)}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" disabled={!canSubmit}>
          <T>Create bot</T>
        </Button>
      </div>
    </form>
  );
}

function BotDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly entry: OpenClawBot;
  readonly canEdit: boolean;
  readonly onChanged: () => void;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const { environmentId, entry, canEdit } = props;
  const { bot } = entry;
  const setPaused = useAtomCommand(botManagementEnvironment.setPaused, { reportFailure: false });
  const [tab, setTab] = useState<Tab>("identity");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const togglePaused = async (active: boolean) => {
    setBusy(true);
    const result = await setPaused({ environmentId, input: { botId: bot.id, paused: !active } });
    setBusy(false);
    setError(roomCommandFailure(result));
  };
  const status = LIFECYCLE[entry.lifecycle];
  return (
    <>
      <header className="flex flex-wrap items-center gap-2">
        <h3 className="min-w-0 truncate font-semibold text-base">
          {entry.identity.emoji === undefined ? null : `${entry.identity.emoji} `}
          {bot.name}
        </h3>
        <Badge variant={status.badge}>{m(status.label)}</Badge>
        <label className="ms-auto flex items-center gap-2 text-sm">
          <T context="switch, the bot takes new work">On</T>
          <Switch
            checked={!bot.paused}
            disabled={!canEdit || busy}
            onCheckedChange={(active) => void togglePaused(active)}
          />
        </label>
      </header>
      {bot.paused ? (
        <p className="text-muted-foreground text-xs">
          <T>
            Paused. Turns already lined up still run one after another, and no new one starts after
            them. New messages wait and are delivered in order when you turn it back on. Heartbeats
            and timed tasks are skipped, and other agents cannot message it. You can still write in
            its threads yourself, and it will answer.
          </T>
        </p>
      ) : null}
      <FormError error={error} />
      <BotApprovals
        environmentId={environmentId}
        entry={entry}
        onChanged={props.onChanged}
        onClose={props.onClose}
      />
      <div className="max-w-full overflow-x-auto">
        <ToggleGroup
          aria-label={m(msg("Bot settings"))}
          value={[tab]}
          onValueChange={([next]) => {
            if (next !== undefined) setTab(next as Tab);
          }}
        >
          {TABS.map(([value, label]) => (
            <ToggleGroupItem key={value} value={value}>
              {m(label)}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      {tab === "identity" ? (
        <BotIdentityForm environmentId={environmentId} entry={entry} canEdit={canEdit} />
      ) : tab === "memory" ? (
        <BotNotesEditor
          environmentId={environmentId}
          bot={{ botId: bot.id, name: bot.name }}
          canEdit={canEdit}
        />
      ) : tab === "plugins" ? (
        <BotPluginsSection
          environmentId={environmentId}
          projectId={props.projectId}
          bot={bot}
          canEdit={canEdit}
        />
      ) : (
        <BotScheduleSection environmentId={environmentId} bot={bot} canEdit={canEdit} />
      )}
    </>
  );
}

/** Everything of this bot's that waits on a person, each with the place N9 already answers it. */
function BotApprovals(props: {
  readonly environmentId: EnvironmentId;
  readonly entry: OpenClawBot;
  readonly onChanged: () => void;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const { environmentId } = props;
  const accept = useAtomCommand(roomEnvironment.acceptPending, { reportFailure: false });
  const canAccept = useAtomValue(roomEnvironment.acceptPending.permissionAtom(environmentId));
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const waiting = props.entry.memberships.filter(({ member }) => member.health === "waiting");
  const proposals = props.entry.memberships.flatMap((membership) =>
    membership.proposals.map((delivery) => ({ membership, delivery })),
  );
  if (waiting.length === 0 && proposals.length === 0) return null;
  return (
    <section className="flex flex-col gap-2 rounded-md border border-warning/40 bg-warning/8 p-3 text-sm">
      {waiting.map(({ roomId, roomName, member }) => (
        <div key={roomId} className="flex items-center justify-between gap-2">
          <p className="min-w-0">{m(msg`Needs your approval in ${{ room: roomName }}`)}</p>
          <Button
            size="compact"
            variant="outline"
            onClick={() => {
              props.onClose();
              const threadRef = scopeThreadRef(environmentId, member.threadId);
              // The approval is in the conversation, whatever mode the thread was left in.
              setThreadWorkspaceMode(threadRef, "coding");
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(threadRef),
              });
            }}
          >
            <T>Review in thread</T>
          </Button>
        </div>
      ))}
      {proposals.map(({ membership, delivery }) => (
        <div key={delivery.deliveryId} className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p>
              {m(
                msg`${{ author: delivery.author.name }} wants to hand over work in ${{ room: membership.roomName }}`,
              )}
            </p>
            <p className="line-clamp-3 break-words text-muted-foreground text-xs">
              {roomEnvelopePayload(delivery.text)}
            </p>
          </div>
          <Button
            size="compact"
            variant="outline"
            disabled={!canAccept || busyId !== null}
            onClick={async () => {
              setBusyId(delivery.deliveryId);
              const result = await accept({
                environmentId,
                input: { roomId: membership.roomId, deliveryId: delivery.deliveryId },
              });
              setBusyId(null);
              setError(roomCommandFailure(result));
              props.onChanged();
            }}
          >
            <T>Accept</T>
          </Button>
        </div>
      ))}
      <FormError error={error} />
    </section>
  );
}

const identityDraft = ({ bot, identity }: OpenClawBot) => ({
  newBotName: bot.name,
  persona: bot.persona,
  runtimeModeLimit: bot.runtimeModeLimit,
  admin: bot.admin,
  emoji: identity.emoji ?? "",
  theme: identity.theme ?? "",
  creature: identity.creature ?? "",
  vibe: identity.vibe ?? "",
});

function BotIdentityForm(props: {
  readonly environmentId: EnvironmentId;
  readonly entry: OpenClawBot;
  readonly canEdit: boolean;
}) {
  const gt = useGT();
  const { environmentId, entry } = props;
  const update = useAtomCommand(botManagementEnvironment.updateIdentity, { reportFailure: false });
  const choices = useBotModelChoices(environmentId);
  const [patch, setPatch] = useState<Partial<ReturnType<typeof identityDraft>>>({});
  const [modelKey, setModelKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saved = identityDraft(entry);
  const draft = { ...saved, ...patch };
  const model = choices.find((choice) =>
    modelKey === null
      ? choice.instanceId === entry.bot.defaultModel.instanceId &&
        choice.model === entry.bot.defaultModel.model
      : choice.key === modelKey,
  );
  const changed = (key: keyof typeof saved) => draft[key] !== saved[key];
  const identityKeys = (["emoji", "theme", "creature", "vibe"] as const).filter(changed);
  const dirty =
    modelKey !== null ||
    identityKeys.length > 0 ||
    changed("newBotName") ||
    changed("persona") ||
    changed("runtimeModeLimit") ||
    changed("admin");
  const disabled = !props.canEdit || busy;
  const save = async () => {
    if (disabled || !dirty) return;
    setBusy(true);
    setError(null);
    const result = await update({
      environmentId,
      input: {
        botId: entry.bot.id,
        ...(changed("newBotName") ? { name: draft.newBotName.trim() } : {}),
        ...(changed("persona") ? { persona: draft.persona } : {}),
        ...(changed("runtimeModeLimit") ? { runtimeModeLimit: draft.runtimeModeLimit } : {}),
        ...(changed("admin") ? { admin: draft.admin } : {}),
        ...(modelKey === null || model === undefined
          ? {}
          : { defaultModel: { instanceId: model.instanceId, model: model.model } }),
        ...(identityKeys.length === 0
          ? {}
          : { identity: Object.fromEntries(identityKeys.map((key) => [key, draft[key].trim()])) }),
      },
    });
    setBusy(false);
    const failure = roomCommandFailure(result);
    setError(failure);
    if (failure !== null) return;
    setPatch({});
    setModelKey(null);
  };
  const details = [
    ["emoji", gt`Emoji`],
    ["theme", gt({ context: "bot identity field, a color or style" })`Theme`],
    ["creature", gt({ context: "bot identity field, what kind of being it is" })`Creature`],
    ["vibe", gt({ context: "bot identity field, its manner" })`Vibe`],
  ] as const;
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <NewBotFields
        draft={draft}
        disabled={disabled}
        adminHint={<T>Other bots only work in the folders of their rooms.</T>}
        onChange={(next) => setPatch((current) => ({ ...current, ...next }))}
      />
      <p className="text-muted-foreground text-xs">
        <T>
          A lower mode limit applies from the bot's next turn. Raising it leaves its existing
          threads as they are.
        </T>
      </p>
      <BotModelSelect
        choices={choices}
        selected={model ?? null}
        disabled={disabled}
        onChange={setModelKey}
      />
      <p className="text-muted-foreground text-xs">
        <T>Used when the bot joins a room. Rooms it is already in keep their model.</T>
      </p>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {details.map(([key, label]) => (
          <label key={key} className="flex min-w-0 flex-col gap-1.5 text-sm">
            <span className="font-medium">{label}</span>
            <Input
              size="sm"
              value={draft[key]}
              maxLength={200}
              disabled={disabled}
              onChange={(event) => {
                const { value } = event.currentTarget;
                setPatch((current) => ({ ...current, [key]: value }));
              }}
            />
          </label>
        ))}
      </div>
      <FormError error={error} />
      <div className="flex justify-end gap-2">
        {dirty ? (
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setPatch({});
              setModelKey(null);
              setError(null);
            }}
          >
            <T>Cancel</T>
          </Button>
        ) : null}
        <Button type="submit" disabled={disabled || !dirty || draft.newBotName.trim() === ""}>
          <T>Save</T>
        </Button>
      </div>
    </form>
  );
}

function useBotModelChoices(environmentId: EnvironmentId) {
  const settings = useEnvironmentSettings(environmentId);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  return botModelChoices(providerInstanceEntriesFor(providers, settings, null));
}

function FormError(props: { readonly error: string | null }) {
  return props.error === null ? null : (
    <p role="alert" className="text-destructive text-sm">
      {props.error}
    </p>
  );
}
