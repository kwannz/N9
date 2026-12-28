// 职责：生成并识别“文件夹未信任，因此没有加载哪些配置”的提示语。
// 边界：服务端写英文原文，各客户端用同一处解析后换成界面语言。
// 不变量：生成与解析必须互逆，改措辞时旧提示要么仍能识别，要么原样显示。
const LEAD = "This folder is not trusted, so the agent ran without the settings it brings: ";
const TAIL =
  ". To load them, trust the folder in the project's settings in the web or desktop app.";
/** Claude Code runs a user's own hooks where project settings come from, which is then empty. */
const HOOKS = " Until then, your own Claude hooks run in an empty folder, not in the project.";

/** Longer lists are cut; the project's settings show every file. */
const MAX_LISTED = 6;

export const untrustedFolderNotice = (input: {
  readonly files: ReadonlyArray<string>;
  readonly movesHooks: boolean;
}): string =>
  `${LEAD}${input.files.slice(0, MAX_LISTED).join(", ")}${input.files.length > MAX_LISTED ? ", …" : ""}${TAIL}${input.movesHooks ? HOOKS : ""}`;

/** What a notice says, or undefined when `text` is not one. */
export const parseUntrustedFolderNotice = (
  text: string,
): { readonly files: string; readonly movesHooks: boolean } | undefined => {
  const movesHooks = text.endsWith(HOOKS);
  const notice = movesHooks ? text.slice(0, -HOOKS.length) : text;
  return notice.startsWith(LEAD) &&
    notice.endsWith(TAIL) &&
    notice.length > LEAD.length + TAIL.length
    ? { files: notice.slice(LEAD.length, -TAIL.length), movesHooks }
    : undefined;
};
