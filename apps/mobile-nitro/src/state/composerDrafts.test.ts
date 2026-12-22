import { EnvironmentId, ThreadId } from "@n9tools/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@n9tools/shared/composerContextReferences";
import { Persistence } from "@n9tools/client-runtime/platform";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";
import { expect, it } from "@effect/vitest";

/** The phone's files. `stepsLeft` file operations succeed, then the app counts as killed. */
const device = vi.hoisted(() => ({
  cache: new Map<string, string>(),
  data: new Map<string, string>(),
  stepsLeft: Number.POSITIVE_INFINITY,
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
      readDataFile: (path: string) => step(() => device.data.get(path)),
      writeDataFile: (path: string, contents: string) =>
        step(() => void device.data.set(path, contents)),
    }),
  };
});
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));

const EnvironmentOwnedData = await import("../connection/environmentOwnedData.ts");
const {
  addComposerDraftRecord,
  clearComposerDraft,
  composerDraftContext,
  readComposerDraft,
  restoreComposerDraft,
  setComposerDraftText,
} = await import("./composerDrafts.ts");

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
  }).pipe(Effect.provide(EnvironmentOwnedData.layer)),
);

it("saves drafts outside the cache directory", async () => {
  setComposerDraftText("env-2:durable", "keep me");

  await vi.waitFor(() =>
    expect(device.data.get("composer-drafts.json") ?? "").toContain("keep me"),
  );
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
