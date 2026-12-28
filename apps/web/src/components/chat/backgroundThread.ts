import { createContext, type ReactNode } from "react";

/**
 * True for a thread kept mounted under Settings or Usage, or shown as a side chat in its
 * parent's panel; its global shortcuts and listeners stand down. A thread pop-out is in the
 * front of its own window, so it is not one: its listeners go on that window.
 */
export const BackgroundThreadContext = createContext(false);

/** True only for a thread kept mounted out of sight under Settings or Usage. */
export const HiddenThreadContext = createContext(false);

/**
 * Counts the times the conversation came back from another workspace mode. Tiptap destroys its
 * editor while the view is hidden and a revived one starts empty, which would save an empty draft,
 * so composers key on this and mount afresh from the draft store.
 */
export const ConversationReturnContext = createContext(0);

/**
 * Drawn by the main chat in place of its conversation, which it keeps hidden meanwhile. The header,
 * terminal and right panel stay, because the canvas opens diffs there. Embedded chats ignore it:
 * the canvas holds one of this same thread.
 */
export const ConversationStageContext = createContext<ReactNode>(null);
