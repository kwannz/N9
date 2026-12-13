#!/usr/bin/env node
// 职责：把上游 pstack 的 playbook、原则、worker 契约与许可证同步到 packages/pstack。
// 边界：只读写显式传入的源目录与包目录；默认 dry-run，仅 --write 落盘。
// 不变量：playbook 恒为 22 篇、principle 恒为 24 条；数量不符立即失败，防止上游漂移被静默吞掉。

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";

const PLAYBOOK_COUNT = 22;
const PRINCIPLE_COUNT = 24;

/** 同步与测试共用的上游数量；vendored 副本少于或多于它们都算上游漂移。 */
export const EXPECTED_PLAYBOOK_COUNT = PLAYBOOK_COUNT;
export const EXPECTED_PRINCIPLE_COUNT = PRINCIPLE_COUNT;

export type PstackFileChangeKind = "add" | "update" | "remove";

export interface PstackFileChange {
  readonly kind: PstackFileChangeKind;
  /** Package-relative path, always with "/" separators. */
  readonly path: string;
  readonly diff: string;
}

export interface PstackSyncReport {
  readonly version: string;
  readonly changes: ReadonlyArray<PstackFileChange>;
  readonly written: boolean;
}

export interface PstackSyncOptions {
  /** pstack plugin root, holding plugin.json, LICENSE, and skills/. */
  readonly sourceDir: string;
  /** Package directory whose vendor tree, LICENSE, and VERSION are synced. */
  readonly packageDir: string;
  readonly write?: boolean | undefined;
}

export class PstackSyncError extends Schema.TaggedError<PstackSyncError>()("PstackSyncError", {
  operation: Schema.Literals(["read", "parse", "count", "write"]),
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `pstack sync ${this.operation} failed for ${this.path}: ${String(this.cause)}`;
  }
}

const PluginManifest = Schema.Struct({ version: Schema.String });
const decodePluginManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginManifest));

const diffLines = (before: string, after: string): string => {
  const beforeLines = before.split("\n");
  const afterLines = after.split("\n");
  if (beforeLines.length * afterLines.length > 1_000_000) {
    return [
      ...beforeLines.map((line) => `- ${line}`),
      ...afterLines.map((line) => `+ ${line}`),
    ].join("\n");
  }

  const table: Array<Uint32Array> = Array.from(
    { length: beforeLines.length + 1 },
    () => new Uint32Array(afterLines.length + 1),
  );
  for (let beforeIndex = beforeLines.length - 1; beforeIndex >= 0; beforeIndex -= 1) {
    const row = table[beforeIndex];
    const next = table[beforeIndex + 1];
    if (row === undefined || next === undefined) continue;
    for (let afterIndex = afterLines.length - 1; afterIndex >= 0; afterIndex -= 1) {
      row[afterIndex] =
        beforeLines[beforeIndex] === afterLines[afterIndex]
          ? (next[afterIndex + 1] ?? 0) + 1
          : Math.max(next[afterIndex] ?? 0, row[afterIndex + 1] ?? 0);
    }
  }

  const output: Array<string> = [];
  let beforeIndex = 0;
  let afterIndex = 0;
  while (beforeIndex < beforeLines.length && afterIndex < afterLines.length) {
    if (beforeLines[beforeIndex] === afterLines[afterIndex]) {
      output.push(`  ${beforeLines[beforeIndex] ?? ""}`);
      beforeIndex += 1;
      afterIndex += 1;
    } else if (
      (table[beforeIndex + 1]?.[afterIndex] ?? 0) >= (table[beforeIndex]?.[afterIndex + 1] ?? 0)
    ) {
      output.push(`- ${beforeLines[beforeIndex] ?? ""}`);
      beforeIndex += 1;
    } else {
      output.push(`+ ${afterLines[afterIndex] ?? ""}`);
      afterIndex += 1;
    }
  }
  for (; beforeIndex < beforeLines.length; beforeIndex += 1) {
    output.push(`- ${beforeLines[beforeIndex] ?? ""}`);
  }
  for (; afterIndex < afterLines.length; afterIndex += 1) {
    output.push(`+ ${afterLines[afterIndex] ?? ""}`);
  }
  return output.join("\n");
};

const prefixLines = (prefix: "+" | "-", content: string): string =>
  content
    .split("\n")
    .map((line) => `${prefix} ${line}`)
    .join("\n");

export function renderSyncReport(report: PstackSyncReport): string {
  const counts: Record<PstackFileChangeKind, number> = { add: 0, update: 0, remove: 0 };
  for (const change of report.changes) counts[change.kind] += 1;
  const state = report.written ? "written" : "dry run; nothing written";
  const lines = [
    `pstack ${report.version}: ${counts.add} added, ${counts.update} updated, ${counts.remove} removed (${state})`,
  ];
  for (const change of report.changes) {
    const marker = change.kind === "add" ? "+" : change.kind === "update" ? "~" : "-";
    lines.push(`${marker} ${change.path}`);
    if (change.diff.length > 0) lines.push(change.diff);
  }
  return lines.join("\n");
}

const readText = (fs: FileSystem.FileSystem, file: string) =>
  fs
    .readFileString(file)
    .pipe(
      Effect.mapError((cause) => new PstackSyncError({ operation: "read", path: file, cause })),
    );

const readDirectory = (fs: FileSystem.FileSystem, directory: string) =>
  fs
    .readDirectory(directory)
    .pipe(
      Effect.mapError(
        (cause) => new PstackSyncError({ operation: "read", path: directory, cause }),
      ),
    );

const sortNames = (names: ReadonlyArray<string>): Array<string> => [...names].sort();

const isOutside = (path: Path.Path, base: string, candidate: string): boolean => {
  const relative = path.relative(base, candidate);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
};

/**
 * 写入前校验目标：父目录必须由包内普通目录组成，写入目标本身不能是符号链接。
 * 否则 writeFileString 会沿链接改写包外文件，而报告只显示包内相对路径。
 */
const assertWriteTargetSafe = Effect.fn("assertWriteTargetSafe")(function* (input: {
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly packageDir: string;
  readonly target: string;
  readonly rejectSymlinkTarget: boolean;
}) {
  const { fs, path, packageDir, target, rejectSymlinkTarget } = input;
  const refuse = (refusedPath: string, reason: string) =>
    new PstackSyncError({
      operation: "write",
      path: refusedPath,
      cause: new Error(reason),
    });
  const parent = path.dirname(target);
  if (isOutside(path, packageDir, parent)) {
    return yield* refuse(target, "refusing to write outside the package directory");
  }
  let current = packageDir;
  for (const part of path.relative(packageDir, parent).split(path.sep)) {
    if (part === "") continue;
    current = path.join(current, part);
    const info = yield* fs.lstat(current).pipe(Effect.option);
    if (Option.isNone(info)) break;
    if (info.value.type !== "Directory") {
      return yield* refuse(current, "refusing to write through a non-directory path");
    }
  }
  if (!rejectSymlinkTarget) return;
  const info = yield* fs.lstat(target).pipe(Effect.option);
  if (Option.isSome(info) && info.value.type === "SymbolicLink") {
    return yield* refuse(target, "refusing to write through a symbolic link");
  }
  yield* fs.makeDirectory(parent, { recursive: true });
});

const readSourceTree = Effect.fn("readSourceTree")(function* (sourceDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const manifestPath = path.join(sourceDir, "plugin.json");
  const manifest = yield* decodePluginManifest(yield* readText(fs, manifestPath)).pipe(
    Effect.mapError(
      (cause) => new PstackSyncError({ operation: "parse", path: manifestPath, cause }),
    ),
  );

  const playbookDir = path.join(sourceDir, "skills/poteto-mode/playbooks");
  const playbookNames = sortNames(
    (yield* readDirectory(fs, playbookDir)).filter((name) => name.endsWith(".md")),
  );
  if (playbookNames.length !== PLAYBOOK_COUNT) {
    return yield* new PstackSyncError({
      operation: "count",
      path: playbookDir,
      cause: new Error(`Expected ${PLAYBOOK_COUNT} playbooks, found ${playbookNames.length}.`),
    });
  }

  const skillsDir = path.join(sourceDir, "skills");
  const principleNames = sortNames(
    (yield* readDirectory(fs, skillsDir)).filter((name) => name.startsWith("principle-")),
  );
  if (principleNames.length !== PRINCIPLE_COUNT) {
    return yield* new PstackSyncError({
      operation: "count",
      path: skillsDir,
      cause: new Error(`Expected ${PRINCIPLE_COUNT} principles, found ${principleNames.length}.`),
    });
  }

  return {
    fs,
    version: manifest.version,
    playbookDir,
    playbookNames,
    skillsDir,
    principleNames,
  };
});

export const syncPstack = Effect.fn("syncPstack")(function* (options: PstackSyncOptions) {
  const path = yield* Path.Path;
  const source = yield* readSourceTree(options.sourceDir);
  const { fs, version } = source;

  // Vendored Markdown keeps a `.md.txt` suffix so the repo formatter leaves the
  // upstream bytes untouched; sync is byte-idempotent against the source.
  const expected = new Map<string, string>();
  for (const name of source.playbookNames) {
    expected.set(
      `vendor/playbooks/${name}.txt`,
      yield* readText(fs, path.join(source.playbookDir, name)),
    );
  }
  for (const name of source.principleNames) {
    expected.set(
      `vendor/principles/${name}/SKILL.md.txt`,
      yield* readText(fs, path.join(source.skillsDir, name, "SKILL.md")),
    );
  }
  expected.set(
    "vendor/worker.md.txt",
    yield* readText(fs, path.join(source.skillsDir, "poteto-mode/worker.md")),
  );
  expected.set("LICENSE", yield* readText(fs, path.join(options.sourceDir, "LICENSE")));
  expected.set("VERSION", `${version}\n`);

  const current = new Map<string, string>();
  const vendorPlaybooks = path.join(options.packageDir, "vendor/playbooks");
  if (yield* fs.exists(vendorPlaybooks)) {
    for (const name of yield* readDirectory(fs, vendorPlaybooks)) {
      if (!name.endsWith(".md.txt")) continue;
      current.set(
        `vendor/playbooks/${name}`,
        yield* readText(fs, path.join(vendorPlaybooks, name)),
      );
    }
  }
  const vendorPrinciples = path.join(options.packageDir, "vendor/principles");
  if (yield* fs.exists(vendorPrinciples)) {
    for (const name of yield* readDirectory(fs, vendorPrinciples)) {
      const file = path.join(vendorPrinciples, name, "SKILL.md.txt");
      if (!(yield* fs.exists(file))) continue;
      current.set(`vendor/principles/${name}/SKILL.md.txt`, yield* readText(fs, file));
    }
  }
  for (const relative of ["vendor/worker.md.txt", "LICENSE", "VERSION"]) {
    const file = path.join(options.packageDir, relative);
    if (yield* fs.exists(file)) current.set(relative, yield* readText(fs, file));
  }

  const changes: Array<PstackFileChange> = [];
  for (const relative of sortNames([...new Set([...current.keys(), ...expected.keys()])])) {
    const before = current.get(relative);
    const after = expected.get(relative);
    if (before === undefined && after !== undefined) {
      changes.push({ kind: "add", path: relative, diff: prefixLines("+", after) });
    } else if (before !== undefined && after === undefined) {
      changes.push({ kind: "remove", path: relative, diff: prefixLines("-", before) });
    } else if (before !== undefined && after !== undefined && before !== after) {
      changes.push({ kind: "update", path: relative, diff: diffLines(before, after) });
    }
  }

  const written = options.write ?? false;
  if (written) {
    for (const change of changes) {
      const target = path.join(options.packageDir, change.path);
      yield* assertWriteTargetSafe({
        fs,
        path,
        packageDir: options.packageDir,
        target,
        rejectSymlinkTarget: change.kind !== "remove",
      });
      yield* Effect.gen(function* () {
        if (change.kind === "remove") {
          yield* fs.remove(target, { recursive: true, force: true });
          return;
        }
        yield* fs.writeFileString(target, expected.get(change.path) ?? "");
      }).pipe(
        Effect.mapError(
          (cause) => new PstackSyncError({ operation: "write", path: target, cause }),
        ),
      );
    }
  }

  return { version, changes, written } satisfies PstackSyncReport;
});

const syncPstackCommand = Command.make(
  "sync-pstack",
  {
    source: Flag.String("source").pipe(
      Flag.withDescription("pstack plugin root that holds plugin.json, LICENSE, and skills/."),
    ),
    package: Flag.String("package").pipe(
      Flag.withDescription("Package directory to sync. Defaults to packages/pstack in this repo."),
      Flag.optional,
    ),
    write: Flag.Boolean("write").pipe(
      Flag.withDescription(
        "Write the vendored files. Without it the diff is printed and nothing changes.",
      ),
      Flag.withDefault(false),
    ),
  },
  ({ source, package: packageFlag, write }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
      const packageDir =
        Option.getOrUndefined(packageFlag) ?? path.join(repoRoot, "packages/pstack");
      const report = yield* syncPstack({
        sourceDir: path.resolve(source),
        packageDir,
        write,
      });
      yield* Console.log(renderSyncReport(report));
    }),
).pipe(
  Command.withDescription("Sync vendored pstack text into packages/pstack (dry run by default)."),
);

if (import.meta.main) {
  Command.run(syncPstackCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
