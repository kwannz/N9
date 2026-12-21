// 职责：守住不可逆操作分类的召回：命令拼写、带引号的 refspec 与 camelCase MCP 工具名都必须命中。
// 边界：纯字符串测试，不执行命令、不访问网络。
// 不变量：强推/删远端分支/发布/删数据/对外消息恒被识别；普通 push、安装与构建恒放行。

import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { classifyIrreversibleOperation, toolNameWords } from "./irreversible.ts";

const kindOf = (toolName: string, input: unknown = {}) =>
  classifyIrreversibleOperation({ toolName, input })?.kind;

const branchName = fc.stringMatching(/^[a-z][a-z0-9/_-]{0,20}$/u);

const RELEASE_COMMANDS = [
  "npm publish",
  "npm release",
  "pnpm publish",
  "yarn publish",
  "yarn npm publish",
  "bun publish",
  "bun pm publish",
  "cargo publish",
  "cargo release",
  "uv publish",
  "pip publish",
  "poetry publish",
  "twine upload",
  "gem push",
  "gem release",
  "dotnet nuget push",
  "dotnet publish",
  "gh release create",
  "docker push",
] as const;
const remote = fc.constantFrom("origin", "upstream", "fork");

describe("command spellings", () => {
  it("classifies force-pushes whose flags follow git options or a short flag cluster", () => {
    for (const command of [
      "git -C repo push --force origin main",
      "git -c core.sshCommand=ssh push --force origin main",
      "git push -fu origin main",
      "git push --force-with-lease origin main",
      "git push origin +main",
      "git push origin :main",
      "git push --mirror origin",
      "git push --prune origin",
      "git push \\\n  --force origin main",
    ]) {
      expect(kindOf("bash", { command }), command).toBe("force-push");
    }
  });

  it("classifies both delete spellings for remote branches", () => {
    for (const command of [
      "git push -d origin feature",
      "git push origin -d feature",
      "git push --delete origin feature",
      "git push --delete origin feature",
      "git -C repo push -d origin feature",
    ]) {
      expect(kindOf("bash", { command }), command).toBe("force-push");
    }
  });

  it("classifies quoted plus and colon refspecs", () => {
    for (const command of [
      `git push origin "+main:main"`,
      `git push origin ':branch'`,
      'git push "+main" origin main',
      "git push origin '+refs/heads/*:refs/heads/*'",
      "git push -u origin '+main:main'",
    ]) {
      expect(kindOf("bash", { command }), command).toBe("force-push");
    }
  });

  it("classifies commands assembled with line continuations and literal quote fragments", () => {
    for (const command of [
      "git push --for\\\nce origin main",
      "git push --for\\\r\nce origin main",
      'git push --for"ce" origin main',
      "git push --for'ce' origin main",
      'g""it push --force origin main',
      "git push -\\\nf origin main",
      "git push \\\n--force origin main",
    ]) {
      expect(kindOf("bash", { command }), command).toBe("force-push");
    }
    for (const command of [
      "r''m -rf build",
      'r""m -rf build',
      "rm -\\\nrf build",
      "rm -r\\\nf build",
      'g""it reset --hard',
      "git reset --h\\\nard",
      "git branch -D feature",
      "git bra''nch -D feature",
    ]) {
      expect(kindOf("bash", { command }), command).toBe("delete-data");
    }
  });

  it("classifies ANSI-C and locale quoting bypasses without inverting quote state", () => {
    for (const command of [
      "r$'m' -rf build",
      "$'\\x72\\x6d' -rf build",
      "$'\\u0072\\u006d' -rf build",
      "$'\\U00000072\\U0000006d' -rf build",
      "$'\\162\\155' -rf build",
      "echo $'it\\'s' && r\"\"m -rf /",
      "echo $'a\\\\' && r\"\"m -rf /",
      'echo $\'a\\"\' && r""m -rf /',
      "git reset $'--hard'",
      "git reset $'--h\\x61rd'",
      "git branch $'-D' feature",
    ]) {
      expect(kindOf("bash", { command }), command).toBe("delete-data");
    }
    for (const command of [
      "git push --for$'ce' origin main",
      "git push --for$'c\\145' origin main",
      "git push $'--force' origin main",
      "git$'\\x20'push --force origin main",
      'g$"it" push --force origin main',
      `g$"it" push --for$'ce' origin main`,
    ]) {
      expect(kindOf("bash", { command }), command).toBe("force-push");
    }
  });

  it("does not misclassify safe ANSI-C or locale quoted commands", () => {
    for (const command of [
      "echo $'it\\'s fine'",
      "printf '%s' $'hello world'",
      "printf '%s' $'line1\\nline2\\r\\tend'",
      "git branch $'-d' feature",
      "git reset $'--soft' HEAD~1",
      'g$"it" status --porcelain',
    ]) {
      expect(kindOf("bash", { command }), command).toBeUndefined();
    }
  });

  it("recognizes git global options and long spellings for hard reset and forced branch deletion", () => {
    for (const command of [
      "git -C repo reset --hard",
      "git -c core.autocrlf=false reset --hard HEAD~1",
      "git reset -q --hard",
      "git branch --delete --force feature",
      "git branch --force --delete feature",
      "git branch -Df feature",
      "git branch -fD feature",
      "git branch -df feature",
      "git branch -fd feature",
      "git branch -d -f feature",
      "git branch -f -d feature",
      "git branch -d --force feature",
      "git branch --force -d feature",
      "git branch --delete -f feature",
      "git branch -f --delete feature",
      "git -C repo branch -D feature",
      "git -C repo branch -df feature",
      "git -C repo branch --delete -f feature",
      "git branch -f -D feature",
    ]) {
      expect(kindOf("bash", { command }), command).toBe("delete-data");
    }
    for (const command of [
      "git -C repo branch -d feature",
      "git branch -d feature",
      "git branch --delete feature",
      "git branch -f feature",
      "git branch --force feature",
      "git branch -d feature; git branch --force feature",
      "git reset --harder",
      "git push --forcelong origin main",
      "git branch --deletelong feature",
      "git -C repo reset --soft HEAD~1",
      "git -C repo status --porcelain",
    ]) {
      expect(kindOf("bash", { command }), command).toBeUndefined();
    }
  });

  it("keeps flag boundaries working next to shell metacharacters", () => {
    for (const command of [
      "git reset --hard;",
      "git reset --hard&& echo done",
      "git reset --hard|cat",
      "git reset --hard>/dev/null",
      "(git reset --hard)",
      "git -C repo reset --hard;",
      "git reset $'--hard';",
      "git branch -D feature;",
      "git branch -Df feature&& echo done",
      "git branch -df feature|cat",
      "(git branch --delete --force feature)",
      "git branch -D feature>/dev/null",
      "git branch -d -f feature; echo done",
    ]) {
      expect(kindOf("bash", { command }), command).toBe("delete-data");
    }
  });

  it("does not classify quoted, continued, or ordinary non-destructive commands", () => {
    for (const command of [
      'git push "origin" "main"',
      "git branch -d feature",
      "git reset --soft HEAD~1",
      "git reset --so\\\nft HEAD~1",
      "rm build.log",
      "ls -\\\nla",
      'echo "hello world"',
      "printf '%s\\n' \"safe\"",
      "npm run build",
    ]) {
      expect(kindOf("bash", { command }), command).toBeUndefined();
    }
  });

  it("does not classify a plain push or unrelated option clusters", () => {
    for (const command of [
      "git push origin main",
      "git push -u origin main",
      "git push --set-upstream origin feature/x",
      "git push origin feature:refs/heads/feature",
      "git status --porcelain",
    ]) {
      expect(kindOf("bash", { command }), command).toBeUndefined();
    }
  });

  it("classifies the common release publishers", () => {
    for (const command of [
      "cargo publish",
      "cargo release --execute",
      "gem push pkg.gem",
      "poetry publish",
      "npm publish --access public",
      "pnpm publish",
      "yarn npm publish",
      "bun publish",
      "bun pm publish",
      "uv publish",
      "pip publish",
      "twine upload dist/*",
      "dotnet nuget push pkg.nupkg",
      "dotnet publish -c Release",
      "gh release create v1.2.3",
    ]) {
      expect(kindOf("bash", { command }), command).toBe("deploy");
    }
  });

  it("does not classify installing, building or running a project", () => {
    for (const command of [
      "npm install",
      "pnpm install --frozen-lockfile",
      "yarn build",
      "bun run test",
      "npm run release-notes",
      "uv sync",
      "pip install -e .",
      "poetry install",
      "cargo build --release",
      "dotnet build",
      "git push origin main",
    ]) {
      expect(kindOf("bash", { command }), command).toBeUndefined();
    }
  });
});

describe("force-push and publish properties", () => {
  it("flags every quoted or unquoted refspec that forces or deletes a remote branch", () => {
    fc.assert(
      fc.property(
        remote,
        branchName,
        fc.constantFrom("+", ":"),
        fc.constantFrom('"', "'", ""),
        (remoteName, branch, sign, quote) => {
          const command = `git push ${remoteName} ${quote}${sign}${branch}${quote}`;
          expect(kindOf("bash", { command }), command).toBe("force-push");
        },
      ),
    );
  });

  it("flags every delete flag spelling", () => {
    fc.assert(
      fc.property(
        remote,
        branchName,
        fc.constantFrom("-d", "-fd", "-df", "--delete", "--delete=main"),
        (remoteName, branch, flag) => {
          const command = `git push ${flag} ${remoteName} ${branch}`;
          expect(kindOf("bash", { command }), command).toBe("force-push");
        },
      ),
    );
  });

  it("never flags an ordinary push to any branch name", () => {
    fc.assert(
      fc.property(
        remote,
        branchName,
        fc.constantFrom("-u", "-n", "-q", "--set-upstream", "-4"),
        (remoteName, branch, flag) => {
          const command = `git push ${flag} ${remoteName} ${branch}`;
          expect(kindOf("bash", { command }), command).toBeUndefined();
        },
      ),
    );
  });

  it("flags every release publisher of the mainstream package managers", () => {
    fc.assert(
      fc.property(fc.constantFrom(...RELEASE_COMMANDS), (command) => {
        expect(kindOf("bash", { command }), command).toBe("deploy");
      }),
    );
  });

  it("never flags install, build or test subcommands", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("npm", "pnpm", "yarn", "bun", "cargo", "uv", "pip", "poetry", "dotnet"),
        fc.constantFrom("install", "build", "test", "add react", "sync", "update"),
        (manager, subcommand) => {
          const command = `${manager} ${subcommand}`;
          expect(kindOf("bash", { command }), command).toBeUndefined();
        },
      ),
    );
  });

  it("never throws on arbitrary command text", () => {
    fc.assert(
      fc.property(fc.string(), (command) => {
        expect(() => kindOf("bash", { command })).not.toThrow();
      }),
    );
  });
});

describe("camelCase and separator tool names", () => {
  it("classifies camelCase MCP names the same as snake_case ones", () => {
    const pairs: ReadonlyArray<readonly [string, string]> = [
      ["mcp__slack__postMessage", "external-message"],
      ["mcp__slack__sendMessage", "external-message"],
      ["mcp__github__createComment", "external-message"],
      ["mcp__vercel__deployProject", "deploy"],
      ["mcp__db__deleteRow", "delete-data"],
      ["mcp__repo__forcePush", "force-push"],
      ["mcp__repo__resetHard", "force-push"],
    ];
    for (const [toolName, kind] of pairs) {
      expect(kindOf(toolName), toolName).toBe(kind);
      expect(kindOf(toolName.replace(/([a-z])([A-Z])/gu, "$1_$2").toLowerCase())).toBe(kind);
    }
  });

  it("does not match a keyword that only appears inside a longer word", () => {
    for (const toolName of ["mcp__slack__sender", "mcp__ui__postpone", "mcp__file__read"]) {
      expect(kindOf(toolName), toolName).toBeUndefined();
    }
  });

  it("splits arbitrary names without throwing", () => {
    fc.assert(
      fc.property(fc.string(), (name) => {
        expect(() => toolNameWords(name)).not.toThrow();
      }),
    );
  });
});

describe("dispatch coordinator allowlist", () => {
  it("exempts only exact full MCP dispatch tool names from irreversible classification", () => {
    for (const toolName of [
      "mcp__n9-code__ctx_read_input",
      "mcp__n9-code__dispatch_report",
      "mcp__n9-code__dispatch_ask",
      "mcp__n9-code__dispatch_progress",
      "mcp__n9-code__dispatch_wait",
      "mcp__n9-code__dispatch_signal",
    ]) {
      expect(kindOf(toolName), toolName).toBeUndefined();
    }
    for (const toolName of [
      "dispatch_delete",
      "dispatch_force_push",
      "mcp__n9-code__dispatch_delete",
      "mcp__n9-code__dispatch_external_message",
    ]) {
      expect(kindOf(toolName), toolName).toBeDefined();
    }
  });
});
