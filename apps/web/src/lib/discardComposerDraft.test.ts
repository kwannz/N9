import { EnvironmentId, ProjectId, ThreadId } from "@n9tools/contracts";
import { scopeProjectRef, scopeThreadRef } from "@n9tools/client-runtime/environment";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { toastManager } from "../components/ui/toast";
import {
  type ComposerImageAttachment,
  DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { useThreadUndoNotice } from "../hooks/showThreadUndoNotice";
import { releaseDraftAttachments } from "./attachmentUploadQueue";
import { discardComposerDraft, discardComposerDraftContent } from "./discardComposerDraft";

vi.mock("./attachmentUploadQueue", () => ({ releaseDraftAttachments: vi.fn() }));
vi.mock("../lib/announce", () => ({ announce: vi.fn(), cancelAnnouncement: vi.fn() }));

const environmentId = EnvironmentId.make("environment-local");
const projectRef = scopeProjectRef(environmentId, ProjectId.make("project-1"));
const draftId = DraftId.make("draft-1");
const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread-1"));

function undoNotice() {
  const notice = useThreadUndoNotice.getState().notice;
  if (!notice) throw new Error("Undo notice is missing");
  return notice;
}

function imagePreview(name = "image.png") {
  const file = new File(["image bytes"], name, { type: "image/png" });
  const previewUrl = URL.createObjectURL(file);
  return {
    image: {
      type: "image",
      id: name,
      name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
      previewUrl,
    } satisfies ComposerImageAttachment,
    [Symbol.dispose]() {
      URL.revokeObjectURL(previewUrl);
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
});

afterEach(() => {
  vi.runAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("discardComposerDraft", () => {
  it("restores a discarded new-thread draft with its project mapping and a usable preview", async () => {
    using preview = imagePreview();
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId);
    store.setPrompt(draftId, "half-written prompt");
    store.addImage(draftId, preview.image);
    const before = useComposerDraftStore.getState();

    discardComposerDraft(draftId);
    expect(useComposerDraftStore.getState().getDraftSession(draftId)).toBeNull();
    await expect(fetch(preview.image.previewUrl)).rejects.toThrow();

    await undoNotice().undo();
    const after = useComposerDraftStore.getState();
    expect(after.getDraftSession(draftId)).toEqual(before.getDraftSession(draftId));
    expect(after.getComposerDraft(draftId)?.prompt).toBe("half-written prompt");
    expect(after.logicalProjectDraftThreadKeyByLogicalProjectKey).toEqual(
      before.logicalProjectDraftThreadKeyByLogicalProjectKey,
    );
    const restoredUrl = after.getComposerDraft(draftId)!.images[0]!.previewUrl;
    try {
      expect(await (await fetch(restoredUrl)).text()).toBe("image bytes");
    } finally {
      URL.revokeObjectURL(restoredUrl);
    }
  });

  it("keeps newer draft content and preserves the discarded backup when Undo is refused", async () => {
    const addToast = vi.spyOn(toastManager, "add").mockReturnValue("error-toast");
    using oldPreview = imagePreview("old.png");
    using newPreview = imagePreview("new.png");
    useComposerDraftStore.getState().addImage(threadRef, oldPreview.image);
    discardComposerDraft(threadRef);
    useComposerDraftStore.getState().setPrompt(threadRef, "new reply");
    useComposerDraftStore.getState().addImage(threadRef, newPreview.image);

    await undoNotice().undo();
    expect(addToast).toHaveBeenCalledOnce();
    expect(useThreadUndoNotice.getState().notice).toMatchObject({ action: "Discarded", count: 1 });
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe("new reply");
    expect(releaseDraftAttachments).not.toHaveBeenCalled();
    expect(await (await fetch(oldPreview.image.previewUrl)).text()).toBe("image bytes");
    expect(await (await fetch(newPreview.image.previewUrl)).text()).toBe("image bytes");

    useComposerDraftStore.getState().clearComposerContent(threadRef);
    await undoNotice().undo();
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.images).toEqual([
      oldPreview.image,
    ]);
  });
});

describe("discarded draft backups", () => {
  it.each([
    ["thread", threadRef],
    ["new-thread", draftId],
  ] as const)(
    "releases every preview and upload of a %s draft exactly once, and only when it is gone",
    async (kind, target) => {
      vi.spyOn(toastManager, "add").mockReturnValue("error-toast");
      const live = new Set<string>();
      const revoked: string[] = [];
      const createUrl = URL.createObjectURL.bind(URL);
      const revokeUrl = URL.revokeObjectURL.bind(URL);
      vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
        const url = createUrl(blob);
        live.add(url);
        return url;
      });
      vi.spyOn(URL, "revokeObjectURL").mockImplementation((url) => {
        revoked.push(url);
        revokeUrl(url);
      });
      const seen = { refused: 0, restoredAfterRefusal: 0 };
      let nextImage = 0;

      const run = async (steps: ReadonlyArray<string | number>) => {
        live.clear();
        revoked.length = 0;
        vi.mocked(releaseDraftAttachments).mockClear();
        useComposerDraftStore.setState({
          draftsByThreadKey: {},
          draftThreadsByThreadKey: {},
          logicalProjectDraftThreadKeyByLogicalProjectKey: {},
        });
        const store = useComposerDraftStore.getState();
        const images = () => store.getComposerDraft(target)?.images ?? [];
        const uploads: string[] = [];
        let refusedBefore = false;
        for (const step of steps) {
          if (kind === "new-thread") store.setProjectDraftThreadId(projectRef, draftId);
          const pending = useThreadUndoNotice.getState().notice;
          if (typeof step === "number") {
            vi.advanceTimersByTime(step);
          } else if (step === "image") {
            nextImage += 1;
            const { image } = imagePreview(`image-${nextImage}.png`);
            uploads.push(image.id);
            store.addImage(target, image);
          } else if (step === "discard") {
            discardComposerDraft(target);
            refusedBefore = false;
          } else if (step === "undo") {
            const before = store.getComposerDraft(target);
            const hasContent = before !== null && (before.prompt !== "" || images().length > 0);
            await pending?.undo();
            if (pending && hasContent) {
              seen.refused += 1;
              refusedBefore = true;
              expect(store.getComposerDraft(target)).toBe(before);
              expect(useThreadUndoNotice.getState().notice?.count).toBe(pending.count);
            } else if (pending) {
              if (refusedBefore) seen.restoredAfterRefusal += 1;
              expect(useThreadUndoNotice.getState().notice).toBeNull();
            }
          } else {
            store.setPrompt(target, step);
          }
          for (const image of images()) expect(revoked).not.toContain(image.previewUrl);
        }
        vi.runAllTimers();

        const kept = new Set(images().map((image) => image.previewUrl));
        expect(revoked.toSorted()).toEqual([...live].filter((url) => !kept.has(url)).toSorted());
        const released = vi
          .mocked(releaseDraftAttachments)
          .mock.calls.flatMap(([attachments]) => attachments.map(({ id }) => id));
        const keptIds = new Set(images().map((image) => image.id));
        expect(released.toSorted()).toEqual(uploads.filter((id) => !keptIds.has(id)).toSorted());
        for (const url of kept) revokeUrl(url);
      };

      await fc.assert(
        fc.asyncProperty(
          fc.array(
            fc.oneof(
              { weight: 8, arbitrary: fc.constantFrom("image", "discard", "undo", "text", "") },
              { weight: 1, arbitrary: fc.integer({ min: 1, max: 5_000 }) },
              { weight: 1, arbitrary: fc.constant(["discard", "text", "undo"]) },
            ),
            { maxLength: 20, size: "max" },
          ),
          (steps) => run(steps.flat()),
        ),
        {
          numRuns: 300,
          seed: 58564,
          examples: [[["image", "discard", "text", "undo", "undo", "", "undo"]]],
        },
      );
      expect(seen.refused).toBeGreaterThan(20);
      expect(seen.restoredAfterRefusal).toBeGreaterThan(3);
    },
  );
});

describe("discardComposerDraftContent", () => {
  it("drops an image-only draft and releases its upload while keeping the draft thread", async () => {
    using preview = imagePreview();
    const store = useComposerDraftStore.getState();
    store.setProjectDraftThreadId(projectRef, draftId);
    store.addImage(draftId, preview.image);
    const session = store.getDraftSession(draftId);

    discardComposerDraftContent(draftId);

    const after = useComposerDraftStore.getState();
    expect(after.getComposerDraft(draftId)?.images ?? []).toEqual([]);
    expect(after.getDraftSession(draftId)).toEqual(session);
    expect(releaseDraftAttachments).toHaveBeenCalledWith([preview.image]);
    expect(useThreadUndoNotice.getState().notice).toBeNull();
    await expect(fetch(preview.image.previewUrl)).rejects.toThrow();
  });
});
