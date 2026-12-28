import { useAtomValue } from "@effect/atom-react";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  type ComposerContextRecord,
  OrchestrationMessageContext,
} from "@n9tools/contracts";
import { collectComposerContextReferences } from "@n9tools/shared/composerContextReferences";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";

import { readDurableFile, writeDurableFile } from "../platform/durableFiles.ts";
import { appAtomRegistry } from "./registry.ts";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";

/**
 * apps/mobile's composer drafts: each composer's unsent text and the context records its mention
 * chips name, kept as a file outside the environment caches so a draft survives leaving the thread,
 * relaunching and the system clearing caches. Attachments stay in `composerAttachments.ts`.
 */
const DRAFTS_FILE = "composer-drafts.json";
const UNREADABLE_DRAFTS_FILE = "composer-drafts.unreadable.json";
const SAVE_DELAY_MS = 300;

export interface ComposerDraft {
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
}

const EMPTY_DRAFT: ComposerDraft = { text: "", records: [] };

const DraftsDocument = Schema.Struct({
  version: Schema.Literal(1),
  drafts: Schema.Record(
    Schema.String,
    Schema.Struct({ text: Schema.String, context: Schema.optional(OrchestrationMessageContext) }),
  ),
});
const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(DraftsDocument));
const encodeDocument = Schema.encodeUnknownSync(Schema.fromJsonString(DraftsDocument));

const state = Atom.make<{
  readonly drafts: Readonly<Record<string, ComposerDraft>>;
  readonly ready: boolean;
}>({ drafts: {}, ready: false }).pipe(Atom.keepAlive, Atom.withLabel("nitro:composer-drafts"));

let loading: Promise<void> | undefined;
let writes: Promise<void> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;

async function readSavedDrafts(): Promise<Record<string, ComposerDraft>> {
  const raw = await readDurableFile(DRAFTS_FILE);
  if (raw === undefined) return {};
  const document = decodeDocument(raw);
  if (document._tag === "None") {
    // The next save replaces the file, so what this build cannot decode is copied aside first.
    const kept = (await readDurableFile(UNREADABLE_DRAFTS_FILE)) ?? "";
    if (!kept.includes(raw)) await writeDurableFile(UNREADABLE_DRAFTS_FILE, `${kept}${raw}\n`);
    return {};
  }
  return Object.fromEntries(
    Object.entries(document.value.drafts).map(([key, draft]) => [
      key,
      { text: draft.text, records: draft.context?.records ?? [] },
    ]),
  );
}

/** What left the composers in sends the server has not confirmed, oldest first. */
const sending = new Set<{ readonly key: string; readonly draft: ComposerDraft }>();

const joinTexts = (ahead: string, behind: string) =>
  ahead === "" || ahead === behind ? behind : behind === "" ? ahead : `${ahead}\n\n${behind}`;

/** `preferred` wins a shared id and the limit, past which the drafts file could not be saved. */
const joinRecords = (
  preferred: ReadonlyArray<ComposerContextRecord>,
  others: ReadonlyArray<ComposerContextRecord>,
) =>
  [
    ...preferred,
    ...others.filter((record) => !preferred.some((kept) => kept.contextId === record.contextId)),
  ].slice(0, COMPOSER_CONTEXT_MAX_RECORDS);

const joinDrafts = (ahead: ComposerDraft, behind: ComposerDraft): ComposerDraft => ({
  text: joinTexts(ahead.text, behind.text),
  records: joinRecords(ahead.records, behind.records),
});

/** Rejects when the file could not be read; the next call reads it again. */
function load(): Promise<void> {
  loading ??= readSavedDrafts().then(
    (saved) => {
      // An edit made before the file was read never saw the saved draft, so both are kept.
      const drafts = { ...saved };
      for (const [key, current] of Object.entries(appAtomRegistry.get(state).drafts)) {
        const before = saved[key] ?? EMPTY_DRAFT;
        drafts[key] = {
          text: joinTexts(before.text, current.text),
          records: joinRecords(current.records, before.records),
        };
      }
      appAtomRegistry.set(state, { drafts, ready: true });
    },
    (error: unknown) => {
      loading = undefined;
      throw error;
    },
  );
  return loading;
}

function save(): Promise<void> {
  clearTimeout(timer);
  // Only after a successful read, so a save never drops drafts the file holds.
  const saved = writes.then(load).then(() => {
    const drafts = Object.fromEntries(
      Object.entries(appAtomRegistry.get(state).drafts).flatMap(([key, current]) => {
        const draft = [...sending]
          .filter((sent) => sent.key === key)
          .reduceRight((behind, sent) => joinDrafts(sent.draft, behind), current);
        return draft.text.trim() === "" && draft.records.length === 0
          ? []
          : [
              [
                key,
                {
                  text: draft.text,
                  ...(draft.records.length > 0
                    ? { context: { version: 1 as const, records: draft.records } }
                    : {}),
                },
              ] as const,
            ];
      }),
    );
    return writeDurableFile(DRAFTS_FILE, encodeDocument({ version: 1, drafts }));
  });
  writes = saved.catch(() => undefined);
  return saved;
}

function scheduleSave() {
  clearTimeout(timer);
  // A failed read or write leaves the draft in memory; the next edit writes again.
  timer = setTimeout(() => void save().catch(() => undefined), SAVE_DELAY_MS);
}

function update(key: string, transform: (draft: ComposerDraft) => ComposerDraft) {
  void load().catch(() => undefined);
  const current = appAtomRegistry.get(state);
  appAtomRegistry.set(state, {
    ...current,
    drafts: { ...current.drafts, [key]: transform(current.drafts[key] ?? EMPTY_DRAFT) },
  });
  scheduleSave();
}

export function readComposerDraft(key: string): ComposerDraft {
  return appAtomRegistry.get(state).drafts[key] ?? EMPTY_DRAFT;
}

/** Resolves once the saved drafts file has been read into memory; rejects when it could not be. */
export function waitForComposerDraftsLoaded(): Promise<void> {
  return load();
}

/** Whether the saved drafts have been read, so a composer that mounted earlier can take its own. */
export function useComposerDraftsReady(): boolean {
  void load().catch(() => undefined);
  return useAtomValue(state, (value) => value.ready);
}

export function setComposerDraftText(key: string, text: string): void {
  if (readComposerDraft(key).text === text) return;
  update(key, (draft) => ({ ...draft, text }));
}

/**
 * Adds the record a mention chip names; false when the draft already holds as many records as a
 * message can carry. A record already attached is replaced, so a renamed thread sends its new title.
 */
export function addComposerDraftRecord(key: string, record: ComposerContextRecord): boolean {
  const { records } = readComposerDraft(key);
  const attached = records.some((existing) => existing.contextId === record.contextId);
  if (!attached && records.length >= COMPOSER_CONTEXT_MAX_RECORDS) return false;
  update(key, (draft) => ({
    ...draft,
    records: attached
      ? draft.records.map((existing) =>
          existing.contextId === record.contextId ? record : existing,
        )
      : [...draft.records, record],
  }));
  return true;
}

/** The records whose chips `text` still names, as the context its send carries. */
export function composerDraftContext(
  key: string,
  text: string,
): ReadonlyArray<ComposerContextRecord> {
  const named = new Set(collectComposerContextReferences(text).map((ref) => ref.contextId));
  return readComposerDraft(key).records.filter((record) => named.has(record.contextId));
}

export function clearComposerDraft(key: string): void {
  const draft = readComposerDraft(key);
  if (draft.text === "" && draft.records.length === 0) return;
  update(key, () => EMPTY_DRAFT);
}

// A removed environment's drafts go with it, its threads' and their queued edits'.
clearWhenEnvironmentRemoved(async (environmentId) => {
  await load();
  const removed = Object.keys(appAtomRegistry.get(state).drafts).filter((key) =>
    key.startsWith(`${environmentId}:`),
  );
  if (removed.length === 0) return;
  for (const sent of sending) if (removed.includes(sent.key)) sending.delete(sent);
  for (const key of removed) clearComposerDraft(key);
  // Not left to the timer: a restart does not repeat this cleanup.
  await save();
});

/** Puts a failed send's text and records back ahead of any text and records added since. */
export function restoreComposerDraft(
  key: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
): void {
  update(key, (draft) => joinDrafts({ text, records }, draft));
}

/**
 * Keeps a send's text in the saved draft until it settles, so an app killed while the server has
 * not answered reopens with it. Call before clearing the draft; the result ends the hold.
 */
export function holdSentDraft(
  key: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
): () => void {
  const sent = { key, draft: { text, records } };
  sending.add(sent);
  return () => {
    if (sending.delete(sent)) void save().catch(() => undefined);
  };
}

const freshSessionFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

/** Set while `/clear` is armed: the thread's next message starts a fresh provider session. */
export function freshSessionAtom(key: string) {
  return freshSessionFamily(key);
}

export function setFreshSessionPending(key: string, pending: boolean): void {
  appAtomRegistry.set(freshSessionFamily(key), pending);
}

const keepFullHistoryFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

/** apps/mobile's compact-before-send opt-out: the thread's next send keeps its full history. */
export function keepFullHistoryAtom(key: string) {
  return keepFullHistoryFamily(key);
}

export function setKeepFullHistory(key: string, keep: boolean): void {
  appAtomRegistry.set(keepFullHistoryFamily(key), keep);
}
