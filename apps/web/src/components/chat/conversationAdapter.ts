import type { EnvironmentId, ThreadId } from "@n9tools/contracts";
import type { ReactNode } from "react";

export interface ChatSendPayload {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly text: string;
}

export interface ChatConversationCapabilities {
  readonly branchToolbar?: boolean | undefined;
  readonly revert?: boolean | undefined;
  readonly modelPicker?: boolean | undefined;
}

export interface ChatConversationAdapter {
  /** Overrides default turn dispatch; returning an error string displays it and keeps the draft. */
  readonly onSendMessage?:
    | ((payload: ChatSendPayload) => Promise<string | null | void>)
    | undefined;
  /** Optional banner rendered above the timeline inside the conversation column. */
  readonly renderContextBanner?: (() => ReactNode) | undefined;
  /** Explicitly disables code-worktree controls when set to false. */
  readonly capabilities?: ChatConversationCapabilities | undefined;
}
