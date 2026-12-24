import * as NodeUtil from "node:util";

import { ProviderDriverKind, ProviderInstanceId, ThreadId } from "@n9tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { dispatchThreadModelSelectionUpdates, threadModelUpdate } from "./modelPropagation.ts";

const threadId = ThreadId.make("thread:propagation");
const previous = { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" };
const next = { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-reasoner" };

const captureLogs = () => {
  const entries: Array<string> = [];
  const logger = Logger.make(({ message }) => {
    entries.push(NodeUtil.inspect(message, { depth: null, breakLength: Infinity }));
  });
  return { entries, layer: Logger.layer([logger], { mergeWithExisting: false }) };
};

describe("modelPropagation", () => {
  it.effect("resolves custom-instance aliases through the provider driver", () =>
    Effect.sync(() => {
      const instanceId = ProviderInstanceId.make("codex_work");
      const provider = {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex Work",
        enabled: true,
        installed: true,
        status: "ready",
        availability: "available",
        auth: { status: "authenticated" },
        models: [{ slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null }],
      } as never;
      expect(
        threadModelUpdate(
          threadId,
          { instanceId, model: "5.4" },
          { instanceId, model: "gpt-5.4" },
          { providers: [provider] },
        ),
      ).toBeNull();
    }),
  );

  it.effect("logs getThreadRecords failures and continues", () =>
    Effect.gen(function* () {
      const { entries, layer } = captureLogs();
      const threads = {
        getThreadRecords: () => Effect.die("read failed"),
        dispatch: () => Effect.die("dispatch must not run after a read failure"),
      } as unknown as ThreadManagementService.ThreadManagementService["Service"];
      yield* dispatchThreadModelSelectionUpdates({
        threads,
        updates: [{ threadId, previous, next }],
      }).pipe(Effect.provide(layer));
      expect(entries.some((entry) => entry.includes("failed to read thread records"))).toBe(true);
    }),
  );

  it.effect("logs dispatch failures and continues", () =>
    Effect.gen(function* () {
      const { entries, layer } = captureLogs();
      let dispatchCalls = 0;
      const threads = {
        getThreadRecords: () =>
          Effect.succeed({
            thread: { deletedAt: null, modelSelection: previous },
          }),
        dispatch: () => {
          dispatchCalls += 1;
          return Effect.die("write failed");
        },
      } as unknown as ThreadManagementService.ThreadManagementService["Service"];
      yield* dispatchThreadModelSelectionUpdates({
        threads,
        updates: [{ threadId, previous, next }],
      }).pipe(Effect.provide(layer));
      expect(dispatchCalls).toBe(1);
      expect(entries.some((entry) => entry.includes("failed to sync thread model selection"))).toBe(
        true,
      );
    }),
  );
});
