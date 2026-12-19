// 职责：断言旧全局 admin 徽标与目录引导文案已彻底清理。
// oxlint-disable effecttsgo/node-builtin-import -- test reads local web sources to assert residue removal.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const repoRoot = NodePath.resolve(import.meta.dirname, "../../../../..");
const webRoot = NodePath.join(repoRoot, "apps/web");

const LEGACY_COPY_KEYS = ["483f5bc160aa9d93", "95b0b1feb95a45cd"];
const ADMIN_KEYS = ["3ee88d679d952748", "70ff09e025401e1c", "83d5f21bd2e8f44a"];

describe("bot admin UI cutover", () => {
  it("deletes BotAdminBadge.tsx", () => {
    expect(
      NodeFS.existsSync(NodePath.join(webRoot, "src/components/rooms/BotAdminBadge.tsx")),
    ).toBe(false);
  });

  it("has no legacy admin or n9-bots copy in web sources and locales", () => {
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
    for (const source of sources) {
      expect(source).not.toContain(["Bot", "AdminBadge"].join(""));
      expect(source).not.toContain(["bots", "admin"].join("."));
      expect(source).not.toContain(["n9", "bots folder"].join("-"));
    }

    const localeDir = NodePath.join(webRoot, "src/i18n/translations");
    const localeFiles = NodeFS.readdirSync(localeDir).filter((name) => name.endsWith(".json"));
    expect(localeFiles).toHaveLength(12);
    for (const localeFile of localeFiles) {
      const catalog = JSON.parse(
        NodeFS.readFileSync(NodePath.join(localeDir, localeFile), "utf8"),
      ) as Record<string, unknown>;
      for (const key of [...LEGACY_COPY_KEYS, ...ADMIN_KEYS]) {
        expect(catalog).not.toHaveProperty(key);
      }
      expect(JSON.stringify(catalog)).not.toContain("n9-bots");
    }
  });
});
