// oxlint-disable effecttsgo/node-builtin-import -- Test constructs real temp directories, symlinks, and oversized fixtures on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { ProviderInstanceId, type BotTemplateSpec } from "@n9tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  BOT_BUNDLE_MAX_FILES,
  BOT_BUNDLE_MAX_FILE_BYTES,
  BOT_BUNDLE_MAX_TOTAL_BYTES,
  exportBotBundleDirectory,
  importBotBundleDirectory,
  isPathInsideRoot,
} from "./botBundleAdapter.ts";

const withTempDir = <A, E>(run: (dir: string) => Effect.Effect<A, E>) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "n9-bot-bundle-"));
  return run(dir).pipe(
    Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
  );
};

describe("botBundleAdapter", () => {
  it.effect("rejects intermediate directory symlink escapes with unsafe_path", () =>
    withTempDir((tmpRoot) =>
      Effect.gen(function* () {
        const outside = NodePath.join(tmpRoot, "outside");
        const bundle = NodePath.join(tmpRoot, "bundle");
        NodeFS.mkdirSync(NodePath.join(outside, "escape-skill"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(outside, "escape-skill", "SKILL.md"), "escaped content");
        NodeFS.mkdirSync(NodePath.join(bundle, "skills"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(bundle, "SOUL.md"), "Valid persona");
        NodeFS.symlinkSync(outside, NodePath.join(bundle, "skills", "linked-dir"), "dir");

        const error = yield* importBotBundleDirectory(bundle).pipe(Effect.flip);
        expect(error.code).toBe("unsafe_path");
      }),
    ),
  );

  it.effect("rejects dotfile symlink escapes with unsafe_path before dotfile skipping", () =>
    withTempDir((tmpRoot) =>
      Effect.gen(function* () {
        const outsideFile = NodePath.join(tmpRoot, "secret.txt");
        const bundle = NodePath.join(tmpRoot, "bundle");
        NodeFS.writeFileSync(outsideFile, "top secret");
        NodeFS.mkdirSync(bundle, { recursive: true });
        NodeFS.symlinkSync(outsideFile, NodePath.join(bundle, ".hidden-link"));

        const error = yield* importBotBundleDirectory(bundle).pipe(Effect.flip);
        expect(error.code).toBe("unsafe_path");
      }),
    ),
  );

  it.effect("rejects bundles exceeding file count, per-file byte, and total byte caps", () =>
    withTempDir((tmpRoot) =>
      Effect.gen(function* () {
        const tooManyDir = NodePath.join(tmpRoot, "too-many");
        NodeFS.mkdirSync(NodePath.join(tooManyDir, "skills"), { recursive: true });
        for (let index = 0; index <= BOT_BUNDLE_MAX_FILES; index += 1) {
          const skillDir = NodePath.join(tooManyDir, "skills", `s-${index}`);
          NodeFS.mkdirSync(skillDir, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(skillDir, "SKILL.md"), "ok");
        }
        const tooManyError = yield* importBotBundleDirectory(tooManyDir).pipe(Effect.flip);
        expect(tooManyError.code).toBe("bundle_limit_exceeded");

        const oversizedFileDir = NodePath.join(tmpRoot, "oversized-file");
        NodeFS.mkdirSync(oversizedFileDir, { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(oversizedFileDir, "SOUL.md"),
          "x".repeat(BOT_BUNDLE_MAX_FILE_BYTES + 1),
        );
        const oversizedFileError = yield* importBotBundleDirectory(oversizedFileDir).pipe(
          Effect.flip,
        );
        expect(oversizedFileError.code).toBe("bundle_limit_exceeded");

        const oversizedTotalDir = NodePath.join(tmpRoot, "oversized-total");
        NodeFS.mkdirSync(NodePath.join(oversizedTotalDir, "skills"), { recursive: true });
        const chunk = "a".repeat(200 * 1024);
        const filesNeeded = Math.floor(BOT_BUNDLE_MAX_TOTAL_BYTES / (200 * 1024)) + 1;
        for (let index = 0; index < filesNeeded; index += 1) {
          const skillDir = NodePath.join(oversizedTotalDir, "skills", `big-${index}`);
          NodeFS.mkdirSync(skillDir, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(skillDir, "SKILL.md"), chunk);
        }
        const oversizedTotalError = yield* importBotBundleDirectory(oversizedTotalDir).pipe(
          Effect.flip,
        );
        expect(oversizedTotalError.code).toBe("bundle_limit_exceeded");
      }),
    ),
  );

  it.effect(
    "skips dotfiles, credentials, and binary blobs with structured warnings and strips legacy admin",
    () =>
      withTempDir((tmpRoot) =>
        Effect.gen(function* () {
          const bundle = NodePath.join(tmpRoot, "reviewer-bot");
          NodeFS.mkdirSync(NodePath.join(bundle, "skills", "code-review"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(bundle, "bot.json"),
            JSON.stringify({
              name: "Reviewer",
              admin: true,
              runtimeModeLimit: "approval-required",
              allowMcp: false,
            }),
          );
          NodeFS.writeFileSync(NodePath.join(bundle, "SOUL.md"), "# Reviewer\nReview carefully.\n");
          NodeFS.writeFileSync(
            NodePath.join(bundle, "MEMORY.md"),
            "# Memory\n\nOne line per fact, newest first.\n\n- Prefer small diffs\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(bundle, "skills", "code-review", "SKILL.md"),
            "Check invariants.",
          );
          NodeFS.writeFileSync(NodePath.join(bundle, ".env"), "SECRET=1");
          NodeFS.writeFileSync(NodePath.join(bundle, "credentials.json"), "{}");
          NodeFS.writeFileSync(NodePath.join(bundle, "blob.bin"), Buffer.from([0x00, 0x01, 0xff]));

          const imported = yield* importBotBundleDirectory(bundle);
          expect(imported.name).toBe("Reviewer");
          expect(imported.spec.persona).toBe("# Reviewer\nReview carefully.");
          expect(imported.spec.allowMcp).toBe(false);
          expect(imported.spec.seedNotes).toEqual(["Prefer small diffs"]);
          expect(imported.spec.skills).toEqual([
            { name: "code-review", content: "Check invariants." },
          ]);
          expect("admin" in imported.spec).toBe(false);

          const warningCodes = new Set(imported.warnings.map((w) => w.code));
          expect(warningCodes.has("skipped_dotfile")).toBe(true);
          expect(warningCodes.has("skipped_credential_file")).toBe(true);
          expect(warningCodes.has("skipped_binary_file")).toBe(true);
          expect(warningCodes.has("stripped_admin_field")).toBe(true);
        }),
      ),
  );

  it.effect("exports a clean bundle and round-trips it without writing admin", () =>
    withTempDir((tmpRoot) =>
      Effect.gen(function* () {
        const exportDir = NodePath.join(tmpRoot, "exported");
        const spec: BotTemplateSpec = {
          persona: "Security auditor",
          defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
          runtimeModeLimit: "approval-required",
          allowMcp: true,
          skills: [{ name: "audit", content: "Verify boundaries." }],
          seedNotes: ["Never trust unvalidated paths"],
        };

        const exported = yield* exportBotBundleDirectory({
          directoryPath: exportDir,
          name: "Auditor",
          spec,
        });
        expect(exported.filesWritten).toEqual([
          "MEMORY.md",
          "SOUL.md",
          "bot.json",
          "skills/audit/SKILL.md",
        ]);

        const conflict = yield* exportBotBundleDirectory({
          directoryPath: exportDir,
          name: "Auditor",
          spec,
          overwrite: false,
        }).pipe(Effect.flip);
        expect(conflict.code).toBe("conflict");

        const reimported = yield* importBotBundleDirectory(exportDir);
        expect(reimported.name).toBe("Auditor");
        expect(reimported.spec).toEqual(spec);
        expect(reimported.warnings).toEqual([]);
      }),
    ),
  );

  it.effect(
    "rejects internal self-loop symlinks on import, and dangling or intermediate directory symlinks on export",
    () =>
      withTempDir((tmpRoot) =>
        Effect.gen(function* () {
          const spec: BotTemplateSpec = {
            persona: "Auditor",
            defaultModel: { instanceId: ProviderInstanceId.make("n9"), model: "deepseek-chat" },
            runtimeModeLimit: "approval-required",
            allowMcp: true,
            skills: [{ name: "audit", content: "Check boundaries." }],
            seedNotes: [],
          };

          const loopBundle = NodePath.join(tmpRoot, "loop-bundle");
          NodeFS.mkdirSync(NodePath.join(loopBundle, "sub"), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(loopBundle, "SOUL.md"), "Loop test");
          NodeFS.symlinkSync(".", NodePath.join(loopBundle, "loop"), "dir");
          const loopError = yield* importBotBundleDirectory(loopBundle).pipe(Effect.flip);
          expect(loopError.code).toBe("unsafe_path");

          const parentLoopBundle = NodePath.join(tmpRoot, "parent-loop-bundle");
          NodeFS.mkdirSync(NodePath.join(parentLoopBundle, "sub"), { recursive: true });
          NodeFS.symlinkSync("..", NodePath.join(parentLoopBundle, "sub", "up"), "dir");
          const parentLoopError = yield* importBotBundleDirectory(parentLoopBundle).pipe(
            Effect.flip,
          );
          expect(parentLoopError.code).toBe("unsafe_path");

          const danglingTarget = NodePath.join(tmpRoot, "dangling-export");
          NodeFS.symlinkSync(NodePath.join(tmpRoot, "does-not-exist"), danglingTarget);
          const danglingError = yield* exportBotBundleDirectory({
            directoryPath: danglingTarget,
            name: "Auditor",
            spec,
          }).pipe(Effect.flip);
          expect(danglingError.code).toBe("unsafe_path");

          const outside = NodePath.join(tmpRoot, "outside");
          NodeFS.mkdirSync(outside, { recursive: true });
          const intermediateTarget = NodePath.join(tmpRoot, "intermediate-export");
          NodeFS.mkdirSync(intermediateTarget, { recursive: true });
          NodeFS.symlinkSync(outside, NodePath.join(intermediateTarget, "skills"), "dir");
          const intermediateError = yield* exportBotBundleDirectory({
            directoryPath: intermediateTarget,
            name: "Auditor",
            spec,
            overwrite: true,
          }).pipe(Effect.flip);
          expect(intermediateError.code).toBe("unsafe_path");
          expect(NodeFS.readdirSync(outside)).toEqual([]);
        }),
      ),
  );

  it.effect(
    "validates ..notes inside root, invalid bot.json field types, and unsafe skill names",
    () =>
      withTempDir((tmpRoot) =>
        Effect.gen(function* () {
          expect(isPathInsideRoot("/tmp/root", "/tmp/root/..notes")).toBe(true);
          expect(isPathInsideRoot("/tmp/root", "/tmp/root/..")).toBe(false);
          expect(isPathInsideRoot("/tmp/root", "/tmp/other")).toBe(false);

          const badAllowMcp = NodePath.join(tmpRoot, "bad-allow-mcp");
          NodeFS.mkdirSync(badAllowMcp, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(badAllowMcp, "bot.json"),
            JSON.stringify({ name: "Bad", allowMcp: "false" }),
          );
          const allowMcpError = yield* importBotBundleDirectory(badAllowMcp).pipe(Effect.flip);
          expect(allowMcpError.code).toBe("invalid_request");

          const badAllowedTools = NodePath.join(tmpRoot, "bad-allowed-tools");
          NodeFS.mkdirSync(badAllowedTools, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(badAllowedTools, "bot.json"),
            JSON.stringify({ name: "BadTools", allowedTools: [123] }),
          );
          const allowedToolsError = yield* importBotBundleDirectory(badAllowedTools).pipe(
            Effect.flip,
          );
          expect(allowedToolsError.code).toBe("invalid_request");

          const badSkillName = NodePath.join(tmpRoot, "bad-skill-name");
          NodeFS.mkdirSync(NodePath.join(badSkillName, "skills", "bad skill"), { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(badSkillName, "skills", "bad skill", "SKILL.md"),
            "Invalid name",
          );
          const badSkillError = yield* importBotBundleDirectory(badSkillName).pipe(Effect.flip);
          expect(badSkillError.code).toBe("unsafe_path");
        }),
      ),
  );

  it.effect("imports a bundle without runtimeModeLimit as approval-required", () =>
    withTempDir((tmpRoot) =>
      Effect.gen(function* () {
        const importLimit = (name: string, manifest: Record<string, unknown>) => {
          const bundle = NodePath.join(tmpRoot, name);
          NodeFS.mkdirSync(bundle);
          NodeFS.writeFileSync(
            NodePath.join(bundle, "bot.json"),
            JSON.stringify({ name, ...manifest }),
          );
          return importBotBundleDirectory(bundle).pipe(
            Effect.map((imported) => imported.spec.runtimeModeLimit),
          );
        };

        expect(yield* importLimit("silent", {})).toBe("approval-required");
        expect(yield* importLimit("declared", { runtimeModeLimit: "full-access" })).toBe(
          "full-access",
        );
      }),
    ),
  );
});
