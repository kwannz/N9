// 职责：把 docs/releases/<版本>.md 的要点写进 latest*.yml 的 releaseNotes，桌面端新版本卡片据此显示更新内容。
// 边界：发布流程在未装依赖的 runner 上用 Node 直接运行，只用 Node 内置模块；不改清单已有字段。
// 不变量：输出必须能被 apps/desktop 的 normalizeDesktopUpdateReleaseNotes 按原顺序还原；没有发布说明时不写。
/* oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- the publish job runs this before any dependency is installed */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

/** What changed; caveats, upgrade steps and test coverage stay on the release page. */
const CARD_SECTION = /^(?:新增|新功能|改进|修复|变更|速度)/u;
/** The app reads bullets in order, and keeps bold leads, only from notes that end in this block. */
const SUMMARY_END = "<details><summary>Full changelog</summary></details>";

/** Top-level bullets of the sections a user wants before updating; null when there are none. */
export function feedReleaseNotes(markdown: string): string | null {
  const bullets: string[] = [];
  let included = false;
  for (const line of markdown.split(/\r?\n/u)) {
    const heading = /^##\s+(.+?)\s*$/u.exec(line);
    if (heading) {
      included = CARD_SECTION.test(heading[1]!);
      continue;
    }
    const bullet = /^[-*]\s+(.+?)\s*$/u.exec(line)?.[1];
    if (!included || bullet === undefined) continue;
    const plain = bullet.replaceAll("`", "");
    // The card shows bold only as a lead followed by a space; elsewhere it would print asterisks.
    const lead = /^\*\*([^*]+)\*\*[：:]\s*(.+)$/u.exec(plain);
    bullets.push(
      lead
        ? `- **${lead[1]}** ${lead[2]!.replaceAll("**", "")}`
        : `- ${plain.replaceAll("**", "")}`,
    );
  }
  return bullets.length === 0 ? null : `${bullets.join("\n")}\n\n${SUMMARY_END}`;
}

/** A JSON string is a valid YAML scalar, so the manifest needs no YAML library here. */
export function withReleaseNotes(manifest: string, notes: string): string {
  if (/^releaseNotes:/mu.test(manifest)) return manifest;
  return `${manifest.trimEnd()}\nreleaseNotes: ${JSON.stringify(notes)}\n`;
}

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === NodeURL.pathToFileURL(entry).href) {
  const [notesFile, feedDirectory] = process.argv.slice(2);
  if (notesFile === undefined || feedDirectory === undefined) {
    throw new Error("Usage: node scripts/feed-release-notes.ts <notes.md> <feed directory>");
  }
  const notes = NodeFS.existsSync(notesFile)
    ? feedReleaseNotes(NodeFS.readFileSync(notesFile, "utf8"))
    : null;
  if (notes === null) {
    console.log(`No release notes for the update card in ${notesFile}.`);
  } else {
    for (const name of ["latest.yml", "latest-mac.yml", "latest-linux.yml"]) {
      const file = NodePath.join(feedDirectory, name);
      NodeFS.writeFileSync(file, withReleaseNotes(NodeFS.readFileSync(file, "utf8"), notes));
    }
    console.log(notes);
  }
}
