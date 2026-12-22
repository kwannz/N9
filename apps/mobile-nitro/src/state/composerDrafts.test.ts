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

vi.mock("../platform/native.ts", () => ({
  n9Platform: () => ({ readCacheFile: async () => undefined, writeCacheFile: async () => {} }),
}));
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
