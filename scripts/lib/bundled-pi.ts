// 职责：把固定版本的 Pi（含许可证）打进安装包：桌面端为 pi.asar，独立 n9 为 pi/ 目录，并用构建机 Node 实跑验证。
// 边界：仅构建期脚本；运行时由桌面端的 Electron 或独立 n9 自身执行，启动器见 ManagedCliDirectory。
// 核心不变量：每个 npm 包都钉死 sha512；Pi 换版时其依赖钉版必须同步，否则构建失败。
import { createPackage } from "@electron/asar";
import * as HostProcess from "@n9tools/shared/HostProcess";
import { cliArchiveTarCommand } from "@n9tools/shared/cliRelease";
import { BUNDLED_PI_ENTRY, BUNDLED_PI_STANDALONE_ENTRY } from "@n9tools/shared/vendorCliInstall";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- npm integrity is a base64 SHA-512.
import * as NodeCrypto from "node:crypto";

const PI_PACKAGE = {
  name: "@earendil-works/pi-coding-agent",
  version: "1.10.0",
  integrity:
    "sha512-9300XHCA+1ZeRH8QeDhA2JVKhDhRAtyUZ5/goIzDMy0dfmNH+K4/wtLZczrSy10KyULW3c2a6E8XLmHqr6rArg==",
} as const;

/**
 * Pi's published bundle inlines every dependency except these, which it resolves at run time:
 * extension loading, code mode, and image resizing. A full install would add 140 MB of unused code.
 */
const PI_RUNTIME_PACKAGES = [
  {
    name: "jiti",
    version: "2.7.0",
    integrity:
      "sha512-AC/7JofJvZGrrneWNaEnJeOLUx+JlGt7tNa0wZiRPT4MY1wmfKjt2+6O2p2uz2+skll8OZZmJMNqeke7kKbNgQ==",
  },
  {
    name: "quickjs-wasi",
    version: "3.6.2",
    integrity:
      "sha512-FCqGtGOrMgzUiIrMNMA2YnsOxCNwo31dzqXvclXUC6xeT35NJLKXQJsvbeCTjvoFAwZgEAPg8U6+KAPDGXn8Mg==",
  },
  {
    name: "@silvia-odwyer/photon-node",
    version: "0.3.4",
    integrity:
      "sha512-bnly4BKB3KDTFxrUIcgCLbaeVVS8lrAkri1pEzskpmxu9MdfGQTy8b8EgcD83ywD3RPMsIulY8xJH5Awa+t9fA==",
  },
] as const;

// Pi's npm package leaves its license file out; this is the repository's.
const PI_LICENSE = `MIT License

Copyright (c) 2026 Earendil Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`;

// Commands Pi runs inherit its environment, and an Electron app started as Node would just exit.
// N9 updates this copy, so Pi's own notice about a newer version would only mislead.
const PI_ENTRY_SOURCE = `delete process.env.ELECTRON_RUN_AS_NODE;
process.env.PI_SKIP_VERSION_CHECK ??= "1";
await import("./node_modules/${PI_PACKAGE.name}/dist/bundle/cli.js");
`;

const decodePiManifest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ dependencies: Schema.Record(Schema.String, Schema.String) }),
  ),
);

class BundledPiError extends Schema.TaggedError<BundledPiError>()("BundledPiError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return `Could not bundle Pi: ${this.detail}`;
  }
}

const run = Effect.fn("bundledPi.run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, { env, extendEnv: true, stdin: "ignore" }),
  );
  const [output, exitCode] = yield* Effect.all(
    [child.all.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
    { concurrency: "unbounded" },
  );
  if (Number(exitCode) !== 0) {
    return yield* new BundledPiError({ detail: `${command} exited ${exitCode}: ${output}` });
  }
  return output.trim();
}, Effect.scoped);

const unpackNpmPackage = Effect.fn("bundledPi.unpackNpmPackage")(function* (
  pkg: { readonly name: string; readonly version: string; readonly integrity: string },
  input: { readonly root: string; readonly downloads: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const fileName = `${pkg.name.split("/").at(-1)}-${pkg.version}.tgz`;
  const bytes = yield* http.get(`https://registry.npmjs.org/${pkg.name}/-/${fileName}`).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.arrayBuffer),
    Effect.map((buffer) => new Uint8Array(buffer)),
    Effect.retry({ times: 3 }),
  );
  const integrity = `sha512-${NodeCrypto.createHash("sha512").update(bytes).digest("base64")}`;
  if (integrity !== pkg.integrity) {
    return yield* new BundledPiError({
      detail: `${pkg.name}@${pkg.version} is ${integrity}, expected ${pkg.integrity}`,
    });
  }
  const archive = path.join(input.downloads, fileName);
  const target = path.join(input.root, "node_modules", pkg.name);
  yield* fs.writeFile(archive, bytes);
  yield* fs.makeDirectory(target, { recursive: true });
  yield* run(cliArchiveTarCommand(yield* HostProcess.Platform, yield* HostProcess.Environment), [
    "-xzf",
    archive,
    "-C",
    target,
    "--strip-components",
    "1",
  ]);
  return target;
});

/** The same files for every platform: Pi's bundle holds no native code. */
export const stageBundledPi = Effect.fn("stageBundledPi")(
  function* (input: { readonly archivePath: string } | { readonly directoryPath: string }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const work = yield* fs.makeTempDirectoryScoped({ prefix: "n9-bundled-pi-" });
    const root = path.join(work, "root");
    yield* fs.makeDirectory(root);

    const piDirectory = yield* unpackNpmPackage(PI_PACKAGE, { root, downloads: work });
    const { dependencies } = yield* fs
      .readFileString(path.join(piDirectory, "package.json"))
      .pipe(Effect.flatMap(decodePiManifest));
    for (const pkg of PI_RUNTIME_PACKAGES) {
      if (dependencies[pkg.name] !== pkg.version) {
        return yield* new BundledPiError({
          detail: `Pi ${PI_PACKAGE.version} needs ${pkg.name}@${dependencies[pkg.name]}, but ${pkg.version} is pinned`,
        });
      }
      yield* unpackNpmPackage(pkg, { root, downloads: work });
    }
    for (const entry of yield* fs.readDirectory(root, { recursive: true })) {
      if (entry.endsWith(".map") || entry.endsWith(".d.ts")) {
        yield* fs.remove(path.join(root, entry));
      }
    }
    yield* fs.writeFileString(path.join(piDirectory, "LICENSE"), PI_LICENSE);
    const entryPath = path.join(root, BUNDLED_PI_ENTRY);
    yield* fs.writeFileString(entryPath, PI_ENTRY_SOURCE);

    // `--version` alone passes without jiti, so load an extension through it as N9 does.
    const extension = path.join(work, "probe-extension.ts");
    yield* fs.writeFileString(
      extension,
      `import { Type } from "typebox";\nexport default () => void console.error("extension:" + typeof Type.Object);\n`,
    );
    const env = { HOME: work, USERPROFILE: work, PI_OFFLINE: "1" };
    const version = yield* run(process.execPath, [entryPath, "--version"], env);
    const loaded = yield* run(
      process.execPath,
      [entryPath, "--mode", "rpc", "--no-session", "--extension", extension],
      env,
    );
    if (version !== PI_PACKAGE.version || !loaded.includes("extension:function")) {
      return yield* new BundledPiError({
        detail: `the staged copy reported version ${version} and printed: ${loaded}`,
      });
    }

    if ("directoryPath" in input) {
      yield* fs.copy(root, input.directoryPath);
      yield* fs.writeFileString(
        path.join(input.directoryPath, BUNDLED_PI_STANDALONE_ENTRY),
        `import("./${BUNDLED_PI_ENTRY}");\n`,
      );
      return { version };
    }
    yield* fs.makeDirectory(path.dirname(input.archivePath), { recursive: true });
    yield* Effect.tryPromise({
      try: () => createPackage(root, input.archivePath),
      catch: (cause) => new BundledPiError({ detail: "asar packing failed", cause }),
    });
    return { version };
  },
  Effect.scoped,
  Effect.provide(FetchHttpClient.layer),
);
