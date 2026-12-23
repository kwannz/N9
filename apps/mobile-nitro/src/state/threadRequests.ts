import { approveAndStopAsking } from "@n9tools/client-runtime/state/thread-runtime-mode";
import {
  buildPendingUserInputAnswers,
  type PendingUserInputDraftAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
} from "@n9tools/client-runtime/state/pending-user-input";
import { runAtomCommand } from "@n9tools/client-runtime/state/runtime";
import {
  answerApprovalsForSend,
  onThreadRequestsResolved,
  pruneResolvedUserInputDrafts,
  seedUserInputDraftAnswers,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
  type ThreadUserInputQuestion,
  userInputDraftKey,
} from "@n9tools/client-runtime/state/thread-requests";
import type {
  EnvironmentId,
  ProviderApprovalDecision,
  RuntimeRequestId,
  ThreadId,
} from "@n9tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import { appAtomRegistry } from "./registry.ts";
import {
  composerRuntimeModePick,
  environmentThreadDetails,
  savePickedRuntimeMode,
  showThreadCommandFailure,
  threadEnvironment,
} from "./threads.ts";

type ThreadRef = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

/** Edited answers per request; suggested answers show until the user changes them. */
export const userInputDraftsAtom = Atom.make<
  Record<string, Record<string, PendingUserInputDraftAnswer>>
>({}).pipe(Atom.keepAlive);

/** The request a response is in flight for, so its buttons disable until the server answers. */
export const respondingRequestsAtom = Atom.make<Readonly<Record<string, true>>>({}).pipe(
  Atom.keepAlive,
);

// Another device, an interrupt or the turn ending can resolve a request; its drafts go with it.
onThreadRequestsResolved(({ environmentId, threadId, pendingRequestIds }) => {
  const drafts = appAtomRegistry.get(userInputDraftsAtom);
  const pruned = pruneResolvedUserInputDrafts(drafts, environmentId, threadId, pendingRequestIds);
  if (pruned !== drafts) appAtomRegistry.set(userInputDraftsAtom, pruned);
});

/** The question drafts the card shows: edits over the provider's suggested answers. */
export function userInputDrafts(
  drafts: Record<string, Record<string, PendingUserInputDraftAnswer>>,
  ref: ThreadRef,
  request: ThreadPendingUserInput,
): Record<string, PendingUserInputDraftAnswer> {
  return seedUserInputDraftAnswers(
    request.questions,
    drafts[userInputDraftKey(ref.environmentId, ref.threadId, request.requestId)] ?? {},
  );
}

function updateDraft(
  ref: ThreadRef,
  request: ThreadPendingUserInput,
  question: ThreadUserInputQuestion,
  change: (draft: PendingUserInputDraftAnswer | undefined) => PendingUserInputDraftAnswer,
) {
  const all = appAtomRegistry.get(userInputDraftsAtom);
  const key = userInputDraftKey(ref.environmentId, ref.threadId, request.requestId);
  const seeded = userInputDrafts(all, ref, request)[question.id];
  appAtomRegistry.set(userInputDraftsAtom, {
    ...all,
    [key]: { ...all[key], [question.id]: change(seeded) },
  });
}

export function selectUserInputOption(
  ref: ThreadRef,
  request: ThreadPendingUserInput,
  question: ThreadUserInputQuestion,
  value: string,
) {
  updateDraft(ref, request, question, (draft) =>
    togglePendingUserInputOptionSelection(question, draft, value),
  );
}

export function setUserInputCustomAnswer(
  ref: ThreadRef,
  request: ThreadPendingUserInput,
  question: ThreadUserInputQuestion,
  text: string,
) {
  updateDraft(ref, request, question, (draft) =>
    setPendingUserInputCustomAnswer(question, draft, text),
  );
}

async function whileResponding<A>(requestId: RuntimeRequestId, run: () => Promise<A>) {
  const current = appAtomRegistry.get(respondingRequestsAtom);
  if (current[requestId]) return undefined;
  appAtomRegistry.set(respondingRequestsAtom, { ...current, [requestId]: true });
  try {
    return await run();
  } finally {
    const { [requestId]: _done, ...rest } = appAtomRegistry.get(respondingRequestsAtom);
    appAtomRegistry.set(respondingRequestsAtom, rest);
  }
}

function canAnswerApproval(ref: ThreadRef, requestId: RuntimeRequestId) {
  return (
    appAtomRegistry
      .get(environmentThreadDetails.pendingRequestsAtom(ref))
      ?.approvals.find((entry) => entry.requestId === requestId)?.responseCapability === "live"
  );
}

export function respondToApproval(
  ref: ThreadRef,
  requestId: RuntimeRequestId,
  decision: ProviderApprovalDecision,
  feedback?: string,
) {
  if (!canAnswerApproval(ref, requestId)) return Promise.resolve(undefined);
  return whileResponding(requestId, () =>
    runAtomCommand(appAtomRegistry, threadEnvironment.respondToApproval, {
      environmentId: ref.environmentId,
      input: {
        threadId: ref.threadId,
        requestId,
        decision,
        ...(feedback === undefined ? {} : { feedback }),
      },
    }),
  );
}

/** Approves the request and raises its thread to full access. The server does both or neither. */
export async function stopAskingInThread(ref: ThreadRef, requestId: RuntimeRequestId) {
  if (!canAnswerApproval(ref, requestId)) return;
  await approveAndStopAsking({
    pick: composerRuntimeModePick(ref),
    approve: () =>
      whileResponding(requestId, () =>
        runAtomCommand(appAtomRegistry, threadEnvironment.respondToApproval, {
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId, requestId, decision: "accept", stopAsking: true },
        }),
      ),
    showFailure: (error) =>
      showThreadCommandFailure(msg("Failed to submit approval decision."), error),
  });
}

/** apps/mobile's send while approvals wait, saving a picked permission mode first. */
export function declineForSend(
  ref: ThreadRef,
  approvals: ReadonlyArray<ThreadPendingApproval>,
  text: string,
) {
  return answerApprovalsForSend({
    approvals,
    text,
    respond: (requestId, decision, feedback) =>
      respondToApproval(ref, requestId, decision, feedback),
    savePickedMode: () => savePickedRuntimeMode(ref),
  });
}

export function submitUserInput(ref: ThreadRef, request: ThreadPendingUserInput) {
  const answers = buildPendingUserInputAnswers(
    request.questions,
    userInputDrafts(appAtomRegistry.get(userInputDraftsAtom), ref, request),
  );
  if (answers === null || request.responseCapability === "not_resumable") {
    return Promise.resolve(undefined);
  }
  return whileResponding(request.requestId, () =>
    runAtomCommand(appAtomRegistry, threadEnvironment.respondToUserInput, {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, requestId: request.requestId, answers },
    }),
  );
}

export function dismissUserInput(ref: ThreadRef, request: ThreadPendingUserInput) {
  return whileResponding(request.requestId, () =>
    runAtomCommand(appAtomRegistry, threadEnvironment.dismissUserInput, {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, requestId: request.requestId },
    }),
  );
}
