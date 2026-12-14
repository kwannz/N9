// 职责：内置 deep-research 的能力门控属性测试：驱动名单与 Codex 的 web_search 配置解析。
// 边界：只测 builtin.ts 导出的纯解析与真实 config.toml 读取；不启动脚本、不接触线程服务。
// 不变量：表头里的 web_search 不算关闭；launchArgs 最后一次赋值覆盖 config.toml；未知驱动永不出现。
// oxlint-disable effecttsgo/node-builtin-import -- 测试写临时 CODEX_HOME 的 config.toml
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- 测试拼接临时路径
import * as NodePath from "node:path";

import { assert, it } from "@effect/vitest";
import * as fc from "fast-check";

import {
  codexConfigDisablesWebSearch,
  codexWebSearchDisabled,
  driverSupportsWebSearch,
  launchArgsDisableWebSearch,
  launchArgsWebSearchDisabled,
  readCodexConfigToml,
} from "./builtin.ts";

const TMP_ROOT = NodeOS.tmpdir();

const assignment = fc.record({
  key: fc.constantFrom("web_search", "web_search_modes", "features.web_search", "model"),
  value: fc.constantFrom("disabled", "live", "cached", "indexed"),
  style: fc.constantFrom("space-short", "space-long", "equals-long", "attached-short"),
  quote: fc.constantFrom("none", "double", "single"),
});

it("∀ -c assignments: only the last web_search assignment decides, other keys are ignored", () => {
  fc.assert(
    fc.property(fc.array(assignment, { maxLength: 6 }), (assignments) => {
      const args = assignments
        .map((entry) => {
          const quoted =
            entry.quote === "double"
              ? `"${entry.value}"`
              : entry.quote === "single"
                ? `'${entry.value}'`
                : entry.value;
          const body = `${entry.key}=${quoted}`;
          return entry.style === "space-short"
            ? `-c ${body}`
            : entry.style === "space-long"
              ? `--config ${body}`
              : entry.style === "equals-long"
                ? `--config=${body}`
                : `-c${body}`;
        })
        .join(" ");
      const expected = assignments.reduce(
        (disabled, entry) => (entry.key === "web_search" ? entry.value === "disabled" : disabled),
        false,
      );
      assert.strictEqual(launchArgsWebSearchDisabled(args) ?? false, expected, args);
      assert.strictEqual(launchArgsDisableWebSearch(args), expected, args);
    }),
    { numRuns: 200 },
  );
});

it("∀ top-level assignments: a disabled web_search only counts outside a table header", () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          table: fc.constantFrom("", "[features]", "[tools]"),
          value: fc.constantFrom("disabled", "cached", "indexed", "live", "false", "true"),
          quoted: fc.boolean(),
          comment: fc.constantFrom("", " # a comment", " # web_search = disabled"),
        }),
        { maxLength: 6 },
      ),
      (lines) => {
        let table = "";
        let expected = false;
        const source = lines
          .map((line) => {
            if (line.table !== "") {
              table = line.table;
              return line.table;
            }
            const value = line.quoted ? `"${line.value}"` : line.value;
            // 表头之后的同名键属于别的设置；只有顶层赋值影响 Codex，最后一个顶层值生效。
            if (table === "") {
              expected =
                value === '"disabled"' ||
                value === '"false"' ||
                value === "disabled" ||
                value === "false";
            }
            return `web_search = ${value}${line.comment}`;
          })
          .join("\n");
        assert.strictEqual(codexConfigDisablesWebSearch(source), expected, source);
      },
    ),
    { numRuns: 200 },
  );
});

it("∀ drivers: only the evidenced set is admitted, and Codex honours launchArgs", () => {
  fc.assert(
    fc.property(
      fc.constantFrom(
        "codex",
        "claudeAgent",
        "claude",
        "acpRegistry",
        "opencode",
        "antigravity",
        "muse",
        "pi",
        "cursor",
        "unknown",
      ),
      fc.constantFrom("", '-c web_search="disabled"', "--config web_search=disabled"),
      (driver, launchArgs) => {
        // A home with no config.toml keeps the property independent of the developer's Codex setup.
        const admitted = driverSupportsWebSearch(driver, {
          launchArgs,
          homePath: `/nonexistent-codex-home-${process.pid}`,
        });
        const inSet = [
          "codex",
          "claudeAgent",
          "claude",
          "opencode",
          "antigravity",
          "muse",
        ].includes(driver);
        const disabled = launchArgs.includes("disabled");
        // acpRegistry only qualifies through its Claude-specific config (covered below).
        const expected =
          driver === "acpRegistry" ? false : inSet && !(driver === "codex" && disabled);
        assert.strictEqual(admitted, expected, driver);
      },
    ),
    { numRuns: 200 },
  );
});

it("admits only Claude Code's ACP wrapper, never another registry agent", () => {
  assert.isTrue(driverSupportsWebSearch("acpRegistry", { agentId: "claude-acp" }));
  assert.isTrue(
    driverSupportsWebSearch("acpRegistry", {
      source: "local",
      commandPath: "/opt/bin/claude-agent-acp",
    }),
  );
  assert.isTrue(
    driverSupportsWebSearch("acpRegistry", {
      source: "local",
      commandPath: "C:\\\\tools\\\\claude-agent-acp.exe",
    }),
  );
  assert.isFalse(driverSupportsWebSearch("acpRegistry", { agentId: "codex-acp" }));
  assert.isFalse(
    driverSupportsWebSearch("acpRegistry", { source: "local", commandPath: "/opt/bin/other" }),
  );
  assert.isFalse(driverSupportsWebSearch("acpRegistry", undefined));

  // ∀ registry/local configs: the gate agrees with the Claude ACP wrapper predicate.
  fc.assert(
    fc.property(
      fc.record({
        source: fc.constantFrom("registry", "local"),
        agentId: fc.constantFrom("claude-acp", "codex-acp", "devin", ""),
        commandPath: fc.constantFrom(
          "/opt/bin/claude-agent-acp",
          "/opt/bin/claude-agent-acp.exe",
          "claude-agent-acp.cmd",
          "/opt/bin/codex-acp",
          "",
        ),
      }),
      (config) => {
        const expected =
          config.source === "local"
            ? /^claude-agent-acp(?:\.exe|\.cmd)?$/iu.test(
                config.commandPath.split(/[\\/]/u).pop() ?? "",
              )
            : config.agentId === "claude-acp";
        assert.strictEqual(driverSupportsWebSearch("acpRegistry", config), expected);
      },
    ),
    { numRuns: 200 },
  );
});

it("reads CODEX_HOME/config.toml through the instance homePath, and survives a missing file", async () => {
  const home = await NodeFSP.mkdtemp(NodePath.join(TMP_ROOT, "dw-codex-builtin-"));
  try {
    const configPath = NodePath.join(home, "config.toml");
    await NodeFSP.writeFile(configPath, 'web_search = "disabled"\n', "utf8");
    assert.strictEqual(readCodexConfigToml(home), 'web_search = "disabled"\n');
    assert.strictEqual(codexWebSearchDisabled({ homePath: home }), true);
    assert.isFalse(driverSupportsWebSearch("codex", { homePath: home }));

    await NodeFSP.writeFile(configPath, 'web_search = "live"\n', "utf8");
    assert.isFalse(codexWebSearchDisabled({ homePath: home }));
    assert.isTrue(driverSupportsWebSearch("codex", { homePath: home }));

    // launchArgs override the file in both directions.
    assert.isTrue(
      codexWebSearchDisabled({ homePath: home, launchArgs: '-c web_search="disabled"' }),
    );
    await NodeFSP.writeFile(configPath, 'web_search = "disabled"\n', "utf8");
    assert.isFalse(codexWebSearchDisabled({ homePath: home, launchArgs: "-c web_search=live" }));

    await NodeFSP.rm(configPath);
    assert.isUndefined(readCodexConfigToml(home));
    assert.isFalse(codexWebSearchDisabled({ homePath: home }));
    assert.isTrue(driverSupportsWebSearch("claudeAgent", { homePath: home }));
  } finally {
    await NodeFSP.rm(home, { recursive: true, force: true });
  }
});
