// 职责：computer_setup 在 guide=true 时返回的使用指南：核验结论怎么读、后台输入的限制、按键写法、浏览器与聊天应用的规则。
// 边界：只有文本；平台一节只给当前机器的系统，工具描述与 recovery.ts 已说明的内容尽量不重复。
// 不变量：只出现 N9 的工具名与字段名；restoreWindow 与 allowSystemShortcut 一律写明要先得到用户同意。
// Adapted from stablyai/orca (MIT, Copyright (c) 2026 Lovecast Inc.); see THIRD_PARTY_NOTICES.md.
import type { ComputerProvider } from "../../../computerUse/protocol.ts";

/** What the guide says only to a thread that is sent screenshots, and what another gets instead. */
const WITH_IMAGES = {
  noop: " If the effect would show in this window, click once by x and y from a fresh screenshot. If it would show elsewhere, such as the clipboard, look there first.",
  screenshots:
    "Use the tree for indexes and the screenshot to confirm what you see. x and y are pixels of the newest screenshot. With coordinateSpace=window they are points from the window's top left corner, within the size the result gives. For small text raise screenshotMaxEdge or use screenshotFormat=png. A missing image usually means the window is hidden, minimized or offscreen, or a permission is missing.",
  unfocused: ", or click by x and y",
  staleRows: "Where the tree and the screenshot disagree, trust the screenshot.",
};
const WITHOUT_IMAGES: typeof WITH_IMAGES = {
  noop: " If the effect would show elsewhere, such as the clipboard, look there first. If it would show in this window, try a secondary action or a key instead.",
  screenshots:
    "This thread gets no screenshots. Work with element indexes. x and y need coordinateSpace=window: points from the window's top left corner, within the size the result gives. Use them only where you know the position.",
  unfocused: "",
  staleRows: "Read the window again before you act on a row.",
};

const common = (sight: typeof WITH_IMAGES) => `# Using desktop apps

Prefer a shell command, file, API or command line tool whenever one can do the task. Use these tools only for a window that needs its GUI. Read only what the user asked for. Do not send, submit, buy, delete, change account settings or reveal secrets unless the user asked for that action.

## Loop
computer_apps, computer_state, then computer_act with an element index from the newest result. An index is the number at the start of an element's line. Indexes can skip numbers, so never infer one from a count. They go stale after navigation, scrolling, a delay or a re-render.

An action can return only what changed: "~" marks a changed line, "-" removed indexes. Elements that are not listed keep their index and text. Pass fullTree=true for the whole window.

In a large window use text or maxElements. A "... N more not shown (snapshot limit)" line stands for children the read left out: call computer_state with rootElementIndex set to their parent, the nearest line above with less indentation. You can act on what it shows. Action results show the whole window again, so read the branch again before you act on another hidden element.

## Waiting
Never sleep between actions. Use computer_wait. until=enabled needs every element that contains the text to be enabled, so use text that only the intended control shows. until=window_title covers all of the app's windows and takes no window selector. If a long wait is cut off, wait for a shorter time and call it again.

## Apps and windows
Prefer the bundle id. Use pid:N only when a name matches several apps. A website is not an app: name the browser that shows it. With several windows, list them and pass the same windowId (or windowIndex, for a window without an id) to every call.

Start a closed app with action=launch, not \`open -a\` or \`Start-Process\`, which take the user's screen. If the result says it came to the foreground, tell the user.

## What a result says
- verified: the new value was read back.
- accessibility_action_unasserted: the app accepted the action, but nothing checked its effect.
- suspected_noop: the window looks the same about a second later. Web and Electron controls often ignore the action. Do not repeat the element click.${sight.noop}
- synthetic_input, clipboard_paste: input was sent and nobody knows whether the app used it.
- text_mismatch: the field does not hold what was typed. It may be partly entered, reformatted, autocompleted, or in an app such as a terminal that keeps its input field empty. Never type it again before you check, or it lands twice.
- focus_not_text_field: the text went to a list, tab or button, which may have acted on it. See what changed, click the intended field, then type again.
- scroll_direction_mismatch: the content moved the other way. Compare the scroll positions before you scroll again.
Never report an unverified action as done. If it could have sent, bought or deleted something, say that the effect is not proven.

## Entering text
set_value replaces a field's value. type with elementIndex inserts at that field's caret without focusing it. type and paste without an index go to whatever has the focus, so confirm the focused element first.

## Keys
press_key takes one key: Return, Enter, Tab, Escape, Space, Backspace, Delete, Insert, Home, End, PageUp, PageDown, Left, Right, Up or Down. hotkey takes one chord, such as CmdOrCtrl+A, which works on every system. Write any other key as the character it types without Shift, and add Shift for a shifted one: CmdOrCtrl+, not CmdOrCtrl+Comma, and CmdOrCtrl+Shift+/ not CmdOrCtrl+?. For a modified click use modifiers, never separate key presses.

Shortcuts that quit, lock, log out or force-quit are refused. Use the window's own button or menu item. allowSystemShortcut is only for a shortcut the user asked for by name.

## Scrolling
Check the scroll position after each scroll instead of sending several. On suspected_noop away from the end, scroll the "scroll area" element itself.

## Background and foreground
Actions run in the background where the system can, so the user keeps their screen, keyboard and pointer. Never add restoreWindow on your own, not even when an error mentions it or just to see a window. Say which action needs the foreground and why, and use it only after the user agrees. If an error says it was already requested, do not retry it.

## Screenshots
${sight.screenshots}

## App notes
- Browsers: set the address field with set_value, then press Return. Do not assume that typed text reached the address bar. Long tab strips show only the active tab.
- Web forms such as Gmail: check the focused element after every field. If a click or set_value does not move the focus, press Tab from a focused field${sight.unfocused}. Prefer paste into the confirmed field for long text.
- Slack, KakaoTalk and other virtual lists: the tree can hold old rows after scrolling. ${sight.staleRows}`;

const PLATFORM: Readonly<Record<ComputerProvider["platform"], string>> = {
  darwin: `## On macOS
- Minimized, hidden and other-Space windows can be read. Element actions work there: click with elementIndex, set_value, type with elementIndex and secondary_action. Clicks by coordinates, scrolls, drags, keys and pastes are refused. Minimized and hidden windows have no screenshot. Windows in another Stage Manager stage work the same way and have no screenshot, but still take keys and pastes while their thumbnail shows in the strip. A window on another Space that was never read gives window_not_found: ask the user to show it once.
- Actions that would open a menu or dialog over the user are refused in the background: right-clicks, Control-clicks, popup menus, native combo boxes, web selects, and buttons whose title ends in an ellipsis. Set a popup, combo box or select with set_value.
- Drags in Chromium and Electron apps, and apps that read the hardware pointer (games, OpenGL or Metal views, Java, Tk), ignore background pointer input.
- Delete is the Backspace key. ForwardDelete deletes the character after the caret.
- Menu bar apps without a Dock icon are listed only while they show a window.`,
  win32: `## On Windows
- These work in the background where the control supports them: element clicks, set_value, type with elementIndex, scrolls, and secondary actions such as Invoke, Toggle, Select, Expand, Collapse and ScrollToVisible.
- These need the window in front and are refused otherwise: clicks by coordinates, right, middle, modified and multiple clicks, drags, and all keys, pastes and typing without elementIndex. Enter text with set_value or type with elementIndex.
- Some apps, such as WPF apps, bring themselves forward anyway. The result says "in the foreground" then.
- A dialog that the window owns, such as a file picker, counts as the window. The window list shows only the main window, so wait for a dialog with until=text.
- Input to an app that runs as administrator is refused (target_elevated). The user has to handle it.`,
  linux: `## On Linux
- These work in the background: element clicks that have an accessibility action, set_value, type with elementIndex, secondary_action, and scrolls of a view with a scroll bar or a web document. Return works in a focused GTK text field.
- These need the pointer or the focused window and are refused otherwise: right, middle, modified and multiple clicks, drags, other keys, and clicks that would open a menu or a dialog.
- On Wayland, pointer and key input never reaches native windows, not even with restoreWindow.
- Launching apps is not supported: ask the user to start one.
- On X11, Hyprland and Sway a screenshot copies the screen under the window, so a covering window shows in it. Trust the tree over pixels that may be covered.`,
};

export const computerGuide = (
  platform: ComputerProvider["platform"] | undefined,
  readsImages: boolean,
) => {
  const guide = common(readsImages ? WITH_IMAGES : WITHOUT_IMAGES);
  return platform === undefined ? guide : `${guide}\n\n${PLATFORM[platform]}`;
};
