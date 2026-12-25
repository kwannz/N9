import { scopeProjectRef } from "@n9tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@n9tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@n9tools/client-runtime/state/shell";

import { carryFanoutSelections } from "../components/chat/useDraftEnvironmentRouting";
import {
  composerDraftHasUserContent,
  composerTargetKey,
  type DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { getClientSettings } from "../hooks/useSettings";
import { hasActiveVoiceInput } from "../speech/voiceInputSession";
import { trackPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { retargetDraftWorkspace } from "./retargetDraftWorkspace";
import { seedDraftModelSelection } from "./seedDraftModelSelection";

/**
 * Moves an unsent draft with content or active dictation to `project`. For an empty draft with
 * no active dictation, the caller should open the project's own draft to avoid replacing it
 * and stranding browser tabs on it.
 */
export function moveDraftToProject(
  draftId: DraftId,
  project: EnvironmentProject,
  /** `environmentPicked`: the user chose this machine, so load balancing leaves the draft on it. */
  options?: { readonly environmentPicked?: boolean },
): boolean {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  if (
    session === null ||
    session.promotedTo != null ||
    (!composerDraftHasUserContent(store.getComposerDraft(draftId)) &&
      !hasActiveVoiceInput(composerTargetKey(draftId)))
  ) {
    return false;
  }
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  carryFanoutSelections(session, project.environmentId);
  store.setLogicalProjectDraftThreadId(
    deriveLogicalProjectKeyFromSettings(
      project,
      selectProjectGroupingSettings(getClientSettings()),
    ),
    projectRef,
    draftId,
    options?.environmentPicked
      ? { environmentSelection: "manual", loadBalancedEnvironmentId: null }
      : undefined,
  );
  if (session.environmentId !== project.environmentId || session.projectId !== project.id) {
    const current = { envMode: session.envMode, startFromOrigin: session.startFromOrigin };
    // A send waits on this; a read stuck on a reconnecting machine falls back to no project file.
    trackPendingWorkspaceDefault(
      draftId,
      projectRef,
      current,
      retargetDraftWorkspace(session, projectRef, AbortSignal.timeout(5_000)).then((workspace) => ({
        ...current,
        ...workspace,
      })),
    );
  }
  seedDraftModelSelection(draftId, projectRef);
  return true;
}
