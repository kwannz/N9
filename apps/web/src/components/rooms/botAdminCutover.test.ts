// 职责：断言旧全局 admin 徽标与目录引导文案已彻底清理。
// oxlint-disable effecttsgo/node-builtin-import -- test reads local web sources to assert residue removal.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const repoRoot = NodePath.resolve(import.meta.dirname, "../../../../..");
const webRoot = NodePath.join(repoRoot, "apps/web");

const LEGACY_COPY_KEYS = ["483f5bc160aa9d93", "95b0b1feb95a45cd"];
const ADMIN_KEYS = ["3ee88d679d952748", "70ff09e025401e1c", "83d5f21bd2e8f44a"];

function sourceFiles(root: string): ReadonlyArray<string> {
  const files: Array<string> = [];
  for (const entry of NodeFS.readdirSync(root, { withFileTypes: true })) {
    const path = NodePath.join(root, entry.name);
    if (entry.isDirectory()) files.push(...sourceFiles(path));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) files.push(path);
  }
  return files;
}

function expectNoAdminResidue(source: string): void {
  expect(source).not.toContain(["Bot", "AdminBadge"].join(""));
  expect(source).not.toContain(["bots", "admin"].join("."));
  expect(source).not.toContain(["n9", "bots folder"].join("-"));
}

describe("bot admin UI cutover", () => {
  it("deletes BotAdminBadge.tsx", () => {
    expect(
      NodeFS.existsSync(NodePath.join(webRoot, "src/components/rooms/BotAdminBadge.tsx")),
    ).toBe(false);
  });

  it("has no legacy admin or n9-bots residue across web, mobile, and Nitro sources", () => {
    const roomsDir = NodePath.join(webRoot, "src/components/rooms");
    const sources = [
      ...NodeFS.readdirSync(roomsDir)
        .filter(
          (name) => (name.endsWith(".tsx") || name.endsWith(".ts")) && !name.includes(".test."),
        )
        .map((name) => NodeFS.readFileSync(NodePath.join(roomsDir, name), "utf8")),
      NodeFS.readFileSync(
        NodePath.join(webRoot, "src/components/chat/ThreadN9BotsPanel.tsx"),
        "utf8",
      ),
    ];
    for (const source of sources) expectNoAdminResidue(source);

    for (const app of ["apps/mobile/src", "apps/mobile-nitro/src"]) {
      const root = NodePath.join(repoRoot, app);
      for (const file of sourceFiles(root)) {
        expectNoAdminResidue(NodeFS.readFileSync(file, "utf8"));
      }
    }

    const mobileLocaleDir = NodePath.join(repoRoot, "apps/mobile/src/i18n/translations");
    const mobileLocales = NodeFS.readdirSync(mobileLocaleDir).filter((name) =>
      name.endsWith(".json"),
    );
    expect(mobileLocales).toHaveLength(12);
    for (const localeFile of mobileLocales) {
      const catalog = JSON.parse(
        NodeFS.readFileSync(NodePath.join(mobileLocaleDir, localeFile), "utf8"),
      ) as Record<string, unknown>;
      for (const key of [...LEGACY_COPY_KEYS, ...ADMIN_KEYS]) {
        expect(catalog).not.toHaveProperty(key);
      }
      expect(JSON.stringify(catalog)).not.toContain("n9-bots");
    }
  });
});
