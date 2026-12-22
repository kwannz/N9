import {
  EMPTY_REVIEW_DRAFT,
  isReviewDraftOfEnvironment,
  pullRequestReviewKey,
  restoreReviewDrafts,
  type ReviewDraft,
} from "@n9tools/client-runtime/pull-request-review-drafts";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect } from "react";

import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";
import { m as mNow } from "../i18n/messages.ts";
import { readDurableFile, writeDurableFile } from "../platform/durableFiles.ts";
import { appAtomRegistry } from "./registry.ts";

/** apps/mobile's usePullRequestReviewDraft store, kept as a file the system does not clear. */
const DRAFTS_FILE = "pull-request-drafts.json";
const UNREADABLE_DRAFTS_FILE = "pull-request-drafts.unreadable.json";
const SAVE_DELAY_MS = 200;

const state = Atom.make<{
  readonly drafts: Readonly<Record<string, ReviewDraft>>;
  readonly ready: boolean;
  readonly error: string | null;
}>({ drafts: {}, ready: false, error: null }).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:pull-request-review-drafts"),
);

let loading: Promise<void> | undefined;
let writes: Promise<boolean> = Promise.resolve(true);
let timer: ReturnType<typeof setTimeout> | undefined;
let saved: Readonly<Record<string, ReviewDraft>> | undefined;

function load() {
  loading ??= restoreReviewDrafts({
    readDrafts: () => readDurableFile(DRAFTS_FILE),
    readUnreadable: () => readDurableFile(UNREADABLE_DRAFTS_FILE),
    writeUnreadable: (contents) => writeDurableFile(UNREADABLE_DRAFTS_FILE, contents),
  })
    .then(({ drafts, unreadable }) => {
      saved = drafts;
      const error = unreadable
        ? mNow(msg("Saved review drafts could not be read. A copy was kept on this device."))
        : null;
      appAtomRegistry.set(state, { drafts, ready: true, error });
    })
    .catch(() => {
      loading = undefined;
      appAtomRegistry.set(state, {
        ...appAtomRegistry.get(state),
        error: mNow(msg("Could not restore review drafts. Reopen this screen to retry.")),
      });
    });
  return loading;
}

/** Writes the drafts now, after any earlier write; false when the file could not be written. */
function flush(): Promise<boolean> {
  clearTimeout(timer);
  timer = undefined;
  writes = writes.then(async () => {
    const current = appAtomRegistry.get(state);
    if (!current.ready) return false;
    if (current.drafts === saved) return true;
    const drafts = Object.fromEntries(
      Object.entries(current.drafts).filter(
        ([, draft]) => draft.summary || draft.comment || draft.comments.length,
      ),
    );
    try {
      await writeDurableFile(DRAFTS_FILE, JSON.stringify({ version: 1, drafts }));
      saved = current.drafts;
      if (appAtomRegistry.get(state).error !== null)
        appAtomRegistry.set(state, { ...appAtomRegistry.get(state), error: null });
      return true;
    } catch {
      appAtomRegistry.set(state, {
        ...appAtomRegistry.get(state),
        error: mNow(msg("Drafts are kept in this session, but could not be saved on this device.")),
      });
      return false;
    }
  });
  return writes;
}

// A removed environment's unsent reviews go with it.
clearWhenEnvironmentRemoved(async (environmentId) => {
  await load();
  const current = appAtomRegistry.get(state);
  const kept = Object.entries(current.drafts).filter(
    ([key]) => !isReviewDraftOfEnvironment(key, environmentId),
  );
  // A file that could not be read has no drafts here and is not overwritten unread.
  if (!current.ready || kept.length === Object.keys(current.drafts).length) return;
  appAtomRegistry.set(state, { ...current, drafts: Object.fromEntries(kept) });
  await flush();
});

/** The pull request's unsent summary, comment and line comments, saved across launches. */
export function usePullRequestReviewDraft(params: Parameters<typeof pullRequestReviewKey>[0]) {
  // Retry the file read on reopen, never on the render that reports a failed read.
  useEffect(() => {
    void load();
  }, []);
  const snapshot = useAtomValue(state);
  const key = pullRequestReviewKey(params);
  const update = (transform: (current: ReviewDraft) => ReviewDraft) => {
    const current = appAtomRegistry.get(state);
    if (!current.ready) return;
    appAtomRegistry.set(state, {
      ...current,
      drafts: { ...current.drafts, [key]: transform(current.drafts[key] ?? EMPTY_REVIEW_DRAFT) },
    });
    clearTimeout(timer);
    timer = setTimeout(() => void flush(), SAVE_DELAY_MS);
  };
  return {
    draft: snapshot.drafts[key] ?? EMPTY_REVIEW_DRAFT,
    ready: snapshot.ready,
    error: snapshot.error,
    update,
    flush,
  };
}
