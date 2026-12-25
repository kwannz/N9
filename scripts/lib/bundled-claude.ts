// 职责：把固定版本的 Claude Code 原样放进安装包：npm 官方平台归档，外加版本与校验和清单。
// 边界：仅构建期脚本；解包与启动器切换在服务端 npmCliInstall，首次启动时离线完成。
// 核心不变量：归档逐字节不改也不解开——打包时的代码签名会改写包内程序，而许可条款禁止修改它；
// 换版时四个平台的 sha512 必须一起更新。
import { BUNDLED_CLAUDE_ARCHIVE, BUNDLED_CLAUDE_MANIFEST } from "@n9tools/shared/vendorCliInstall";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- npm integrity is a base64 SHA-512.
import * as NodeCrypto from "node:crypto";

const CLAUDE_VERSION = "2.1.358";
const CLAUDE_INTEGRITY = {
  "darwin-arm64":
    "sha512-ygAGn2BPSlrr3kACiuPG5P3keIb4MEJaUFVWIdquH2Y+3cTrIwWKCowp1HqBfQi3UUS+q0YCMK0v3LqucM0Q2A==",
  "darwin-x64":
    "sha512-4+KFh39Rxp5rUTftGUZS4abMb0rtfyhvRVd/6NWoktIBsE+lmfMMVMmGipq1NKS+oUIRRyvpqfkBM54PYA9quw==",
  "linux-arm64":
    "sha512-Ygp6cwBQruDgABJMGuNqU9vzBke06TY2XnS6TWr+7LgQfiKSBwqrrTFmKCICdVQRZIw1+Z8OToxAMqvUq+caEg==",
  "linux-x64":
    "sha512-hJzq7K+oWwLZAe6VlpCAvk2WE3ZQKybzSveBE3a+9VD5ICQHkoc+J5wu1aiabJuTafMImHES9i9CQYI6LfF1KA==",
  "win32-arm64":
    "sha512-+49l2YkBogKLJ8BRJD4VqlEIyvonG7vhBbvnN4OM09Pjd8XiIo3/aPL+nqFIJG4TW9Y18brgp6+AH8H4NNX0IQ==",
  "win32-x64":
    "sha512-b9yS5gEnQTGbNsu3FIhbqlgQ9g7Yplc9VCZWuOHR2Y4Wc996iZ/u8+3BE8W2IkPGn0+iqnaX/7gQ+NZbL3OHGA==",
} as const;

class BundledClaudeError extends Schema.TaggedError<BundledClaudeError>()("BundledClaudeError", {
  detail: Schema.String,
}) {
  override get message() {
    return `Could not bundle Claude Code: ${this.detail}`;
  }
}

export const stageBundledClaude = Effect.fn("stageBundledClaude")(function* (input: {
  readonly directory: string;
  readonly platform: "mac" | "linux" | "win";
  readonly arch: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const os = input.platform === "mac" ? "darwin" : input.platform === "win" ? "win32" : "linux";
  const key = `${os}-${input.arch}`;
  if (!Object.hasOwn(CLAUDE_INTEGRITY, key)) {
    return yield* new BundledClaudeError({ detail: `no pinned package for ${key}` });
  }
  const integrity = CLAUDE_INTEGRITY[key as keyof typeof CLAUDE_INTEGRITY];
  const name = `claude-code-${key}`;
  const bytes = yield* http
    .get(`https://registry.npmjs.org/@anthropic-ai/${name}/-/${name}-${CLAUDE_VERSION}.tgz`)
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.arrayBuffer),
      Effect.map((buffer) => new Uint8Array(buffer)),
      Effect.retry({ times: 3 }),
    );
  const actual = `sha512-${NodeCrypto.createHash("sha512").update(bytes).digest("base64")}`;
  if (actual !== integrity) {
    return yield* new BundledClaudeError({ detail: `${name} is ${actual}, not ${integrity}` });
  }
  yield* fs.makeDirectory(input.directory, { recursive: true });
  yield* fs.writeFile(path.join(input.directory, BUNDLED_CLAUDE_ARCHIVE), bytes);
  yield* fs.writeFileString(
    path.join(input.directory, BUNDLED_CLAUDE_MANIFEST),
    `{"version":"${CLAUDE_VERSION}","integrity":"${integrity}"}\n`,
  );
  return { version: CLAUDE_VERSION };
}, Effect.provide(FetchHttpClient.layer));
