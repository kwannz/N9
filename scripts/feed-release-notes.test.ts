// 职责：验证发布脚本写进 latest*.yml 的更新内容，桌面端按原顺序、原文读回。
// 边界：直接用桌面端真实解析函数与仓库 YAML 解析器，不启动 updater。
// 不变量：注意事项类章节不进卡片；清单已有字段不变；没有要点时不写。
import { fromYaml } from "@n9tools/shared/schemaYaml";
import * as Schema from "effect/Schema";
import fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { normalizeDesktopUpdateReleaseNotes } from "../apps/desktop/src/updates/releaseNotes.ts";
import { feedReleaseNotes, withReleaseNotes } from "./feed-release-notes.ts";

const decodeManifest = Schema.decodeUnknownSync(
  fromYaml(Schema.Record(Schema.String, Schema.Unknown)),
);
const manifest =
  "version: 1.2.3\nfiles:\n  - url: a.zip\n    sha512: x==\n    size: 3\npath: a.zip\n";
const shownInApp = (markdown: string) => {
  const notes = feedReleaseNotes(markdown);
  if (notes === null) return [];
  const parsed = decodeManifest(withReleaseNotes(manifest, notes));
  expect(parsed).toMatchObject({ version: "1.2.3", path: "a.zip" });
  return normalizeDesktopUpdateReleaseNotes(parsed.releaseNotes, "1.2.3", "latest").releaseNotes;
};

describe("feed release notes", () => {
  it("shows changes with a bold lead and leaves caveats and nested detail out", () => {
    const [shown] = shownInApp(
      "# N9 1.2.3\n\n## 新增\n\n- **新模型**：在 **设置** 里运行 `n9`。\n  - 细节\n\n## 修复\n\n- **能启动了**。\n\n## 使用前请注意\n\n- 先备份\n",
    );
    expect(shown?.items).toEqual(["**新模型** 在 设置 里运行 n9。", "能启动了。"]);
    expect(shownInApp("# N9\n\n## 尚未充分测试\n\n- 手机\n")).toEqual([]);
  });

  it("∀ bullets: the app reads back every one, in order", () => {
    const word = fc.stringMatching(
      /^[A-Za-z0-9\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5，。“”"':{}%]{0,20}$/u,
    );
    fc.assert(
      fc.property(fc.array(word, { minLength: 1, maxLength: 12 }), (bullets) => {
        const [shown] = shownInApp(`## 修复\n\n${bullets.map((text) => `- ${text}`).join("\n")}\n`);
        expect(shown?.items).toEqual(bullets);
      }),
    );
  });
});
