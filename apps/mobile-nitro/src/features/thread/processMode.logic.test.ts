import { ThreadId } from "@n9tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { effectiveProcessMode, processModeSettingsPatch } from "./processMode.logic.ts";

const threadId = ThreadId.make("thread-1");

const settings = (
  processModeDefault: boolean,
  processModeByThread: Readonly<Record<string, boolean>> = {},
) => ({ processModeDefault, processModeByThread });

describe("thread process mode", () => {
  it("follows the default until the thread has an override", () => {
    expect(effectiveProcessMode(settings(true), threadId)).toBe(true);
    expect(effectiveProcessMode(settings(false), threadId)).toBe(false);
  });

  it("uses an explicit on or off override for the thread", () => {
    expect(effectiveProcessMode(settings(false, { "thread-1": true }), threadId)).toBe(true);
    expect(effectiveProcessMode(settings(true, { "thread-1": false }), threadId)).toBe(false);
    expect(effectiveProcessMode(settings(true, { "thread-2": false }), threadId)).toBe(true);
  });

  it("patches only the thread's own key", () => {
    expect(processModeSettingsPatch(threadId, false)).toEqual({
      processModeByThread: { "thread-1": false },
    });
    expect(processModeSettingsPatch(threadId, true)).toEqual({
      processModeByThread: { "thread-1": true },
    });
  });
});
