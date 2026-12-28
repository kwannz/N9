import { Persistence } from "@n9tools/client-runtime/platform";
import { AuthOrchestrationOperateScope, EnvironmentId } from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { it as effectIt } from "@effect/vitest";
import * as fc from "fast-check";
import { expect, it, vi } from "vite-plus/test";

const { device, registry, phaseAtom, configAtom, runAttachmentUploadCycle } = vi.hoisted(() => ({
  device: { cache: new Map<string, string>(), data: new Map<string, string>() },
  registry: { current: undefined as unknown },
  phaseAtom: { current: undefined as unknown },
  configAtom: { current: undefined as unknown },
  runAttachmentUploadCycle: vi.fn(),
}));

vi.mock("app-n9uikit", () => ({ N9UIKit: vi.fn() }));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({ resizeImageAttachments: true }),
}));
vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "id",
  n9Platform: () => ({
    writeCacheFile: async (path: string, contents: string) => void device.cache.set(path, contents),
    readCacheFile: async (path: string) => device.cache.get(path),
    removeCacheFiles: async (path: string) => void device.cache.delete(path),
    readDataFile: async (path: string) => device.data.get(path),
    writeDataFile: async (path: string, contents: string) => void device.data.set(path, contents),
    keepCacheFile: async (path: string) => {
      const contents = device.cache.get(path);
      if (contents !== undefined && !device.data.has(path)) device.data.set(path, contents);
    },
    removeDataFile: async (path: string) => void device.data.delete(path),
  }),
}));
vi.mock("../platform/e2ee.ts", () => ({ environmentFetch: vi.fn(), isPinned: () => false }));
vi.mock("../ui/uikit.ts", () => ({ alert: () => {}, showAlert: async () => {} }));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("../connection/runtime.ts", () => ({ connectionAtomRuntime: {} }));
vi.mock("./assets.ts", () => ({ assetEnvironment: {} }));
vi.mock("./registry.ts", () => ({
  get appAtomRegistry() {
    return registry.current;
  },
}));
vi.mock("./environments.ts", () => ({
  environmentPresentations: { connectionPhaseAtom: () => phaseAtom.current },
  environmentShell: { statusAtom: () => Atom.make("empty") },
}));
vi.mock("./threadList.ts", () => ({ workspaceConnections: { environmentsAtom: Atom.make([]) } }));
vi.mock("./threads.ts", () => ({ undeliveredThreadKeysAtom: Atom.make(new Set<string>()) }));
vi.mock("./vcs.ts", () => ({ gitEnvironment: {} }));
vi.mock("./server.ts", () => ({
  environmentSession: {
    sessionStateAtom: () => Atom.make({ scopes: [AuthOrchestrationOperateScope] }),
    preparedConnectionValueAtom: () => Atom.make(Option.some({ httpBaseUrl: "http://host" })),
  },
  readEnvironmentScope: () => true,
  serverEnvironment: { configValueAtom: () => configAtom.current },
  sessionHasScope: () => true,
}));
vi.mock("@n9tools/client-runtime/state/attachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@n9tools/client-runtime/state/attachments")>()),
  createAttachmentEnvironmentAtoms: () => ({}),
  runAttachmentUploadCycle,
}));

// Transformed here, so a test that restarts the app does not spend its timeout on it.
await import("./threadOutbox.ts");

it("uploads a picked attachment once, after its environment has reconnected", async () => {
  const phase = Atom.make<"reconnecting" | "connected">("reconnecting").pipe(Atom.keepAlive);
  const serverConfig = { environment: { capabilities: {} } };
  const config = Atom.make<typeof serverConfig | null>(serverConfig).pipe(Atom.keepAlive);
  const atoms = AtomRegistry.make();
  registry.current = atoms;
  phaseAtom.current = phase;
  configAtom.current = config;
  runAttachmentUploadCycle.mockReturnValue(
    Effect.succeed({ status: "uploaded", attachmentId: "uploaded" }),
  );
  const { restoreDraftAttachments } = await import("./composerAttachments.ts");

  // Android drops the socket while a system picker covers the app; the pick lands before it is back.
  restoreDraftAttachments("draft", EnvironmentId.make("env"), [
    {
      id: "attachment",
      kind: "image",
      path: "composer-attachments/photo.png",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 1,
      width: 1,
      height: 1,
      thumbnailPath: "",
    },
  ]);
  expect(runAttachmentUploadCycle).not.toHaveBeenCalled();

  atoms.set(phase, "connected");
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(1);

  atoms.set(phase, "reconnecting");
  atoms.set(config, null);
  atoms.set(config, serverConfig);
  atoms.set(phase, "connected");
  expect(runAttachmentUploadCycle).toHaveBeenCalledTimes(1);
});

it("sends a folded paste as pasted text, and a picked file without a source", async () => {
  vi.resetModules();
  const serverConfig = {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: 1_000_000 } } },
  };
  registry.current = AtomRegistry.make();
  phaseAtom.current = Atom.make("reconnecting").pipe(Atom.keepAlive);
  configAtom.current = Atom.make(serverConfig).pipe(Atom.keepAlive);
  runAttachmentUploadCycle.mockReturnValue(
    Effect.succeed({ status: "uploaded", attachmentId: "uploaded" }),
  );
  const { addPastedTextAttachment, readDraftAttachments, uploadAttachmentsForSend } =
    await import("./composerAttachments.ts");
  const environmentId = EnvironmentId.make("env");

  await addPastedTextAttachment({ key: "draft", environmentId, text: "a long paste" });
  const result = await uploadAttachmentsForSend(environmentId, [
    ...readDraftAttachments("draft"),
    {
      id: "picked",
      kind: "file",
      path: "composer-attachments/notes.txt",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 1,
      width: 0,
      height: 0,
      thumbnailPath: "",
    },
  ]);

  expect(result._tag === "Ready" && result.references).toEqual([
    expect.objectContaining({ type: "file", source: { _tag: "pasted-text" } }),
    expect.not.objectContaining({ source: expect.anything() }),
  ]);

  // A queued message being edited keeps its attachments outside the draft.
  await addPastedTextAttachment({
    key: "queued-edit",
    environmentId,
    text: "a long paste",
    existingAttachmentNames: ["pasted-text.txt"],
  });
  expect(readDraftAttachments("queued-edit").map(({ name }) => name)).toEqual([
    "pasted-text-2.txt",
  ]);
});

const pastePath = (environmentId: string) => `composer-attachments/${environmentId}.txt`;
const queuedChat = (environmentId: string) => ({
  environmentId,
  threadId: `thread-${environmentId}`,
  messageId: `message-${environmentId}`,
  commandId: `command-${environmentId}`,
  text: `text-${environmentId}`,
  attachments: [
    {
      id: environmentId,
      kind: "file",
      path: pastePath(environmentId),
      name: "pasted-text.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
      width: 0,
      height: 0,
      thumbnailPath: "",
    },
  ],
  title: "Title",
  modelSelection: { instanceId: "codex", model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  projectId: "project",
  projectTitle: "Project",
  projectCwd: "/repo",
  workspaceMode: "local",
  branch: null,
  startFromOrigin: false,
  createdAt: "2026-12-01T12:00:00.000Z",
});

/** A freshly started app reading its saved outbox. */
const startApp = Effect.gen(function* () {
  vi.resetModules();
  const atoms = AtomRegistry.make();
  registry.current = atoms;
  const outbox = yield* Effect.promise(() => import("./threadOutbox.ts"));
  const owned = yield* Effect.promise(() => import("../connection/environmentOwnedData.ts"));
  expect(yield* Effect.promise(outbox.startThreadOutbox)).toBe(true);
  return {
    enqueue: outbox.enqueueNewChat,
    texts: () => atoms.get(outbox.threadOutboxAtom).map((chat) => chat.text),
    cleanup: yield* Persistence.EnvironmentOwnedDataCleanup.pipe(Effect.provide(owned.layer)),
  };
});

effectIt.effect("keeps an unsent chat and its files when the system clears caches", () =>
  Effect.gen(function* () {
    // An older build kept both in the cache.
    device.cache.set("thread-outbox.json", JSON.stringify({ chats: [queuedChat("old")] }));
    device.cache.set(pastePath("old"), "paste old");
    const first = yield* startApp;
    device.cache.set(pastePath("new"), "paste new");
    const chat = queuedChat("new") as unknown as Parameters<typeof first.enqueue>[0];
    expect(yield* Effect.promise(() => first.enqueue(chat))).toEqual({ queued: true });

    device.cache.clear();
    const second = yield* startApp;
    expect(second.texts()).toEqual(["text-old", "text-new"]);
    expect(device.data.get(pastePath("old"))).toBe("paste old");
    expect(device.data.get(pastePath("new"))).toBe("paste new");

    yield* second.cleanup.clear(EnvironmentId.make("old"));
    expect(device.data.get("thread-outbox.json")).not.toContain("text-old");
    expect(device.data.get("thread-outbox.json")).toContain("text-new");
    expect(device.data.has(pastePath("old"))).toBe(false);
  }),
);

it("∀ picks, removals and sends: an app killed at any point reopens with what no server confirmed", async () => {
  const environmentId = EnvironmentId.make("env");
  const steps = fc.array(fc.constantFrom("pick", "remove", "send", "confirm", "refuse"), {
    minLength: 1,
    maxLength: 10,
  });
  await fc.assert(
    fc.asyncProperty(steps, async (events) => {
      device.cache.clear();
      device.data.clear();
      registry.current = AtomRegistry.make();
      vi.resetModules();
      let app = await import("./composerAttachments.ts");
      const inFlight: Array<{ ids: ReadonlyArray<string>; settle: (ok: boolean) => void }> = [];
      const expected = new Set<string>();
      for (const [index, event] of events.entries()) {
        const drafted = app.readDraftAttachments("key");
        if (event === "pick") {
          const id = `photo-${index}`;
          device.cache.set(`${id}.jpg`, id);
          app.restoreDraftAttachments("key", environmentId, [
            ...drafted,
            {
              id,
              kind: "image",
              path: `${id}.jpg`,
              name: id,
              mimeType: "image/jpeg",
              sizeBytes: 1,
              width: 1,
              height: 1,
              thumbnailPath: "",
            },
          ]);
          expected.add(id);
        } else if (event === "remove" && drafted[0]) {
          app.removeDraftAttachment("key", environmentId, drafted[0].id);
          expected.delete(drafted[0].id);
        } else if (event === "send" && drafted.length > 0) {
          const release = app.takeDraftAttachments("key", environmentId, drafted);
          inFlight.push({
            ids: drafted.map((attachment) => attachment.id),
            settle: (ok) => {
              release();
              if (ok) app.discardAttachmentFiles(drafted);
              else app.restoreDraftAttachments("key", environmentId, drafted);
            },
          });
        } else if (event === "confirm" || event === "refuse") {
          const sent = inFlight.shift();
          sent?.settle(event === "confirm");
          if (event === "confirm") for (const id of sent?.ids ?? []) expected.delete(id);
        }
      }
      // The mocked files answer in microtasks, so this lets every queued save finish.
      for (let turn = 0; turn < 200; turn++) await Promise.resolve();
      // The system may clear the cache before the app opens again.
      device.cache.clear();
      registry.current = AtomRegistry.make();
      vi.resetModules();
      app = await import("./composerAttachments.ts");
      await app.loadDraftAttachments();
      const reopened = app.readDraftAttachments("key").map((attachment) => attachment.id);
      expect(new Set(reopened)).toEqual(expected);
      for (const id of expected) expect(device.data.get(`${id}.jpg`)).toBe(id);
    }),
    { numRuns: 25 },
  );
});
