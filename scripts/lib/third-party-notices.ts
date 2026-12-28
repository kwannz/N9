// 职责：保证每个安装包都带着第三方许可声明 THIRD_PARTY_NOTICES.md（MIT 要求声明随副本分发）。
// 边界：仅构建期脚本；命令行安装包放在解压后的顶层目录，桌面包放在应用的 resources 目录。
// 核心不变量：打包完成前逐字比对仓库里的原文，缺失或内容不同即构建失败。
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const THIRD_PARTY_NOTICES = "THIRD_PARTY_NOTICES.md";

export class ThirdPartyNoticesMissingError extends Schema.TaggedError<ThirdPartyNoticesMissingError>()(
  "ThirdPartyNoticesMissingError",
  { directory: Schema.String },
) {
  override get message() {
    return `The package must carry the repository's ${THIRD_PARTY_NOTICES}, unchanged, in ${this.directory}.`;
  }
}

export const requireThirdPartyNotices = Effect.fn("requireThirdPartyNotices")(function* (input: {
  readonly repoRoot: string;
  readonly directory: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const expected = yield* fs.readFileString(path.join(input.repoRoot, THIRD_PARTY_NOTICES));
  const packaged = yield* fs
    .readFileString(path.join(input.directory, THIRD_PARTY_NOTICES))
    .pipe(Effect.orElseSucceed(() => undefined));
  if (packaged !== expected) {
    return yield* new ThirdPartyNoticesMissingError({ directory: input.directory });
  }
});

/** Checks every app electron-builder left unpacked, on any platform; finding none is a failure. */
export const requireDesktopThirdPartyNotices = Effect.fn("requireDesktopThirdPartyNotices")(
  function* (input: { readonly repoRoot: string; readonly stageDistDir: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directories: string[] = [];
    for (const entry of yield* fs.readDirectory(input.stageDistDir)) {
      const outputDir = path.join(input.stageDistDir, entry);
      if (entry.endsWith("-unpacked")) {
        directories.push(path.join(outputDir, "resources"));
      } else if (entry.startsWith("mac")) {
        const apps = yield* fs.readDirectory(outputDir).pipe(Effect.orElseSucceed(() => []));
        for (const app of apps) {
          if (app.endsWith(".app")) {
            directories.push(path.join(outputDir, app, "Contents/Resources"));
          }
        }
      }
    }
    if (directories.length === 0) {
      return yield* new ThirdPartyNoticesMissingError({ directory: input.stageDistDir });
    }
    for (const directory of directories) {
      yield* requireThirdPartyNotices({ repoRoot: input.repoRoot, directory });
    }
  },
);
