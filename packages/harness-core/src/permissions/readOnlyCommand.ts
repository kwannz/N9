/**
 * A shell command that can only read, so an unattended bot in auto-accept-edits can look around
 * without an approval nobody answers. Deliberately narrow: anything not provably read-only asks.
 * No git: a workspace's own config (fsmonitor, pagers, diff drivers) can run programs.
 */
const READ_ONLY_PROGRAMS: ReadonlySet<string> = new Set([
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "rg",
  "find",
  "pwd",
  "stat",
]);

/** Arguments that make an otherwise read-only program write, delete or run something. */
const UNSAFE_ARGUMENT =
  /^(?:-exec|-execdir|-ok|-okdir|-delete|-fprint\w*|-fls|--pre(?:=|$)|--pre-glob|--search-zip|-z)$/u;

/** Discarding stderr or merging it into stdout writes nothing anyone keeps. */
const HARMLESS_REDIRECTS = /\s(?:[12]?>\s*\/dev\/null|2>&1)(?=\s|$)/gu;

/** Chaining, substitution, expansion, quoting tricks and any other redirect all ask. */
const SHELL_METACHARACTERS = /[;&<>`$()\\{}!\n\r]/u;

export function isReadOnlyShellCommand(command: string): boolean {
  const text = ` ${command.trim()} `.replace(HARMLESS_REDIRECTS, " ");
  if (text.trim().length === 0 || SHELL_METACHARACTERS.test(text)) return false;
  return text.split("|").every((segment) => {
    const words = segment.trim().split(/\s+/u);
    const program = words[0];
    if (program === undefined || !READ_ONLY_PROGRAMS.has(program)) return false;
    return words.slice(1).every((word) => !UNSAFE_ARGUMENT.test(word.replace(/^["']|["']$/gu, "")));
  });
}
