// 职责：以属性测试固化“添加项目 → SSH 主机”行生成的不变量，并给出非空 witness 用例防止假绿。
// 边界：只测纯函数 CommandPaletteSshHosts.logic，不触达 desktop bridge。
// 不变量：已保存环境恰好一次、key 唯一、已保存主机不重复成发现行、手动行与已列主机不重名。
import { describe, expect, it } from "vite-plus/test";
import * as fc from "fast-check";
import {
  EnvironmentId,
  type DesktopDiscoveredSshHost,
  type DesktopSshEnvironmentTarget,
} from "@n9tools/contracts";

import { formatDesktopSshTarget } from "./settings/EnvironmentRow";
import {
  buildAddProjectSshHostChoices,
  parseSshHostQuery,
  type SavedSshEnvironment,
} from "./CommandPaletteSshHosts.logic";

const name = fc.constantFrom("prod", "dev", "box", "10.0.0.1", "db.example.com");
const target: fc.Arbitrary<DesktopSshEnvironmentTarget> = fc.record({
  alias: name,
  hostname: name,
  username: fc.constantFrom(null, "root", "ubuntu"),
  port: fc.constantFrom(null, 22, 2222),
});
const host: fc.Arbitrary<DesktopDiscoveredSshHost> = fc
  .tuple(target, fc.constantFrom("ssh-config" as const, "known-hosts" as const))
  .map(([t, source]) => ({ ...t, source }));
const saved: fc.Arbitrary<ReadonlyArray<SavedSshEnvironment>> = fc
  .uniqueArray(fc.constantFrom("e1", "e2", "e3"), { maxLength: 3 })
  .chain((ids) =>
    fc.tuple(...ids.map((id) => target.map((t) => ({ id, t })))).map((rows) =>
      rows.map(({ id, t }) => ({
        environmentId: EnvironmentId.make(id),
        label: `env ${id}`,
        target: t,
      })),
    ),
  );

describe("buildAddProjectSshHostChoices", () => {
  it("lists every saved environment once, with unique keys and no shadowed or duplicate manual row", () => {
    fc.assert(
      fc.property(
        fc.array(host, { maxLength: 8 }),
        saved,
        fc.option(target, { nil: null }),
        (hosts, savedEnvironments, manualTarget) => {
          const { hosts: rows, manual } = buildAddProjectSshHostChoices({
            hosts,
            savedEnvironments,
            manualTarget,
            formatAddress: formatDesktopSshTarget,
          });
          const keys = rows.map((row) => row.key);
          expect(new Set(keys).size).toBe(keys.length);
          for (const env of savedEnvironments) {
            const matches = rows.filter(
              (row) =>
                row.kind === "environment" && row.environment.environmentId === env.environmentId,
            );
            expect(matches).toHaveLength(1);
          }
          const savedAliases = new Set(savedEnvironments.map((env) => env.target.alias));
          for (const row of rows) {
            if (row.kind === "discovered") expect(savedAliases.has(row.host.alias)).toBe(false);
          }
          if (manual !== null) {
            expect(manualTarget).not.toBeNull();
            expect(rows.some((row) => row.address === manual.address)).toBe(false);
          }
          // Never a dead end: a hidden typed host is one a listed row shows under the same text.
          if (manualTarget !== null && manual === null) {
            const typed = formatDesktopSshTarget(manualTarget);
            expect(rows.some((row) => row.label === typed || row.address === typed)).toBe(true);
          }
        },
      ),
    );
  });

  it("maps a configured host onto its saved environment and offers a typed new host (witness)", () => {
    const prod: DesktopSshEnvironmentTarget = {
      alias: "prod",
      hostname: "10.0.0.1",
      username: "root",
      port: null,
    };
    const result = buildAddProjectSshHostChoices({
      hosts: [
        { ...prod, source: "ssh-config" },
        { alias: "dev", hostname: "dev", username: null, port: null, source: "ssh-config" },
      ],
      savedEnvironments: [{ environmentId: EnvironmentId.make("e1"), label: "Prod", target: prod }],
      manualTarget: parseSshHostQuery("ubuntu@box:2222"),
      formatAddress: formatDesktopSshTarget,
    });
    expect(result.hosts.map((row) => [row.kind, row.label])).toEqual([
      ["environment", "Prod"],
      ["discovered", "dev"],
    ]);
    expect(result.manual).toMatchObject({ kind: "manual", address: "ubuntu@box:2222" });
    expect(
      buildAddProjectSshHostChoices({
        hosts: [],
        savedEnvironments: [],
        manualTarget: parseSshHostQuery("dev"),
        formatAddress: formatDesktopSshTarget,
      }).manual,
    ).toMatchObject({ address: "dev" });
  });

  it("offers user@host:port when only the bare host is in known_hosts (witness)", () => {
    const result = buildAddProjectSshHostChoices({
      hosts: [
        {
          alias: "67.209.180.13",
          hostname: "67.209.180.13",
          username: null,
          port: null,
          source: "known-hosts",
        },
      ],
      savedEnvironments: [],
      manualTarget: parseSshHostQuery("root@67.209.180.13:22"),
      formatAddress: formatDesktopSshTarget,
    });
    expect(result.manual).toMatchObject({ kind: "manual", address: "root@67.209.180.13:22" });
  });
});

describe("parseSshHostQuery", () => {
  it.each([
    ["", null],
    ["  ", null],
    ["two words", null],
    ["box:99999", null],
    ["box", { alias: "box", hostname: "box", username: null, port: null }],
    ["me@box:2222", { alias: "box", hostname: "box", username: "me", port: 2222 }],
  ])("parses %j", (query, expected) => {
    expect(parseSshHostQuery(query)).toEqual(expected);
  });
});
