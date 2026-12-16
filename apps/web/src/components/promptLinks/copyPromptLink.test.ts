import { scopeThreadRef } from "@n9tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ComposerContextId } from "@n9tools/contracts";
import { formatComposerContextReference } from "@n9tools/shared/composerContextReferences";
import { parseNewThreadLink } from "@n9tools/client-runtime/prompt-links";
import { promptLinkAppPath } from "@n9tools/shared/promptLinks";
import { describe, expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "~/composerDraftStore";

import { composerPromptLink } from "./copyPromptLink";

// The personal build links to the origin serving the app, which a unit test has no window for.
function servedFrom(origin: string): Disposable {
  vi.stubGlobal("window", { location: { origin } });
  return { [Symbol.dispose]: () => vi.unstubAllGlobals() };
}

describe("composerPromptLink", () => {
  it("shares a draft's context chips as their labels, as a sent message's link does", () => {
    using _origin = servedFrom("http://127.0.0.1:3773");
    const target = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));
    const image = formatComposerContextReference({
      kind: "image",
      contextId: "image_abc" as ComposerContextId,
      label: "screenshot.png",
    });
    useComposerDraftStore.getState().setPrompt(target, `Why does ${image} look wrong?`);

    const link = composerPromptLink({
      target,
      project: undefined,
      providers: [],
      threadModelSelection: null,
      threadStarted: false,
      withContext: false,
    });

    expect(link).not.toBeNull();
    const parsed = parseNewThreadLink(new URL(link!).search);
    expect(parsed).toMatchObject({
      ok: true,
      value: { prompt: { text: "Why does screenshot.png look wrong?" } },
    });
  });

  it("keeps the first line's indentation, as a sent message does", () => {
    using _origin = servedFrom("http://127.0.0.1:3773");
    const target = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-2"));
    useComposerDraftStore.getState().setPrompt(target, '    if ready:\n        print("go")\n');

    const link = composerPromptLink({
      target,
      project: undefined,
      providers: [],
      threadModelSelection: null,
      threadStarted: false,
      withContext: false,
    });

    expect(link).not.toBeNull();
    const parsed = parseNewThreadLink(new URL(link!).search);
    expect(parsed).toMatchObject({
      ok: true,
      value: { prompt: { text: '    if ready:\n        print("go")' } },
    });
  });

  it.each(["t4code://app", "null"])(
    "shares an app link when the page is served from %j, which no recipient can open",
    (origin) => {
      using _origin = servedFrom(origin);
      const target = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-3"));
      useComposerDraftStore.getState().setPrompt(target, "Fix it");

      const link = composerPromptLink({
        target,
        project: undefined,
        providers: [],
        threadModelSelection: null,
        threadStarted: false,
        withContext: false,
      });

      expect(link).toBe("n9://new?prompt=Fix+it");
      expect(promptLinkAppPath(link!)).toBe("/new?prompt=Fix+it");
    },
  );
});
