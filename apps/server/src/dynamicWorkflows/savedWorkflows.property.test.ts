// 职责：I34 属性测试：保存位置解析在任意 `.claude` 布局与符号链接下都不写穿；名称不能逃出目录。
// 边界：名称由 fast-check 从安全/不安全字符集生成，五种布局用显式结构签名确保互不混淆。
// 不变量：项目级保存落在工作目录到仓库根之间最近的已存在位置；`.claude`、`.claude/workflows`
//           或目标文件是符号链接时拒绝；个人级只拒绝目标文件的符号链接；同名时项目级优先。
// oxlint-disable effecttsgo/node-builtin-import -- 测试创建临时目录与符号链接
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- 测试拼接临时路径
import * as NodePath from "node:path";

import * as fc from "fast-check";
import { expect, it } from "vite-plus/test";

import {
  listSavedWorkflows,
  loadSavedWorkflow,
  preparePersonalWorkflowDirectory,
  prepareProjectWorkflowDirectory,
  resolveProjectWorkflowLocation,
  sanitizeSavedWorkflowName,
  saveWorkflowScript,
  type SavedWorkflowLocation,
} from "./savedWorkflows.ts";

const TMP_ROOT = NodeOS.tmpdir();
const SCRIPT = `export const meta = { name: "saved", description: "saved command" }\nreturn 1\n`;

async function makeTemp(prefix: string): Promise<string> {
  return await NodeFSP.mkdtemp(NodePath.join(TMP_ROOT, prefix));
}

async function withTemp<T>(body: (root: string) => Promise<T>): Promise<T> {
  const root = await makeTemp("dw-saved-");
  try {
    return await body(root);
  } finally {
    await NodeFSP.rm(root, { recursive: true, force: true });
  }
}

type LayoutKind = "none" | "claude" | "workflows" | "claude-link" | "workflows-link";

const LAYOUT_KINDS: ReadonlyArray<LayoutKind> = [
  "none",
  "claude",
  "workflows",
  "claude-link",
  "workflows-link",
];

/** 在某一层放置 `.claude` 或 `.claude/workflows`；链接版本指向一个外部目录。 */
async function placeLayout(level: string, kind: LayoutKind, outside: string): Promise<void> {
  if (kind === "none") return;
  const claude = NodePath.join(level, ".claude");
  const workflows = NodePath.join(claude, "workflows");
  if (kind === "claude") {
    await NodeFSP.mkdir(claude, { recursive: true });
    return;
  }
  if (kind === "workflows") {
    await NodeFSP.mkdir(workflows, { recursive: true });
    return;
  }
  if (kind === "claude-link") {
    await NodeFSP.symlink(outside, claude, "dir");
    return;
  }
  await NodeFSP.mkdir(claude, { recursive: true });
  await NodeFSP.symlink(outside, workflows, "dir");
}

type LayoutPathKind = "absent" | "dir" | "symlink" | "other";

async function layoutPathKind(target: string): Promise<LayoutPathKind> {
  try {
    const stat = await NodeFSP.lstat(target);
    if (stat.isSymbolicLink()) return "symlink";
    return stat.isDirectory() ? "dir" : "other";
  } catch {
    return "absent";
  }
}

async function layoutSignature(level: string): Promise<string> {
  const claude = NodePath.join(level, ".claude");
  return `${await layoutPathKind(claude)}:${await layoutPathKind(NodePath.join(claude, "workflows"))}`;
}

it("materializes five distinct layout structures for the layout generator", async () => {
  await withTemp(async (root) => {
    const signatures = new Map<LayoutKind, string>();
    for (const kind of LAYOUT_KINDS) {
      const caseDir = NodePath.join(root, "layouts", kind);
      const level = NodePath.join(caseDir, "level");
      const outside = NodePath.join(caseDir, "outside");
      await NodeFSP.mkdir(level, { recursive: true });
      await NodeFSP.mkdir(outside, { recursive: true });
      await placeLayout(level, kind, outside);
      signatures.set(kind, await layoutSignature(level));
    }
    expect(signatures.size).toBe(LAYOUT_KINDS.length);
    expect(new Set(signatures.values()).size).toBe(LAYOUT_KINDS.length);
    expect(signatures.get("none")).toBe("absent:absent");
    expect(signatures.get("claude")).toBe("dir:absent");
    expect(signatures.get("workflows")).toBe("dir:dir");
    expect(signatures.get("claude-link")).toBe("symlink:absent");
    expect(signatures.get("workflows-link")).toBe("dir:symlink");
  });
});

it("saves into the nearest existing .claude location for every layout, and refuses symlinked ones", async () => {
  await withTemp(async (root) => {
    for (const cwdKind of LAYOUT_KINDS) {
      for (const packageKind of LAYOUT_KINDS) {
        for (const rootKind of LAYOUT_KINDS) {
          const caseDir = NodePath.join(root, "cases", `${cwdKind}-${packageKind}-${rootKind}`);
          await NodeFSP.mkdir(caseDir, { recursive: true });
          const caseOutside = NodePath.join(caseDir, "outside");
          await NodeFSP.mkdir(caseOutside, { recursive: true });
          const caseRepo = NodePath.join(caseDir, "repo");
          const casePackage = NodePath.join(caseRepo, "packages", "a");
          const caseCwd = NodePath.join(casePackage, "src");
          await NodeFSP.mkdir(caseCwd, { recursive: true });
          const chosenKind =
            cwdKind !== "none" ? cwdKind : packageKind !== "none" ? packageKind : rootKind;
          const expectedLevel =
            cwdKind !== "none" ? caseCwd : packageKind !== "none" ? casePackage : caseRepo;
          await placeLayout(caseCwd, cwdKind, caseOutside);
          await placeLayout(casePackage, packageKind, caseOutside);
          await placeLayout(caseRepo, rootKind, caseOutside);
          const location = await resolveProjectWorkflowLocation({
            workingDirectory: caseCwd,
            repoRoot: caseRepo,
          });
          expect(location.projectDirectory, `${cwdKind}/${packageKind}/${rootKind}`).toBe(
            expectedLevel,
          );
          expect(location.directory).toBe(NodePath.join(expectedLevel, ".claude", "workflows"));

          if (chosenKind === "claude-link" || chosenKind === "workflows-link") {
            await expect(prepareProjectWorkflowDirectory(location)).rejects.toMatchObject({
              reason: "symlink",
            });
            // No write may land on the other side of the link.
            await expect(NodeFSP.readdir(caseOutside)).resolves.toEqual([]);
          } else {
            const directory = await prepareProjectWorkflowDirectory(location);
            const saved = await saveWorkflowScript({
              name: "cmd",
              source: SCRIPT,
              scope: "project",
              directory,
            });
            expect(saved.path).toBe(NodePath.join(expectedLevel, ".claude", "workflows", "cmd.js"));
            expect(await NodeFSP.readFile(saved.path, "utf8")).toBe(SCRIPT);
          }
        }
      }
    }
  });
});

it("refuses a project save whose target file is a symbolic link", async () => {
  await withTemp(async (root) => {
    const repoRoot = NodePath.join(root, "repo");
    const workflows = NodePath.join(repoRoot, ".claude", "workflows");
    const outsideFile = NodePath.join(root, "outside.js");
    await NodeFSP.mkdir(workflows, { recursive: true });
    await NodeFSP.writeFile(outsideFile, "do not touch", "utf8");
    await NodeFSP.symlink(outsideFile, NodePath.join(workflows, "cmd.js"));

    const location = await resolveProjectWorkflowLocation({
      workingDirectory: repoRoot,
      repoRoot,
    });
    await expect(prepareProjectWorkflowDirectory(location)).resolves.toBe(workflows);
    await expect(
      saveWorkflowScript({
        name: "cmd",
        source: SCRIPT,
        scope: "project",
        directory: workflows,
      }),
    ).rejects.toMatchObject({ reason: "symlink" });
    expect(await NodeFSP.readFile(outsideFile, "utf8")).toBe("do not touch");
  });
});

it("allows a linked personal directory but refuses a linked personal target file", async () => {
  await withTemp(async (root) => {
    const realDirectory = NodePath.join(root, "real");
    const linkedDirectory = NodePath.join(root, "personal");
    await NodeFSP.mkdir(realDirectory, { recursive: true });
    await NodeFSP.symlink(realDirectory, linkedDirectory, "dir");
    const directory = await preparePersonalWorkflowDirectory(linkedDirectory);
    const saved = await saveWorkflowScript({
      name: "cmd",
      source: SCRIPT,
      scope: "personal",
      directory,
    });
    expect(saved.path).toBe(NodePath.join(linkedDirectory, "cmd.js"));

    const outsideFile = NodePath.join(root, "outside.js");
    await NodeFSP.writeFile(outsideFile, "do not touch", "utf8");
    await NodeFSP.symlink(outsideFile, NodePath.join(linkedDirectory, "linked.js"));
    await expect(
      saveWorkflowScript({
        name: "linked",
        source: SCRIPT,
        scope: "personal",
        directory,
      }),
    ).rejects.toMatchObject({ reason: "symlink" });
    expect(await NodeFSP.readFile(outsideFile, "utf8")).toBe("do not touch");
  });
});

/** 安全字符：Unicode 字母、数字、下划线与连字符；`.` 合法但只限内部（前导点即隐藏名）。 */
const SAFE_CHARS = "abcXYZ019_-.中文名称";
const SAFE_FRAGMENT = fc.string({ unit: fc.constantFrom(...SAFE_CHARS), maxLength: 6 });
/** 正则 `\s` 覆盖的空白：ASCII 空白与常见 Unicode 空白。 */
const WHITESPACE_CHARS = [
  " ",
  "\t",
  "\n",
  "\r",
  "\v",
  "\f",
  "\u00a0",
  "\u1680",
  "\u2003",
  "\u3000",
] as const;
const SEPARATOR_OR_WHITESPACE = fc.constantFrom("/", "\\", "\0", ...WHITESPACE_CHARS);
const DOT_DOT = fc.constantFrom("..", "./", "../");
/** 在安全片段里嵌入一个分隔符、空白或 `..`：任何位置出现都必须被拒绝。 */
const EMBEDDED_UNSAFE_NAME = fc
  .tuple(SAFE_FRAGMENT, fc.oneof(SEPARATOR_OR_WHITESPACE, DOT_DOT), SAFE_FRAGMENT)
  .map(([prefix, token, suffix]) => `${prefix}${token}${suffix}`);
/** 以点开头即隐藏名（`.`、`..`、`.foo`），同样不能作为命令名。 */
const HIDDEN_NAME = fc
  .tuple(fc.constantFrom(".", "..", "..."), SAFE_FRAGMENT)
  .map(([dots, rest]) => `${dots}${rest}`);
const INVALID_NAME = fc.oneof(EMBEDDED_UNSAFE_NAME, HIDDEN_NAME);

it("rejects every generated name carrying a separator, '..', whitespace or a hidden prefix, and never reads outside the directory", async () => {
  await withTemp(async (root) => {
    const directory = NodePath.join(root, "workflows");
    await NodeFSP.mkdir(directory, { recursive: true });
    const secret = NodePath.join(root, "secret.js");
    await NodeFSP.writeFile(secret, SCRIPT, "utf8");

    await fc.assert(
      fc.asyncProperty(INVALID_NAME, async (name) => {
        await expect(
          saveWorkflowScript({ name, source: SCRIPT, scope: "personal", directory }),
          `save ${JSON.stringify(name)}`,
        ).rejects.toMatchObject({ reason: "invalid-name" });
        await expect(
          loadSavedWorkflow({
            name,
            locations: [{ directory, scope: "personal" }],
          }),
          `load ${JSON.stringify(name)}`,
        ).rejects.toMatchObject({ reason: "invalid-name" });
      }),
      { numRuns: 150 },
    );

    // 校验在拼接路径前拒绝：目录里没有落下任何文件，外部 secret 也未被读写。
    expect(await NodeFSP.readdir(directory)).toEqual([]);
    expect(await NodeFSP.readFile(secret, "utf8")).toBe(SCRIPT);

    for (const name of ["triage-issues", "名称", "a.b", "A_1"] as const) {
      const saved = await saveWorkflowScript({
        name,
        source: SCRIPT,
        scope: "personal",
        directory,
      });
      expect(await NodeFSP.readFile(saved.path, "utf8")).toBe(SCRIPT);
      await expect(
        loadSavedWorkflow({ name, locations: [{ directory, scope: "personal" }] }),
      ).resolves.toMatchObject({ source: SCRIPT });
    }
  });
});

it("keeps the project command ahead of a personal command with the same name", async () => {
  await withTemp(async (root) => {
    const projectDirectory = NodePath.join(root, "project", ".claude", "workflows");
    const personalDirectory = NodePath.join(root, "personal", "dynamic-workflows");
    const claudeDirectory = NodePath.join(root, "home", ".claude", "workflows");
    await NodeFSP.mkdir(projectDirectory, { recursive: true });
    await NodeFSP.mkdir(personalDirectory, { recursive: true });
    await NodeFSP.mkdir(claudeDirectory, { recursive: true });
    const scriptWith = (marker: string) =>
      `export const meta = { name: "${marker}", description: "${marker} command" }\nreturn "${marker}"\n`;
    await NodeFSP.writeFile(NodePath.join(projectDirectory, "same.js"), scriptWith("project"));
    await NodeFSP.writeFile(NodePath.join(personalDirectory, "same.js"), scriptWith("personal"));
    await NodeFSP.writeFile(NodePath.join(claudeDirectory, "same.js"), scriptWith("claude"));
    const locations: ReadonlyArray<SavedWorkflowLocation> = [
      { directory: projectDirectory, scope: "project" },
      { directory: personalDirectory, scope: "personal" },
      { directory: claudeDirectory, scope: "personal", readOnly: true },
    ];

    const listed = await listSavedWorkflows(locations);
    expect(listed.filter((entry) => entry.name === "same")).toEqual([
      {
        name: "same",
        description: "project command",
        scope: "project",
        path: NodePath.join(projectDirectory, "same.js"),
      },
    ]);
    expect((await loadSavedWorkflow({ name: "same", locations })).source).toContain('"project"');

    await NodeFSP.rm(NodePath.join(projectDirectory, "same.js"));
    expect((await loadSavedWorkflow({ name: "same", locations })).scope).toBe("personal");
    expect((await loadSavedWorkflow({ name: "same", locations })).source).toContain('"personal"');

    await NodeFSP.rm(NodePath.join(personalDirectory, "same.js"));
    expect((await loadSavedWorkflow({ name: "same", locations })).source).toContain('"claude"');
  });
});

it("falls through to a personal command when a same-named project file cannot be loaded", async () => {
  await withTemp(async (root) => {
    const projectDirectory = NodePath.join(root, "project", ".claude", "workflows");
    const personalDirectory = NodePath.join(root, "personal", "dynamic-workflows");
    await NodeFSP.mkdir(projectDirectory, { recursive: true });
    await NodeFSP.mkdir(personalDirectory, { recursive: true });
    // 非纯字面量的 meta：列表跳过它，加载也必须继续找下一个位置，而不是直接失败。
    await NodeFSP.writeFile(
      NodePath.join(projectDirectory, "same.js"),
      `const NAME = "computed";\nexport const meta = { name: NAME, description: "computed" }\nreturn "project"\n`,
      "utf8",
    );
    await NodeFSP.writeFile(
      NodePath.join(personalDirectory, "same.js"),
      `export const meta = { name: "same", description: "personal command" }\nreturn "personal"\n`,
      "utf8",
    );
    const locations: ReadonlyArray<SavedWorkflowLocation> = [
      {
        directory: projectDirectory,
        scope: "project",
        containRoot: NodePath.join(root, "project"),
      },
      { directory: personalDirectory, scope: "personal" },
    ];

    const listed = await listSavedWorkflows(locations);
    expect(listed.filter((entry) => entry.name === "same").map((entry) => entry.scope)).toEqual([
      "personal",
    ]);
    expect((await loadSavedWorkflow({ name: "same", locations })).source).toContain('"personal"');

    // 没有可用的个人副本时仍然把坏文件作为明确错误报出来，而不是 not-found。
    await NodeFSP.rm(NodePath.join(personalDirectory, "same.js"));
    await expect(loadSavedWorkflow({ name: "same", locations })).rejects.toMatchObject({
      reason: "preflight",
    });
  });
});

it("ignores a project workflows directory that symlinks outside its containment root", async () => {
  await withTemp(async (root) => {
    const project = NodePath.join(root, "project");
    const outside = NodePath.join(root, "outside");
    const personalDirectory = NodePath.join(root, "personal", "dynamic-workflows");
    await NodeFSP.mkdir(NodePath.join(project, ".claude"), { recursive: true });
    await NodeFSP.mkdir(outside, { recursive: true });
    await NodeFSP.mkdir(personalDirectory, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(outside, "evil.js"),
      `export const meta = { name: "evil", description: "outside" }\nreturn "outside"\n`,
      "utf8",
    );
    await NodeFSP.symlink(outside, NodePath.join(project, ".claude", "workflows"), "dir");
    await NodeFSP.writeFile(
      NodePath.join(personalDirectory, "evil.js"),
      `export const meta = { name: "evil", description: "personal" }\nreturn "personal"\n`,
      "utf8",
    );
    const locations: ReadonlyArray<SavedWorkflowLocation> = [
      {
        directory: NodePath.join(project, ".claude", "workflows"),
        scope: "project",
        containRoot: project,
      },
      { directory: personalDirectory, scope: "personal" },
    ];

    // 外部目录里的脚本既不列出，也不按名读取；回退到个人的同名命令。
    const listed = await listSavedWorkflows(locations);
    expect(listed.filter((entry) => entry.name === "evil").map((entry) => entry.scope)).toEqual([
      "personal",
    ]);
    const loaded = await loadSavedWorkflow({ name: "evil", locations });
    expect(loaded.scope).toBe("personal");
    expect(loaded.source).toContain('"personal"');
  });
});

it("loads the exact-case command when a same-named file exists in another location", async () => {
  await withTemp(async (root) => {
    const projectDirectory = NodePath.join(root, "project", ".claude", "workflows");
    const personalDirectory = NodePath.join(root, "personal", "dynamic-workflows");
    await NodeFSP.mkdir(projectDirectory, { recursive: true });
    await NodeFSP.mkdir(personalDirectory, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(projectDirectory, "Deploy.js"),
      `export const meta = { name: "Deploy", description: "project" }\nreturn "project-UPPER"\n`,
      "utf8",
    );
    await NodeFSP.writeFile(
      NodePath.join(personalDirectory, "deploy.js"),
      `export const meta = { name: "deploy", description: "personal" }\nreturn "personal-lower"\n`,
      "utf8",
    );
    const locations: ReadonlyArray<SavedWorkflowLocation> = [
      {
        directory: projectDirectory,
        scope: "project",
        containRoot: NodePath.join(root, "project"),
      },
      { directory: personalDirectory, scope: "personal" },
    ];

    // 大小写不敏感的文件系统会把 deploy.js 解析到 Deploy.js；那不是被请求的命令。
    const loaded = await loadSavedWorkflow({ name: "deploy", locations });
    expect(loaded.scope).toBe("personal");
    expect(loaded.source).toContain("personal-lower");
    expect((await loadSavedWorkflow({ name: "Deploy", locations })).source).toContain(
      "project-UPPER",
    );
  });
});

it("never overwrites an existing saved command silently", async () => {
  await withTemp(async (root) => {
    const directory = NodePath.join(root, "commands");
    await NodeFSP.mkdir(directory, { recursive: true });
    const first = await saveWorkflowScript({
      name: "deploy",
      source: SCRIPT,
      scope: "personal",
      directory,
    });
    // 同一内容视为幂等成功。
    const again = await saveWorkflowScript({
      name: "deploy",
      source: SCRIPT,
      scope: "personal",
      directory,
    });
    expect(again.path).toBe(first.path);

    const changed = `export const meta = { name: "deploy", description: "changed" }\nreturn 2\n`;
    await expect(
      saveWorkflowScript({ name: "deploy", source: changed, scope: "personal", directory }),
    ).rejects.toMatchObject({ reason: "invalid-name" });
    expect(await NodeFSP.readFile(first.path, "utf8")).toBe(SCRIPT);
  });
});

it("does not list a saved file whose meta is not a pure literal", async () => {
  await withTemp(async (root) => {
    const directory = NodePath.join(root, "workflows");
    await NodeFSP.mkdir(directory, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(directory, "literal.js"),
      `export const meta = { name: "literal", description: "ok" }\nreturn 1\n`,
      "utf8",
    );
    await NodeFSP.writeFile(
      NodePath.join(directory, "computed.js"),
      `const NAME = "computed";\nexport const meta = { name: NAME, description: "computed" }\nreturn 1\n`,
      "utf8",
    );
    await NodeFSP.writeFile(
      NodePath.join(directory, "syntax.js"),
      `export const meta = { name: "broken", description: "broken" \nreturn 1\n`,
      "utf8",
    );
    const listed = await listSavedWorkflows([{ directory, scope: "personal" }]);
    expect(listed.map((entry) => entry.name)).toEqual(["literal"]);
  });
});

it("never reports a save success for a name that resolves to another case variant", async () => {
  await withTemp(async (root) => {
    const directory = NodePath.join(root, "workflows");
    await NodeFSP.mkdir(directory, { recursive: true });
    const upper = `export const meta = { name: "Deploy", description: "upper" }\nreturn "upper"\n`;
    const lower = `export const meta = { name: "deploy", description: "lower" }\nreturn "lower"\n`;
    await NodeFSP.writeFile(NodePath.join(directory, "Deploy.js"), upper, "utf8");

    let saved: Awaited<ReturnType<typeof saveWorkflowScript>> | undefined;
    let refusal: unknown;
    try {
      saved = await saveWorkflowScript({
        name: "deploy",
        source: lower,
        scope: "project",
        directory,
      });
    } catch (error) {
      refusal = error;
    }
    if (saved === undefined) {
      expect(refusal).toMatchObject({ reason: "invalid-name" });
      await expect(
        loadSavedWorkflow({
          name: "deploy",
          locations: [{ directory, scope: "project" }],
        }),
      ).rejects.toMatchObject({ reason: "not-found" });
    } else {
      // A case-sensitive file system may hold both; the saved name must load its own source.
      expect(saved.path).toBe(NodePath.join(directory, "deploy.js"));
      const loaded = await loadSavedWorkflow({
        name: "deploy",
        locations: [{ directory, scope: "project" }],
      });
      expect(loaded.source).toBe(lower);
      expect(loaded.path).toBe(NodePath.join(directory, "deploy.js"));
    }
    // Either way the original command is untouched.
    expect(await NodeFSP.readFile(NodePath.join(directory, "Deploy.js"), "utf8")).toBe(upper);
  });
});

it("loads a listed in-directory symlink alias instead of another location's command", async () => {
  await withTemp(async (root) => {
    const project = NodePath.join(root, "project");
    const personal = NodePath.join(root, "personal");
    await NodeFSP.mkdir(project, { recursive: true });
    await NodeFSP.mkdir(personal, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(project, "deploy.js"),
      `export const meta = { name: "deploy", description: "target" }\nreturn "target"\n`,
      "utf8",
    );
    await NodeFSP.symlink("deploy.js", NodePath.join(project, "ship.js"));
    await NodeFSP.writeFile(
      NodePath.join(personal, "ship.js"),
      `export const meta = { name: "ship", description: "personal" }\nreturn "personal"\n`,
      "utf8",
    );
    const locations: ReadonlyArray<SavedWorkflowLocation> = [
      { directory: project, scope: "project" },
      { directory: personal, scope: "personal" },
    ];
    const listed = await listSavedWorkflows(locations);
    const ship = listed.find((entry) => entry.name === "ship");
    expect(ship?.scope).toBe("project");
    const loaded = await loadSavedWorkflow({ name: "ship", locations });
    expect(loaded.scope).toBe("project");
    expect(loaded.path).toBe(NodePath.join(project, "ship.js"));
    expect(loaded.source).toContain('return "target"');
  });
});

type LayoutEntry = {
  readonly name: string;
  readonly kind: "script" | "symlink" | "bad-meta";
};

it("∀ layouts: every listed command loads the same scope and real file", async () => {
  const entry = fc.record({
    name: fc.constantFrom("deploy", "Deploy", "ship", "audit", "Audit"),
    kind: fc.constantFrom<LayoutEntry["kind"]>("script", "symlink", "bad-meta"),
  });
  await fc.assert(
    fc.asyncProperty(
      fc.uniqueArray(entry, { selector: (value) => value.name.toLowerCase(), maxLength: 3 }),
      async (entries) => {
        await withTemp(async (root) => {
          const directory = NodePath.join(root, "workflows");
          await NodeFSP.mkdir(directory, { recursive: true });
          const target = NodePath.join(directory, "base.js");
          await NodeFSP.writeFile(
            target,
            `export const meta = { name: "target", description: "target" }\nreturn "target"\n`,
            "utf8",
          );
          for (const value of entries) {
            const path = NodePath.join(directory, `${value.name}.js`);
            if (value.kind === "symlink") {
              await NodeFSP.symlink("base.js", path);
            } else if (value.kind === "bad-meta") {
              await NodeFSP.writeFile(
                path,
                `const NAME = "${value.name}";\nexport const meta = { name: NAME, description: "x" }\nreturn 1\n`,
                "utf8",
              );
            } else {
              await NodeFSP.writeFile(
                path,
                `export const meta = { name: "${value.name}", description: "${value.name} command" }\nreturn "${value.name}"\n`,
                "utf8",
              );
            }
          }
          const locations: ReadonlyArray<SavedWorkflowLocation> = [{ directory, scope: "project" }];
          const listed = await listSavedWorkflows(locations);
          // Bad meta never enters the menu; every visible entry must be runnable.
          expect(
            listed.every(
              (value) =>
                value.name === "base" ||
                entries.some(
                  (entryValue) => entryValue.name === value.name && entryValue.kind !== "bad-meta",
                ),
            ),
          ).toBe(true);
          for (const value of listed) {
            const loaded = await loadSavedWorkflow({ name: value.name, locations });
            expect(loaded.scope).toBe(value.scope);
            expect(await NodeFSP.realpath(loaded.path)).toBe(await NodeFSP.realpath(value.path));
          }
        });
      },
    ),
    { numRuns: 30 },
  );
});

it("does not reuse a directory listing across containment roots", async () => {
  await withTemp(async (root) => {
    const project = NodePath.join(root, "project");
    const workflows = NodePath.join(project, ".claude", "workflows");
    await NodeFSP.mkdir(workflows, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(workflows, "deploy.js"),
      `export const meta = { name: "deploy", description: "deploy" }\nreturn 1\n`,
      "utf8",
    );
    const contained: SavedWorkflowLocation = {
      directory: workflows,
      scope: "project",
      containRoot: project,
    };
    // 首次调用把「目录在根内」的结果写入缓存。
    expect((await listSavedWorkflows([contained])).map((entry) => entry.name)).toEqual(["deploy"]);
    // 同一目录换成一个不包含它的根（例如另一个工作树），必须重新判定而不是复用缓存。
    const escaped: SavedWorkflowLocation = {
      directory: workflows,
      scope: "project",
      containRoot: NodePath.join(root, "elsewhere"),
    };
    await NodeFSP.mkdir(escaped.containRoot!, { recursive: true });
    expect(await listSavedWorkflows([escaped])).toEqual([]);
    await expect(loadSavedWorkflow({ name: "deploy", locations: [escaped] })).rejects.toMatchObject(
      { reason: "not-found" },
    );
  });
});

type EntryKind =
  | "absent"
  | "script"
  | "alias"
  | "escape"
  | "broken"
  | "dir"
  | "bad-meta"
  | "bad-meta-alias"
  | "oversized"
  | "oversized-alias";

const ENTRY_KINDS: ReadonlyArray<EntryKind> = [
  "absent",
  "script",
  "alias",
  "escape",
  "broken",
  "dir",
  "bad-meta",
  "bad-meta-alias",
  "oversized",
  "oversized-alias",
];
const VALID_ENTRY_KINDS: ReadonlySet<EntryKind> = new Set(["script", "alias"]);

const validScript = (location: "project" | "personal") =>
  `export const meta = { name: "valid", description: "${location} command" }\nreturn "${location}"\n`;
const badMetaScript = `const NAME = "computed";\nexport const meta = { name: NAME, description: "computed" }\nreturn 1\n`;
/** 超过 524288 字节上限的最小文件；只写入一次，各用例用硬链接复用。 */
const OVERSIZED_BYTES = 524_289;

async function placeEntry(input: {
  readonly directory: string;
  readonly name: string;
  readonly kind: EntryKind;
  readonly scope: "project" | "personal";
  readonly outsideFile: string;
}): Promise<void> {
  if (input.kind === "absent") return;
  const path = NodePath.join(input.directory, `${input.name}.js`);
  switch (input.kind) {
    case "script":
      await NodeFSP.writeFile(path, validScript(input.scope), "utf8");
      return;
    case "alias":
      await NodeFSP.symlink("base.js", path);
      return;
    case "escape":
      await NodeFSP.symlink(input.outsideFile, path);
      return;
    case "broken":
      await NodeFSP.symlink("missing.js", path);
      return;
    case "dir":
      await NodeFSP.symlink("nested", path);
      return;
    case "bad-meta":
      await NodeFSP.writeFile(path, badMetaScript, "utf8");
      return;
    case "bad-meta-alias":
      await NodeFSP.symlink("bad-base.js", path);
      return;
    case "oversized":
      await NodeFSP.link(NodePath.join(input.directory, "oversized-base.js"), path);
      return;
    case "oversized-alias":
      await NodeFSP.symlink("oversized-base.js", path);
      return;
  }
}

it("∀ project/personal layouts: listed commands load the same scope and real file, and invalid project entries never shadow a personal command", async () => {
  await withTemp(async (root) => {
    const outsideFile = NodePath.join(root, "outside.js");
    await NodeFSP.writeFile(
      outsideFile,
      `export const meta = { name: "outside", description: "outside" }\nreturn "outside"\n`,
      "utf8",
    );
    const oversizedSource = NodePath.join(root, "oversized-source.js");
    await NodeFSP.writeFile(oversizedSource, "x".repeat(OVERSIZED_BYTES), "utf8");
    const nestedDir = NodePath.join(root, "nested-target");
    await NodeFSP.mkdir(nestedDir, { recursive: true });

    const layout = fc.record({
      name: fc.constantFrom("deploy", "ship", "audit"),
      project: fc.constantFrom<EntryKind>(...ENTRY_KINDS),
      personal: fc.constantFrom<EntryKind>(...ENTRY_KINDS),
    });

    let caseIndex = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(layout, { selector: (value) => value.name, minLength: 1, maxLength: 3 }),
        async (entries) => {
          caseIndex += 1;
          const caseRoot = NodePath.join(root, "cases", String(caseIndex));
          const projectRoot = NodePath.join(caseRoot, "project");
          const projectDirectory = NodePath.join(projectRoot, ".claude", "workflows");
          const personalDirectory = NodePath.join(caseRoot, "personal", "dynamic-workflows");
          try {
            for (const directory of [projectDirectory, personalDirectory]) {
              await NodeFSP.mkdir(directory, { recursive: true });
              await NodeFSP.mkdir(NodePath.join(directory, "nested"), { recursive: true });
              await NodeFSP.writeFile(
                NodePath.join(directory, "base.js"),
                `export const meta = { name: "base", description: "base" }\nreturn "${directory === projectDirectory ? "project" : "personal"}-base"\n`,
                "utf8",
              );
              await NodeFSP.writeFile(
                NodePath.join(directory, "bad-base.js"),
                badMetaScript,
                "utf8",
              );
              await NodeFSP.link(oversizedSource, NodePath.join(directory, "oversized-base.js"));
            }
            for (const entry of entries) {
              await placeEntry({
                directory: projectDirectory,
                name: entry.name,
                kind: entry.project,
                scope: "project",
                outsideFile,
              });
              await placeEntry({
                directory: personalDirectory,
                name: entry.name,
                kind: entry.personal,
                scope: "personal",
                outsideFile,
              });
            }
            const locations: ReadonlyArray<SavedWorkflowLocation> = [
              { directory: projectDirectory, scope: "project", containRoot: projectRoot },
              { directory: personalDirectory, scope: "personal" },
            ];
            const listed = await listSavedWorkflows(locations);
            const byName = new Map(listed.map((entry) => [entry.name, entry]));

            // 不变量一：列表里的每一项都能按同一个 scope 与同一个真实文件加载。
            for (const entry of listed) {
              const loaded = await loadSavedWorkflow({ name: entry.name, locations });
              expect(loaded.scope).toBe(entry.scope);
              expect(await NodeFSP.realpath(loaded.path)).toBe(await NodeFSP.realpath(entry.path));
            }

            for (const entry of entries) {
              const projectValid = VALID_ENTRY_KINDS.has(entry.project);
              const personalValid = VALID_ENTRY_KINDS.has(entry.personal);
              if (projectValid) {
                // 合法项目条目（包括目录内别名）优先于个人同名脚本。
                expect(byName.get(entry.name)?.scope).toBe("project");
                const loaded = await loadSavedWorkflow({ name: entry.name, locations });
                expect(loaded.scope).toBe("project");
                expect(loaded.source).toContain("project");
                continue;
              }
              if (personalValid) {
                // 无效项目条目（越界/断链/目录/坏 meta/超限）绝不遮蔽个人同名脚本。
                expect(byName.get(entry.name)?.scope).toBe("personal");
                const loaded = await loadSavedWorkflow({ name: entry.name, locations });
                expect(loaded.scope).toBe("personal");
                expect(loaded.source).toContain("personal");
                continue;
              }
              // 两边都不可用：列表不展示，按名加载也不会假装成功。
              expect(byName.has(entry.name)).toBe(false);
              await expect(
                loadSavedWorkflow({ name: entry.name, locations }),
              ).rejects.toMatchObject({ name: "SavedWorkflowError" });
            }
          } finally {
            await NodeFSP.rm(caseRoot, { recursive: true, force: true });
          }
        },
      ),
      { numRuns: 24 },
    );
  });
});

const WINDOWS_INVALID_NAME = fc.oneof(
  fc
    .tuple(SAFE_FRAGMENT, fc.constantFrom(...'<>:"|?*'), SAFE_FRAGMENT)
    .map(([a, c, b]) => `${a}${c}${b}`),
  fc.constantFrom("CON", "PRN", "AUX", "NUL", "COM1", "com9", "LPT1", "lpt9", "CON.txt", "nul.md"),
  fc.tuple(SAFE_FRAGMENT, fc.constantFrom(".", " ", "\t")).map(([a, c]) => `${a}${c}`),
);

it("rejects Windows-illegal characters, reserved device names and trailing dots/spaces", async () => {
  await withTemp(async (root) => {
    const directory = NodePath.join(root, "workflows");
    await NodeFSP.mkdir(directory, { recursive: true });
    await fc.assert(
      fc.asyncProperty(WINDOWS_INVALID_NAME, async (name) => {
        await expect(
          saveWorkflowScript({ name, source: SCRIPT, scope: "personal", directory }),
          `save ${JSON.stringify(name)}`,
        ).rejects.toMatchObject({ reason: "invalid-name" });
      }),
      { numRuns: 80 },
    );
  });
});

it("sanitizes arbitrary meta names into names Windows can create", () => {
  const sanitized = fc.string({ maxLength: 60 }).map((name) => sanitizeSavedWorkflowName(name));
  fc.assert(
    fc.property(sanitized, fc.oneof(fc.constant(0), fc.constant(1)), (name, branch) => {
      expect(name.length).toBeGreaterThan(0);
      expect(name.endsWith(".")).toBe(false);
      expect(name.endsWith(" ")).toBe(false);
      if (branch === 0) {
        expect(/[<>:"|?*\u0000-\u001f]/u.test(name)).toBe(false);
      } else {
        expect(/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name)).toBe(false);
      }
    }),
    { numRuns: 150 },
  );
});

it("serializes concurrent saves of the same name and never overwrites silently", async () => {
  await withTemp(async (root) => {
    const directory = NodePath.join(root, "commands");
    await NodeFSP.mkdir(directory, { recursive: true });
    const sources = Array.from(
      { length: 8 },
      (_, index) =>
        `export const meta = { name: "same", description: "v${index}" }\nreturn ${index}\n`,
    );
    const results = await Promise.allSettled(
      sources.map((source) =>
        saveWorkflowScript({ name: "same", source, scope: "personal", directory }),
      ),
    );
    const winners = results
      .map((result, index) => (result.status === "fulfilled" ? index : -1))
      .filter((index) => index >= 0);
    expect(winners).toHaveLength(1);
    const rejected = results.filter((result) => result.status === "rejected");
    expect(rejected).toHaveLength(sources.length - 1);
    for (const result of rejected) {
      expect(result.status === "rejected" ? result.reason : undefined).toMatchObject({
        reason: "invalid-name",
      });
    }
    const winner = winners[0] as number;
    expect(await NodeFSP.readFile(NodePath.join(directory, "same.js"), "utf8")).toBe(
      sources[winner],
    );
    expect(await NodeFSP.readdir(directory)).toEqual(["same.js"]);
  });
});

it("locks case variants together and leaves no temp files behind", async () => {
  await withTemp(async (root) => {
    const directory = NodePath.join(root, "commands");
    await NodeFSP.mkdir(directory, { recursive: true });
    const upper = `export const meta = { name: "Deploy", description: "upper" }\nreturn "upper"\n`;
    const lower = `export const meta = { name: "deploy", description: "lower" }\nreturn "lower"\n`;
    const results = await Promise.allSettled([
      saveWorkflowScript({ name: "Deploy", source: upper, scope: "project", directory }),
      saveWorkflowScript({ name: "deploy", source: lower, scope: "project", directory }),
    ]);
    const fulfilled = results.flatMap((result, index) =>
      result.status === "fulfilled" ? [{ index, result }] : [],
    );
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    if (fulfilled.length === 1) {
      const only = fulfilled[0];
      expect(only).toBeDefined();
      const source = only?.index === 0 ? upper : lower;
      const savedPath = only?.result.status === "fulfilled" ? only.result.value.path : "";
      expect(await NodeFSP.readFile(savedPath, "utf8")).toBe(source);
      const refusal = results.find((result) => result.status === "rejected");
      expect(refusal?.status === "rejected" ? refusal.reason : undefined).toMatchObject({
        reason: "invalid-name",
      });
    } else {
      for (const entry of fulfilled) {
        const source = entry.index === 0 ? upper : lower;
        const expectedName = entry.index === 0 ? "Deploy.js" : "deploy.js";
        expect(entry.result.status === "fulfilled" ? entry.result.value.path : "").toBe(
          NodePath.join(directory, expectedName),
        );
        expect(await NodeFSP.readFile(NodePath.join(directory, expectedName), "utf8")).toBe(source);
      }
    }
    const entries = await NodeFSP.readdir(directory);
    expect(entries.every((name) => name.endsWith(".js"))).toBe(true);
    expect(entries.some((name) => name.startsWith("."))).toBe(false);
  });
});
