import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  CommandId,
  EnvironmentId,
  ThreadId,
} from "@n9tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@n9tools/shared/composerContextReferences";
import { Persistence, ThreadTriageOutboxStore } from "@n9tools/client-runtime/platform";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import * as fc from "fast-check";
import { vi } from "vite-plus/test";
import { expect, it } from "@effect/vitest";

/** The phone's files. `stepsLeft` file operations succeed, then the app counts as killed. */
const device = vi.hoisted(() => ({
  cache: new Map<string, string>(),
  data: new Map<string, string>(),
  stepsLeft: Number.POSITIVE_INFINITY,
  readsFail: false,
}));
vi.mock("../platform/native.ts", () => {
  const step = async <A>(run: () => A) => {
    if (device.stepsLeft-- <= 0) throw new Error("the app was killed");
    return run();
  };
  return {
    n9Platform: () => ({
      readCacheFile: (path: string) => step(() => device.cache.get(path)),
      removeCacheFiles: (path: string) => step(() => void device.cache.delete(path)),
      readDataFile: (path: string) =>
        step(() => {
          if (device.readsFail) throw new Error("the file could not be read");
          return device.data.get(path);
        }),
      writeDataFile: (path: string, contents: string) =>
        step(() => void device.data.set(path, contents)),
      getSecureItem: () => undefined,
    }),
  };
});
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));
vi.mock("../i18n/messages.ts", () => ({ m: String }));

const EnvironmentOwnedData = await import("../connection/environmentOwnedData.ts");
const {
  addComposerDraftRecord,
  clearComposerDraft,
  composerDraftContext,
  readComposerDraft,
  restoreComposerDraft,
  setComposerDraftText,
} = await import("./composerDrafts.ts");

// Transformed here, so a test that restarts the app does not spend its timeout on it.
await import("../connection/storage.ts");

/** Drafts save after a delay; on a virtual clock a stalled machine cannot outlast the wait for it. */
const saveClock = () => {
  vi.useFakeTimers();
  return {
    runSave: () => vi.advanceTimersByTimeAsync(1_000),
    [Symbol.dispose]: () => void vi.useRealTimers(),
  };
};

const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

it("sends the renamed thread's record for a chip written before the rename", () => {
  const before = threadContextRecord(ref, "Old title");
  addComposerDraftRecord("renamed", before);
  const text = `see ${formatComposerContextReference(before)}`;

  const after = threadContextRecord(ref, "New title");
  addComposerDraftRecord("renamed", after);

  expect(composerDraftContext("renamed", text)).toEqual([after]);
});

it("does not send a record whose chip sits inside a fenced code block", () => {
  const record = threadContextRecord(ref, "Title");
  addComposerDraftRecord("fenced", record);
  const text = `\`\`\`\n${formatComposerContextReference(record)}\n\`\`\``;

  expect(composerDraftContext("fenced", text)).toEqual([]);
});

it("keeps the follow-up typed while a failed send was pending", () => {
  setComposerDraftText("pending", "Check the build");
  clearComposerDraft("pending");
  setComposerDraftText("pending", "Also check the logs");

  restoreComposerDraft("pending", "Check the build", []);

  expect(readComposerDraft("pending").text).toBe("Check the build\n\nAlso check the logs");
});

it.effect("drops the drafts of a removed environment only", () =>
  Effect.gen(function* () {
    setComposerDraftText("env:thread", "removed");
    setComposerDraftText("env-2:thread", "kept");

    const cleanup = yield* Persistence.EnvironmentOwnedDataCleanup;
    yield* cleanup.clear(EnvironmentId.make("env"));

    expect(readComposerDraft("env:thread").text).toBe("");
    expect(readComposerDraft("env-2:thread").text).toBe("kept");
    // On disk already, as a restart does not repeat the cleanup.
    const saved = device.data.get("composer-drafts.json");
    expect(saved).toContain("kept");
    expect(saved).not.toContain("removed");
  }).pipe(Effect.provide(EnvironmentOwnedData.layer)),
);

it("saves drafts outside the cache directory", async () => {
  vi.resetModules();
  using clock = saveClock();
  const app = await import("./composerDrafts.ts");
  app.setComposerDraftText("env-2:durable", "keep me");
  await clock.runSave();

  expect(device.data.get("composer-drafts.json") ?? "").toContain("keep me");
});

it("carries a file older builds cached over whole, whichever step the app is killed at", async () => {
  const { readDurableFile, writeDurableFile } = await import("../platform/durableFiles.ts");
  for (let steps = 0; steps <= 4; steps++) {
    device.data.delete("carried.json");
    device.cache.set("carried.json", "saved by an older build");
    device.stepsLeft = steps;
    await readDurableFile("carried.json").catch(() => undefined);

    device.stepsLeft = Number.POSITIVE_INFINITY;
    expect(await readDurableFile("carried.json"), `killed after ${steps} steps`).toBe(
      "saved by an older build",
    );
    expect(device.cache.has("carried.json")).toBe(false);

    // A cached copy left behind never replaces what was saved since.
    await writeDurableFile("carried.json", "newer");
    device.cache.set("carried.json", "stale");
    expect(await readDurableFile("carried.json")).toBe("newer");
  }
});

/** What a freshly started app reads through its connection storage. */
const startApp = Effect.gen(function* () {
  vi.resetModules();
  const storage = yield* Effect.promise(() => import("../connection/storage.ts"));
  const owned = yield* Effect.promise(() => import("../connection/environmentOwnedData.ts"));
  const outbox = yield* ThreadTriageOutboxStore.pipe(Effect.provide(storage.layer));
  return {
    outbox,
    cleanup: yield* Persistence.EnvironmentOwnedDataCleanup.pipe(Effect.provide(owned.layer)),
    environments: outbox
      .update((stored) => stored)
      .pipe(Effect.map((stored) => stored.map((entry) => entry.environmentId))),
  };
});

it.effect("keeps settles taken offline across a restart until their environment is removed", () =>
  Effect.gen(function* () {
    const settle = (environmentId: string) => ({
      environmentId: EnvironmentId.make(environmentId),
      threadId: ref.threadId,
      commandId: CommandId.make(`command-${environmentId}`),
      action: { type: "settle" as const },
      queuedAt: DateTime.makeUnsafe("2026-12-01T12:00:00.000Z"),
      seen: "[]",
    });
    const first = yield* startApp;
    yield* first.outbox.update((stored) => [...stored, settle("removed"), settle("kept")]);
    expect(device.data.get("thread-triage-outbox.json") ?? "").toContain("command-kept");

    const second = yield* startApp;
    expect(yield* second.environments).toEqual(["removed", "kept"]);

    yield* second.cleanup.clear(EnvironmentId.make("removed"));
    expect(yield* (yield* startApp).environments).toEqual(["kept"]);
  }),
);

const DRAFTS_FILE = "composer-drafts.json";
const savedDrafts = (drafts: Record<string, string>) =>
  JSON.stringify({
    version: 1,
    drafts: Object.fromEntries(Object.entries(drafts).map(([key, text]) => [key, { text }])),
  });

// oxlint-disable-next-line n9code/no-test-timeout-or-unreasoned-skip -- exhaustive failure-matrix stress loop with fake timers, not a hidden wall-clock wait.
it("never drops a saved draft, whichever reads of the file fail", async () => {
  vi.useFakeTimers();
  try {
    const edits = [0, 1, 2];
    for (let failures = 0; failures < 2 ** edits.length; failures++) {
      device.data.set(DRAFTS_FILE, savedDrafts({ "env:saved": "precious" }));
      vi.resetModules();
      const app = await import("./composerDrafts.ts");
      for (const edit of edits) {
        device.readsFail = (failures & (1 << edit)) !== 0;
        app.setComposerDraftText(`env:${edit}`, `typed ${edit}`);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(device.data.get(DRAFTS_FILE), `failures ${failures}`).toContain("precious");
      }
      device.readsFail = false;
      app.setComposerDraftText("env:last", "typed last");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(app.readComposerDraft("env:saved").text).toBe("precious");
      for (const text of ["precious", "typed 0", "typed 1", "typed 2", "typed last"]) {
        expect(device.data.get(DRAFTS_FILE), `failures ${failures}`).toContain(text);
      }
    }
  } finally {
    device.readsFail = false;
    vi.useRealTimers();
  }
}, 60_000);

// oxlint-disable-next-line n9code/no-test-timeout-or-unreasoned-skip -- exhaustive failure-matrix stress loop with fake timers, not a hidden wall-clock wait.
it("keeps a thread's saved draft and what is typed into it, whichever reads of the file fail", async () => {
  vi.useFakeTimers();
  try {
    const key = "env:saved";
    const edits = ["typed", "cleared", "typed", "restored"] as const;
    for (let failures = 0; failures < 2 ** edits.length; failures++) {
      device.data.set(DRAFTS_FILE, savedDrafts({ [key]: "precious" }));
      vi.resetModules();
      const app = await import("./composerDrafts.ts");
      const expected = new Set(["precious"]);
      for (const [index, edit] of [...edits, "typed" as const].entries()) {
        device.readsFail = (failures & (1 << index)) !== 0;
        // A composer edits the text it shows, so a send clears only what was visible.
        const shown = app.readComposerDraft(key).text;
        if (edit === "cleared") {
          for (const text of expected) if (shown.includes(text)) expected.delete(text);
          app.clearComposerDraft(key);
        } else {
          expected.add(`${edit} ${index}`);
          if (edit === "typed") app.setComposerDraftText(key, `${shown}${edit} ${index}`);
          else app.restoreComposerDraft(key, `${edit} ${index}`, []);
        }
        await vi.advanceTimersByTimeAsync(1_000);
        if (expected.has("precious")) {
          expect(device.data.get(DRAFTS_FILE), `failures ${failures}`).toContain("precious");
        }
      }
      const { text } = app.readComposerDraft(key);
      for (const kept of ["precious", "typed 0", "typed 2", "restored 3", "typed 4"]) {
        const count = text.split(kept).length - 1;
        expect(count, `failures ${failures}: ${kept} in ${text}`).toBe(expected.has(kept) ? 1 : 0);
      }
      expect(device.data.get(DRAFTS_FILE)).toBe(savedDrafts({ [key]: text }));
    }
  } finally {
    device.readsFail = false;
    vi.useRealTimers();
  }
}, 60_000);

it("∀ sends, replies and typing: an app killed at any point keeps the text no server confirmed", async () => {
  const steps = fc.array(fc.constantFrom("send", "confirm", "refuse", "type"), { maxLength: 12 });
  vi.resetModules();
  using clock = saveClock();
  const app = await import("./composerDrafts.ts");
  let run = 0;
  await fc.assert(
    fc.asyncProperty(steps, async (events) => {
      const key = `env:killed-${run++}`;
      const inFlight: Array<{ text: string; release: () => void }> = [];
      const confirmed: string[] = [];
      for (const [index, event] of events.entries()) {
        const shown = app.readComposerDraft(key).text;
        if (event === "type") app.setComposerDraftText(key, `${shown}<${index}>`);
        else if (event === "send") {
          const text = `${shown}<${index}>`;
          app.setComposerDraftText(key, text);
          inFlight.push({ text, release: app.holdSentDraft(key, text, []) });
          app.clearComposerDraft(key);
        } else {
          const sent = inFlight.shift();
          sent?.release();
          if (sent && event === "refuse") app.restoreComposerDraft(key, sent.text, []);
          if (sent && event === "confirm") confirmed.push(sent.text);
        }
        await clock.runSave();
        const { drafts } = JSON.parse(device.data.get(DRAFTS_FILE) ?? '{"drafts":{}}');
        const saved: string = drafts[key]?.text ?? "";
        for (const { text } of inFlight) expect(saved).toContain(text);
        for (const text of confirmed) expect(saved).not.toContain(text);
      }
    }),
  );
});

it("saves a joined draft that names more records than one message can carry", async () => {
  const records = (from: number) =>
    Array.from({ length: COMPOSER_CONTEXT_MAX_RECORDS }, (_, index) =>
      threadContextRecord({ ...ref, threadId: ThreadId.make(`thread-${from + index}`) }, "Title"),
    );
  device.data.set(
    DRAFTS_FILE,
    JSON.stringify({
      version: 1,
      drafts: { "env:full": { text: "precious", context: { version: 1, records: records(0) } } },
    }),
  );
  vi.resetModules();
  using clock = saveClock();
  const app = await import("./composerDrafts.ts");
  const typed = records(COMPOSER_CONTEXT_MAX_RECORDS / 2);
  app.restoreComposerDraft("env:full", "typed", typed);
  await clock.runSave();
  expect(device.data.get(DRAFTS_FILE)).toContain("precious\\n\\ntyped");
  expect(app.readComposerDraft("env:full").records).toEqual(typed);
});

it("copies a drafts file it cannot decode aside before saving over it", async () => {
  const unreadable = '{"version":2,"drafts":{"env:saved":"precious"}}';
  device.data.set(DRAFTS_FILE, unreadable);
  vi.resetModules();
  using clock = saveClock();
  const app = await import("./composerDrafts.ts");
  app.setComposerDraftText("env:new", "typed");
  await clock.runSave();
  expect(device.data.get(DRAFTS_FILE)).toContain("typed");
  expect(device.data.get("composer-drafts.unreadable.json")).toContain(unreadable);
});

it.effect("keeps unsent reviews out of the cache until their environment is removed", () =>
  Effect.gen(function* () {
    const file = "pull-request-drafts.json";
    const review = (environmentId: string) => ({
      [JSON.stringify([environmentId, "project", "", "acme/repo", 1])]: {
        summary: `summary for ${environmentId}`,
        comment: "",
        comments: [],
      },
    });
    device.cache.set(
      file,
      JSON.stringify({ version: 1, drafts: { ...review("removed"), ...review("kept") } }),
    );
    vi.resetModules();
    yield* Effect.promise(() => import("./pullRequestReviewDrafts.ts"));
    const { layer } = yield* Effect.promise(() => import("../connection/environmentOwnedData.ts"));
    const cleanup = yield* Persistence.EnvironmentOwnedDataCleanup.pipe(Effect.provide(layer));

    device.readsFail = true;
    yield* cleanup.clear(EnvironmentId.make("removed"));
    device.readsFail = false;
    expect(device.cache.get(file)).toContain("summary for removed");

    yield* cleanup.clear(EnvironmentId.make("removed"));
    expect(device.cache.has(file)).toBe(false);
    expect(device.data.get(file)).toContain("summary for kept");
    expect(device.data.get(file)).not.toContain("summary for removed");
  }),
);
