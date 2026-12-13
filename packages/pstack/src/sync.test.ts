// 职责：验证 sync-pstack 的 dry-run 会打印差异且不写盘，写入只在显式 --write 时发生。
// 边界：使用临时目录搭一个 22 playbook + 24 principle 的源树；不接触仓库真实 vendor。
// 不变量：dry-run 前后目标文件字节不变，输出必须列出每处增删改。

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { PstackSyncError, renderSyncReport, syncPstack } from "../../../scripts/sync-pstack.ts";

const isPstackSyncError = Schema.is(PstackSyncError);

const buildFixture = Effect.fn("buildFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "pstack-sync-" });
  const source = path.join(root, "source");
  const packageDir = path.join(root, "packages/pstack");
  const writeFile = (base: string, relative: string, contents: string) =>
    Effect.gen(function* () {
      const target = path.join(base, relative);
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, contents);
    });

  yield* writeFile(source, "plugin.json", '{"version":"9.9.9"}\n');
  yield* writeFile(source, "LICENSE", "MIT License\n\nCopyright (c) fixture\n");
  yield* writeFile(source, "skills/poteto-mode/worker.md", "Intro.\n\n- one\n");
  yield* Effect.forEach(
    Array.from({ length: 22 }, (_, index) => index),
    (index) => {
      const name = `playbook-${String(index).padStart(2, "0")}`;
      return writeFile(
        source,
        `skills/poteto-mode/playbooks/${name}.md`,
        `### fixture playbook ${name}\n`,
      );
    },
    { discard: true },
  );
  yield* Effect.forEach(
    Array.from({ length: 24 }, (_, index) => index),
    (index) => {
      const name = `principle-fixture-${String(index).padStart(2, "0")}`;
      return writeFile(
        source,
        `skills/${name}/SKILL.md`,
        `---\ndescription: "fixture"\n---\n\n# ${name}\n`,
      );
    },
    { discard: true },
  );
  yield* writeFile(packageDir, "vendor/playbooks/playbook-00.md.txt", "old\n");
  yield* writeFile(packageDir, "VERSION", "0.0.0\n");

  return { fs, path, packageDir, source };
});

it.layer(NodeServices.layer)("pstack sync", (it) => {
  it.effect("prints differences in a dry run and writes nothing", () =>
    Effect.gen(function* () {
      const { fs, path, packageDir, source } = yield* buildFixture();

      const report = yield* syncPstack({ sourceDir: source, packageDir, write: false });

      assert.isFalse(report.written);
      assert.strictEqual(report.version, "9.9.9");
      assert.strictEqual(report.changes.filter((change) => change.kind === "update").length, 2);
      assert.strictEqual(
        report.changes.filter((change) => change.kind === "add").length,
        21 + 24 + 2,
      );

      const rendered = renderSyncReport(report);
      assert.include(rendered, "pstack 9.9.9:");
      assert.include(rendered, "dry run; nothing written");
      assert.include(rendered, "~ vendor/playbooks/playbook-00.md.txt");
      assert.include(rendered, "- old");
      assert.include(rendered, "+ ### fixture playbook playbook-00");
      assert.include(rendered, "+ LICENSE");
      assert.include(rendered, "~ VERSION");
      assert.include(rendered, "- 0.0.0");
      assert.include(rendered, "+ 9.9.9");

      assert.strictEqual(
        yield* fs.readFileString(path.join(packageDir, "vendor/playbooks/playbook-00.md.txt")),
        "old\n",
      );
      assert.strictEqual(yield* fs.readFileString(path.join(packageDir, "VERSION")), "0.0.0\n");
      assert.isFalse(yield* fs.exists(path.join(packageDir, "vendor/worker.md.txt")));
      assert.isFalse(yield* fs.exists(path.join(packageDir, "LICENSE")));
    }),
  );

  it.effect("refuses to write through a managed file replaced by a symlink", () =>
    Effect.gen(function* () {
      const { fs, path, packageDir, source } = yield* buildFixture();
      const outside = path.join(path.dirname(packageDir), "outside.txt");
      yield* fs.writeFileString(outside, "ORIGINAL\n");
      const linked = path.join(packageDir, "vendor/playbooks/playbook-00.md.txt");
      yield* fs.remove(linked);
      yield* fs.symlink(outside, linked);

      const error = yield* syncPstack({ sourceDir: source, packageDir, write: true }).pipe(
        Effect.flip,
      );

      assert.isTrue(isPstackSyncError(error));
      assert.strictEqual(yield* fs.readFileString(outside), "ORIGINAL\n");
      assert.isTrue(yield* fs.exists(linked));
    }),
  );

  it.effect("refuses to write through a managed directory replaced by a symlink", () =>
    Effect.gen(function* () {
      const { fs, path, packageDir, source } = yield* buildFixture();
      const outsideDir = path.join(path.dirname(packageDir), "outside-dir");
      yield* fs.makeDirectory(outsideDir, { recursive: true });
      const outsideFile = path.join(outsideDir, "SKILL.md.txt");
      yield* fs.writeFileString(outsideFile, "ORIGINAL\n");
      const principles = path.join(packageDir, "vendor/principles");
      yield* fs.makeDirectory(principles, { recursive: true });
      yield* fs.symlink(outsideDir, path.join(principles, "principle-fixture-00"));

      const error = yield* syncPstack({ sourceDir: source, packageDir, write: true }).pipe(
        Effect.flip,
      );

      assert.isTrue(isPstackSyncError(error));
      assert.strictEqual(yield* fs.readFileString(outsideFile), "ORIGINAL\n");
    }),
  );
});
