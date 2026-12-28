#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI check; synchronous Node APIs keep it small.
// Fails when a committed GT catalog drifts from the source: `gt generate --check` would write a
// different en.json, a locale catalog's keys differ from en.json, or a translation is a message GT
// rejects at runtime. Needs no GT credentials or network.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const APPS = ["apps/web", "apps/mobile", "apps/desktop"];
const root = NodePath.resolve(import.meta.dirname, "..");
let failed = false;

/**
 * GT drops a whole message holding an empty or split text run and shows English instead, which
 * `gt generate --check` does not report. A message's holes are arrays; a `<T>` tree's are objects,
 * and there split text is fine.
 */
function hasBrokenText(message: unknown): boolean {
  if (!Array.isArray(message) || !message.some(Array.isArray)) return false;
  return message.some((part, index) =>
    typeof part === "string"
      ? part === "" || typeof message[index - 1] === "string"
      : // A hole is `[name, format?, options?]`; plural and select options are messages.
        Object.values(part[2] ?? {}).some(hasBrokenText),
  );
}

for (const app of APPS) {
  // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
  const gt = NodeChildProcess.spawnSync(
    process.execPath,
    ["node_modules/gt/bin/main.js", "generate", "--check"],
    { cwd: NodePath.join(root, app), encoding: "utf8" },
  );
  if (gt.status !== 0) {
    failed = true;
    console.error(`${app}: catalogs are out of date\n${gt.stdout}${gt.stderr}`);
  }
  const catalogs = NodePath.join(root, app, "src/i18n/translations");
  for (const file of NodeFS.readdirSync(catalogs)) {
    const catalog: Record<string, unknown> = JSON.parse(
      NodeFS.readFileSync(NodePath.join(catalogs, file), "utf8"),
    );
    for (const [key, message] of Object.entries(catalog)) {
      if (!hasBrokenText(message)) continue;
      failed = true;
      console.error(
        `${app}/${file}: ${key} would show in English: drop its empty text and join adjacent text\n  ${JSON.stringify(message)}`,
      );
    }
  }
}

if (failed) {
  console.error(
    "\nRun `vp run i18n:generate` in the app, then translate any new keys in every locale catalog.",
  );
  process.exitCode = 1;
} else {
  console.log(`i18n catalogs match the source in ${APPS.join(", ")}.`);
}
