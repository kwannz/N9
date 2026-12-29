import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import type { AtomCommandResult } from "@n9tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@n9tools/client-runtime/state/shell";
import {
  CommandId,
  EnvironmentId,
  OrchestrationV2DispatchCommandError,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type RuntimeMode,
  type ServerProvider,
} from "@n9tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@n9tools/contracts/settings";
import { createModelSelection } from "@n9tools/shared/model";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const mocks = vi.hoisted(() => ({
  setModelSelection: null as ((value: unknown) => Promise<AtomCommandResult<void, unknown>>) | null,
  fetchRooms: null as (() => Promise<AtomCommandResult<unknown, unknown>>) | null,
}));

vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => () => mocks.fetchRooms?.()) as never,
}));

vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() => (value: unknown) => mocks.setModelSelection?.(value)) as never,
}));

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      threadShellAtom: ((ref: { threadId: string }) => shellAtom(ref.threadId)) as never,
    },
  };
});

import { render } from "../../../test/render";
import { queuedRunEditDraftId, useComposerDraftStore } from "../../composerDraftStore";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { useComposerSelection } from "./useComposerSelection";

// Kept alive so a shell set before the hook mounts is still there when it saves a pick.
const shellAtom = Atom.family((_threadId: string) => Atom.make<unknown>(null).pipe(Atom.keepAlive));

function setup() {
  const setModelSelection = vi.fn<(value: unknown) => Promise<AtomCommandResult<void, unknown>>>();
  mocks.setModelSelection = setModelSelection;
  return { setModelSelection };
}

const environmentId = EnvironmentId.make("environment-local");
const cursor = ProviderInstanceId.make("cursor");
const stored = createModelSelection(cursor, "claude-opus-5-5", [{ id: "effort", value: "medium" }]);

const providers: ReadonlyArray<ServerProvider> = [
  {
    instanceId: cursor,
    driver: ProviderDriverKind.make("cursor"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [{ slug: "auto-smart", name: "Auto", isCustom: false, capabilities: {} }],
    slashCommands: [],
    skills: [],
  },
];

// The hook reads only the thread's identity and stored selection.
function cursorThread(id: string) {
  return { environmentId, id: ThreadId.make(id), modelSelection: stored } as EnvironmentThreadShell;
}

function Picker(props: {
  thread: EnvironmentThreadShell;
  runtime: Parameters<typeof useComposerSelection>[0]["activeRuntime"];
  model?: string;
  settings?: UnifiedSettings;
  providers?: ReadonlyArray<ServerProvider>;
  draftTarget?: Parameters<typeof useComposerSelection>[0]["composerDraftTarget"];
  runtimeMode?: RuntimeMode;
  setThreadError?: (threadId: ThreadId, error: string | null) => void;
}) {
  const { onProviderModelSelectStable, handleRuntimeModeChangeStable } = useComposerSelection({
    environmentId,
    composerDraftTarget: props.draftTarget ?? scopeThreadRef(environmentId, props.thread.id),
    draftThread: null,
    activeThread: props.thread,
    activeRuntime: props.runtime,
    activeProjectSettings: { settings: { newWorktreesStartFromOrigin: false } },
    settings: props.settings ?? DEFAULT_UNIFIED_SETTINGS,
    providerStatuses: props.providers ?? providers,
    lockedProvider: null,
    supportsProviderSwitchingViaHandoff: true,
    multipleModelSelections: null,
    runtimeMode: props.runtimeMode ?? "full-access",
    isLocalDraftThread: false,
    canOverrideServerThreadEnvMode: false,
    setPendingServerThreadEnvModeEntry: () => {},
    setPendingServerThreadStartFromOriginByThreadId: () => {},
    scheduleComposerFocus: () => {},
    capabilities: undefined,
    setThreadError: props.setThreadError ?? (() => {}),
  });
  return (
    <>
      <button
        type="button"
        onClick={() =>
          onProviderModelSelectStable(
            props.thread.modelSelection.instanceId,
            props.model ?? stored.model,
          )
        }
      >
        Pick the model
      </button>
      <button type="button" onClick={() => handleRuntimeModeChangeStable("approval-required")}>
        Ask for approval
      </button>
    </>
  );
}

it("saves a re-picked model again when its first save failed", async () => {
  const { setModelSelection } = setup();
  setModelSelection
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("offline"))))
    .mockResolvedValue(AsyncResult.success(undefined));
  const thread = cursorThread("thread-cursor-retry");
  appAtomRegistry.set(shellAtom(thread.id), thread);
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Picker thread={thread} runtime={null} model="auto-smart" />
    </AppAtomRegistryProvider>,
  );
  const pick = page.getByRole("button", { name: "Pick the model" });
  await pick.click();
  await vi.waitFor(() => expect(setModelSelection).toHaveBeenCalledTimes(1));
  await pick.click();

  const autoSave = expect.objectContaining({
    input: {
      threadId: thread.id,
      modelSelection: expect.objectContaining({ instanceId: cursor, model: "auto-smart" }),
    },
  });
  await vi.waitFor(() => expect(setModelSelection.mock.calls).toEqual([[autoSave], [autoSave]]));
});

it("keeps a queued edit's model pick in its own draft", async () => {
  const { setModelSelection } = setup();
  const thread = cursorThread("thread-queued-edit");
  const threadRef = scopeThreadRef(environmentId, thread.id);
  const draftTarget = queuedRunEditDraftId(threadRef, RunId.make("queued-run"));
  await using _screen = await render(
    <Picker thread={thread} runtime={null} model="auto-smart" draftTarget={draftTarget} />,
  );
  await page.getByRole("button", { name: "Pick the model" }).click();
  const store = useComposerDraftStore.getState();
  expect(store.getComposerDraft(draftTarget)?.modelSelectionByProvider[cursor]?.model).toBe(
    "auto-smart",
  );
  expect(store.getComposerDraft(threadRef)).toBeNull();
  expect(setModelSelection).not.toHaveBeenCalled();
});

it("keeps a started thread's hidden model when its checked row is picked again", async () => {
  const { setModelSelection } = setup();
  setModelSelection.mockResolvedValue(AsyncResult.success(undefined));
  const codex = ProviderInstanceId.make("codex");
  const sol = createModelSelection(codex, "gpt-6.1-sol", [{ id: "effort", value: "xhigh" }]);
  const thread = {
    environmentId,
    id: ThreadId.make("thread-hidden-model"),
    modelSelection: sol,
  } as EnvironmentThreadShell;
  const codexProviders: ReadonlyArray<ServerProvider> = [
    {
      ...providers[0]!,
      instanceId: codex,
      driver: ProviderDriverKind.make("codex"),
      models: [
        { slug: "gpt-6.1-sol", name: "Sol", isCustom: false, capabilities: {} },
        { slug: "gpt-6-astra", name: "Astra", isCustom: false, isDefault: true, capabilities: {} },
      ],
    },
  ];
  const settings: UnifiedSettings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    providerModelPreferences: { [codex]: { hiddenModels: ["gpt-6.1-sol"], modelOrder: [] } },
  };
  appAtomRegistry.set(shellAtom(thread.id), thread);
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Picker
        thread={thread}
        runtime={null}
        model="gpt-6.1-sol"
        settings={settings}
        providers={codexProviders}
      />
    </AppAtomRegistryProvider>,
  );
  await page.getByRole("button", { name: "Pick the model" }).click();

  const draft = useComposerDraftStore
    .getState()
    .getComposerDraft(scopeThreadRef(environmentId, thread.id));
  expect(draft?.modelSelectionByProvider[codex]?.model).not.toBe("gpt-6-astra");
  for (const [call] of setModelSelection.mock.calls) {
    expect(call).not.toMatchObject({ input: { modelSelection: { model: "gpt-6-astra" } } });
  }
});

it("saves a lower permission mode at once only on the thread that hosts a room", async () => {
  const { setModelSelection } = setup();
  setModelSelection.mockResolvedValue(AsyncResult.success(undefined));
  const fetchRooms = vi.fn(async () =>
    AsyncResult.success({
      rooms: [
        { room: { hostThreadId: "thread-host", archivedAt: null, projectBinding: "project" } },
      ],
    }),
  );
  mocks.fetchRooms = fetchRooms;
  const idle = (id: string) =>
    ({ ...cursorThread(id), runtimeMode: "full-access" }) as EnvironmentThreadShell;
  const pick = page.getByRole("button", { name: "Ask for approval" });
  const pickedMode = (id: string) =>
    useComposerDraftStore
      .getState()
      .getComposerDraft(scopeThreadRef(environmentId, ThreadId.make(id)))?.runtimeMode;

  {
    await using _screen = await render(
      <AppAtomRegistryProvider>
        <Picker thread={idle("thread-plain")} runtime={null} />
      </AppAtomRegistryProvider>,
    );
    await pick.click();
    await vi.waitFor(() => expect(fetchRooms).toHaveBeenCalledTimes(1));
    expect(pickedMode("thread-plain")).toBe("approval-required");
  }
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Picker thread={idle("thread-host")} runtime={null} />
    </AppAtomRegistryProvider>,
  );
  await pick.click();
  await vi.waitFor(() => expect(setModelSelection).toHaveBeenCalledTimes(1));
  expect(setModelSelection).toHaveBeenCalledWith(
    expect.objectContaining({
      input: expect.objectContaining({
        threadId: "thread-host",
        runtimeMode: "approval-required",
      }),
    }),
  );
  expect(pickedMode("thread-host")).toBe("approval-required");
});

it("retries a refused lower mode when the person picks it again after stopping the turn", async () => {
  const { setModelSelection } = setup();
  mocks.fetchRooms = async () =>
    AsyncResult.success({
      rooms: [
        { room: { hostThreadId: "thread-retry", archivedAt: null, projectBinding: "project" } },
      ],
    });
  setModelSelection
    .mockResolvedValueOnce(
      AsyncResult.failure(
        Cause.fail(
          new OrchestrationV2DispatchCommandError({
            commandId: CommandId.make("command"),
            commandType: "thread.runtime-mode.set",
            message: "Stop the current turn to change the permission mode.",
            blockedByActiveTurn: true,
          }),
        ),
      ),
    )
    .mockResolvedValue(AsyncResult.success(undefined));
  const errors: Array<string | null> = [];
  const thread = { ...cursorThread("thread-retry"), runtimeMode: "full-access" } as const;
  const shown = (runtimeMode: RuntimeMode, saved: RuntimeMode) => (
    <AppAtomRegistryProvider>
      <Picker
        thread={{ ...thread, runtimeMode: saved } as EnvironmentThreadShell}
        runtime={null}
        runtimeMode={runtimeMode}
        setThreadError={(_threadId, error) => errors.push(error)}
      />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(shown("full-access", "full-access"));
  const pick = page.getByRole("button", { name: "Ask for approval" });
  await pick.click();
  await vi.waitFor(() => expect(errors.at(-1)).toMatch("Stop the current turn"));

  await screen.rerender(shown("approval-required", "full-access"));
  await pick.click();
  await vi.waitFor(() => expect(setModelSelection).toHaveBeenCalledTimes(2));
  expect(errors.at(-1)).toBeNull();

  await screen.rerender(shown("approval-required", "approval-required"));
  await pick.click();
  expect(setModelSelection).toHaveBeenCalledTimes(2);
});
