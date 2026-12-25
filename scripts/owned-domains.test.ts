// 职责：阻止上游遗留域名回到仓库；这些域名不归 N9 所有，谁注册谁就能接收指向它们的链接、登录回跳与邮件。
// 边界：只扫描 git 跟踪的文本文件；`.repos` 是只读参考，docs/releases 是已发布的历史说明。
// 不变量：例外必须逐个列出并说明理由；例外文件里已没有旧域名时，也要从清单移除。
// oxlint-disable effecttsgo/node-builtin-import -- a synchronous git call keeps this scan small.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

const UNOWNED = String.raw`(^|[^A-Za-z0-9-])([A-Za-z0-9*-]+\.)*n9\.(codes|chat|gg)|[@/]n9(\.tools|tools\.com)`;
const ALLOWED = new Map([
  ["apps/desktop/gnome-extension/bundle.json", "installed extensions are known by this uuid"],
  ["apps/desktop/gnome-extension/metadata.json", "installed extensions are known by this uuid"],
  ["apps/desktop/src/updates/DesktopUpdates.test.ts", "asserts they are not a default feed"],
  ["apps/marketing/src/lib/seo.test.ts", "asserts the site never names them"],
  ["packages/shared/src/cliRelease.test.ts", "asserts updates never trust them"],
  ["scripts/install.test.ts", "asserts the installers never trust them"],
]);

const filesMatching = (pattern: string, ...paths: ReadonlyArray<string>) => {
  try {
    return NodeChildProcess.execFileSync(
      "git",
      ["grep", "-l", "-I", "-i", "-E", pattern, "--", ...paths],
      {
        cwd: NodeURL.fileURLToPath(new URL("..", import.meta.url)),
        encoding: "utf8",
      },
    )
      .split("\n")
      .filter((file) => file !== "");
  } catch (error) {
    // git grep exits 1 when nothing matches; anything else is a real failure.
    if ((error as { status?: number }).status === 1) return [];
    throw error;
  }
};

describe("domains N9 does not own", () => {
  it("appear only where a listed reason needs them", () => {
    const found = filesMatching(UNOWNED, ".", ":!.repos", ":!docs/releases");
    expect(found.toSorted()).toEqual([...ALLOWED.keys()].toSorted());
  });

  // Upstream's nightly, mobile and relay jobs stay off here because the repository name differs.
  it("leave upstream's release guards in place", () => {
    expect(filesMatching("github.repository == 'pingdotgg/n9code'", ".github/workflows")).toEqual(
      expect.arrayContaining([
        ".github/workflows/deploy-relay.yml",
        ".github/workflows/mobile-eas-production.yml",
        ".github/workflows/mobile-nitro-cd.yml",
        ".github/workflows/release.yml",
      ]),
    );
  });

  it("carry no trace of upstream's company or signing identity", () => {
    const identity = String.raw`ARK85ZXQ4[Z]|N9,? In[c]\b|2261 Marke[t]`;
    expect(filesMatching(identity, ".", ":!.repos", ":!docs/releases")).toEqual([]);
  });
});
