// oxlint-disable effecttsgo/node-builtin-import -- Drives the real shell installer against a local GitHub fixture.
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

/** The launcher install.sh, `n9 install`, and `n9 update` write; exec by absolute path. */
const launcherScript = (executable: string) =>
  `#!/bin/sh\nexec '${executable.replaceAll("'", "'\\''")}' "$@"\n`;

const nightlies = Array.from({ length: 100 }, (_, index) => ({
  tag_name: `v1.2.4-nightly.20261020.${200 - index}`,
}));

// regression: #22490
describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer channel lookup", () => {
  it.each([
    // regression: #32897
    ["stable", "1.2.3", 1],
    ["preview", "1.2.4-preview.20261019.50", 0],
  ])("finds %s %s behind nightlies and %i HTTP 504s", async (channel, version, failures) => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n9-install-index-"));
    const target = NodePath.join(root, "home/runtime/versions", version);
    const server = NodeHttp.createServer((request, response) => {
      if (failures-- > 0) return response.writeHead(504).end();
      const url = new URL(request.url ?? "/", "http://fixture");
      const body =
        url.pathname === "/kwannz/N9/releases/latest/download/latest-release.json"
          ? { version: "1.2.3" }
          : url.pathname === "/repos/kwannz/N9/releases"
            ? { "1": nightlies, "2": [{ tag_name: `v${version}` }, { tag_name: "v1.2.3" }] }[
                url.searchParams.get("page") ?? ""
              ]
            : undefined;
      if (body === undefined) response.statusCode = 404;
      // The API pretty-prints and the installer reads it line by line.
      response.end(JSON.stringify(body ?? [], null, 2));
    });
    try {
      // An existing completed install isolates release resolution from archive downloads.
      await NodeFSP.mkdir(target, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), `${version}\n`);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
      const origin = `http://127.0.0.1:${address.port}`;
      const source = await NodeFSP.readFile(
        NodePath.resolve(import.meta.dirname, "install.sh"),
        "utf8",
      );
      const installer = NodePath.join(root, "install.sh");
      await NodeFSP.writeFile(
        installer,
        source.replace(/https:\/\/((api\.)?github\.com|download\.berserkapi\.com)/g, origin),
      );
      const { code, output } = await new Promise<{ code: number | null; output: string }>(
        (resolve, reject) => {
          const child = NodeChildProcess.spawn("sh", [installer], {
            env: {
              ...process.env,
              N9CODE_VERSION: "",
              N9CODE_CHANNEL: channel,
              N9CODE_HOME: NodePath.join(root, "home"),
              N9CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
              // The default GitHub feed, pointed at the fixture so a wrong version fails here.
              N9CODE_RELEASE_BASE_URL: "",
              N9_RELEASE_BASE_URL: "",
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
          child.on("error", reject);
          child.on("close", (code) => resolve({ code, output }));
        },
      );
      expect(code, output).toBe(0);
      expect(output).toContain(`Installed N9 ${version}`);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

/** Runs an installer for a version that is already unpacked, so only the n9 command step runs. */
async function installOver(input: {
  readonly script: "install.sh" | "install.ps1";
  readonly home: string;
  readonly binDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
}) {
  const target = NodePath.join(input.home, "runtime", "versions", "1.2.3");
  await NodeFSP.mkdir(target, { recursive: true });
  await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), "1.2.3\n");
  const installer = NodePath.resolve(import.meta.dirname, input.script);
  const [command, args] =
    input.script === "install.sh"
      ? ["sh", [installer]]
      : ["powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", installer]];
  const result = NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    env: {
      ...process.env,
      N9CODE_CHANNEL: "",
      N9CODE_VERSION: "1.2.3",
      N9CODE_HOME: input.home,
      N9CODE_INSTALL_BIN_DIR: input.binDir,
      N9CODE_RELEASE_BASE_URL: "http://127.0.0.1:9",
      ...input.env,
    },
  });
  return { code: result.status, output: `${result.stdout}${result.stderr}`, target };
}

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("install.sh n9 command", () => {
  it("replaces only this home's own launchers and prints a PATH command", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n9-install-link-"));
    try {
      const home = NodePath.join(root, "home");
      const binDir = NodePath.join(root, "bin");
      const link = NodePath.join(binDir, "n9");
      await NodeFSP.mkdir(binDir, { recursive: true });
      // Something that is not ours at `n9` stops the install.
      const replace = async (write: (slot: string) => Promise<void>) => {
        await NodeFSP.rm(link, { force: true });
        await write(link);
      };

      await replace((slot) => NodeFSP.writeFile(slot, "#!/bin/sh\necho mine\n"));
      const foreign = await installOver({ script: "install.sh", home, binDir });
      expect(foreign.code).not.toBe(0);
      expect(foreign.output).toContain(`another n9 is already at ${binDir}`);
      expect(await NodeFSP.readFile(link, "utf8")).toBe("#!/bin/sh\necho mine\n");
      // Not even from inside the versions folder, where `.` would resolve into it.
      const fromVersions = await installOver({
        script: "install.sh",
        home,
        binDir,
        cwd: foreign.target,
      });
      expect(fromVersions.code).not.toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe("#!/bin/sh\necho mine\n");

      // A link that only looks like it points into versions (join() would normalize the ..).
      await NodeFSP.mkdir(NodePath.join(home, "other"), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(home, "other/n9"), "#!/bin/sh\n");
      await replace((slot) => NodeFSP.symlink(`${home}/runtime/versions/../../other/n9`, slot));
      const climbing = await installOver({ script: "install.sh", home, binDir });
      expect(climbing.code).not.toBe(0);
      expect(await NodeFSP.readlink(link)).toBe(`${home}/runtime/versions/../../other/n9`);

      // Only `<version>/n9` counts, not another program inside a version.
      await replace((slot) =>
        NodeFSP.symlink(NodePath.join(home, "runtime/versions/1.0.0/helper"), slot),
      );
      const sibling = await installOver({ script: "install.sh", home, binDir });
      expect(sibling.code).not.toBe(0);
      expect(await NodeFSP.readlink(link)).toBe(
        NodePath.join(home, "runtime/versions/1.0.0/helper"),
      );

      // An older version's link, written through a symlinked N9 home, becomes a launcher script.
      await replace((slot) =>
        NodeFSP.symlink(NodePath.join(home, "runtime/versions/1.0.0/n9"), slot),
      );
      await NodeFSP.symlink(home, NodePath.join(root, "alias"));
      const upgrade = await installOver({
        script: "install.sh",
        home: NodePath.join(root, "alias"),
        binDir,
        env: { HOME: root, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
      });
      expect(upgrade.code, upgrade.output).toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe(
        launcherScript(NodePath.join(root, "alias/runtime/versions/1.2.3/n9")),
      );
      expect(upgrade.output).toContain(
        `printf '\\n%s\\n' 'export PATH="$PATH:$HOME/bin"' >> ~/.zshrc`,
      );
      expect(await NodeFSP.readFile(NodePath.join(home, "runtime/launchers"), "utf8")).toContain(
        `${binDir}/n9\n`,
      );

      // Containers and CI often have no SHELL; `set -u` must not stop the installer there.
      const noShell = await installOver({
        script: "install.sh",
        home,
        binDir,
        env: { HOME: root, SHELL: undefined, PATH: "/usr/bin:/bin" },
      });
      expect(noShell.code, noShell.output).toBe(0);
      expect(noShell.output).toContain(`Add ${binDir} to your PATH`);

      // Its folder on PATH with a trailing slash is still this n9, not another one.
      const slashed = await installOver({
        script: "install.sh",
        home,
        binDir,
        env: { HOME: root, PATH: `${binDir}/:/usr/bin:/bin` },
      });
      expect(slashed.code, slashed.output).toBe(0);
      expect(slashed.output).toContain("Run n9 to use N9 here");

      // A relative folder is made absolute, so the PATH command never follows the working directory.
      const relative = await installOver({
        script: "install.sh",
        home,
        binDir: "bin",
        cwd: root,
        env: { HOME: root, SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
      });
      expect(relative.code, relative.output).toBe(0);
      expect(relative.output).toContain(`'export PATH="$PATH:$HOME/bin"'`);

      // A launcher script someone edited is theirs now.
      const edited = `${launcherScript(NodePath.join(home, "runtime/versions/1.2.3/n9"))}# mine\n`;
      await replace((slot) => NodeFSP.writeFile(slot, edited));
      const overEdited = await installOver({ script: "install.sh", home, binDir });
      expect(overEdited.code).not.toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe(edited);

      await replace((slot) => NodeFSP.symlink(NodePath.join(home, "bin/n9"), slot));
      const overDesktop = await installOver({
        script: "install.sh",
        home: `${home}//`,
        binDir: `${binDir}/`,
      });
      expect(overDesktop.code, overDesktop.output).toBe(0);
      expect(await NodeFSP.readFile(link, "utf8")).toBe(
        launcherScript(NodePath.join(home, "runtime/versions/1.2.3/n9")),
      );
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "win32")("install.ps1 n9 command", () => {
  it("replaces only its own n9.cmd, also in non-ASCII and bracketed paths", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n9-install-ps1-"));
    try {
      // Windows PowerShell 5.1 reads files as ANSI by default and expands wildcards in paths.
      const home = NodePath.join(root, "José", ".n9");
      const binDir = NodePath.join(root, "bin[n9]");
      const shim = NodePath.join(binDir, "n9.cmd");
      await NodeFSP.mkdir(binDir, { recursive: true });
      const writeShim = (contents: string) => NodeFSP.writeFile(shim, contents, "utf8");

      const desktopShim = '@echo off\r\n"C:\\Program Files\\N9\\N9.exe" "x" %*\r\n';
      await writeShim(desktopShim);
      const foreign = await installOver({ script: "install.ps1", home, binDir });
      expect(foreign.code).not.toBe(0);
      expect(foreign.output).toContain("another n9.cmd is already in");
      expect(await NodeFSP.readFile(shim, "utf8")).toBe(desktopShim);

      // A hand-edited wrapper may set its own environment; replacing it would drop that.
      const edited = `@echo off\r\nset "N9CODE_HOME=D:\\other"\r\n"${NodePath.join(home, "runtime", "versions", "1.0.0", "n9.exe")}" %*`;
      await writeShim(edited);
      const wrapper = await installOver({ script: "install.ps1", home, binDir });
      expect(wrapper.code).not.toBe(0);
      expect(await NodeFSP.readFile(shim, "utf8")).toBe(edited);

      const climbing = `@echo off\r\n"${NodePath.join(home, "runtime", "versions")}\\..\\other\\n9.exe" %*`;
      await writeShim(climbing);
      const outside = await installOver({ script: "install.ps1", home, binDir });
      expect(outside.code).not.toBe(0);
      expect(await NodeFSP.readFile(shim, "utf8")).toBe(climbing);

      // An older version's shim is ours.
      const older = NodePath.join(home, "runtime", "versions", "1.0.0", "n9.exe");
      await writeShim(`@echo off\r\n"${older}" %*`);
      const upgrade = await installOver({ script: "install.ps1", home, binDir });
      expect(upgrade.code, upgrade.output).toBe(0);
      expect(await NodeFSP.readFile(shim, "utf8")).toContain(
        NodePath.join(upgrade.target, "n9.exe"),
      );

      const again = await installOver({ script: "install.ps1", home, binDir });
      expect(again.code, again.output).toBe(0);

      // Another n9 first on PATH still runs, so the installer names this one in full.
      const otherBin = NodePath.join(root, "other");
      await NodeFSP.mkdir(otherBin);
      await NodeFSP.writeFile(NodePath.join(otherBin, "n9.cmd"), "@echo off\r\n");
      // Windows spells it Path; a second PATH key would be ambiguous.
      const pathKey =
        Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
      const shadowed = await installOver({
        script: "install.ps1",
        home,
        binDir,
        env: { [pathKey]: `${otherBin};${process.env[pathKey] ?? ""}` },
      });
      expect(shadowed.code, shadowed.output).toBe(0);
      expect(shadowed.output).toContain(
        `Another n9 at ${NodePath.join(otherBin, "n9.cmd")} runs first`,
      );

      // Its own folder on PATH with a trailing separator is already on PATH.
      const slashed = await installOver({
        script: "install.ps1",
        home,
        binDir,
        env: { [pathKey]: `${binDir}\\;${process.env[pathKey] ?? ""}` },
      });
      expect(slashed.code, slashed.output).toBe(0);
      expect(slashed.output).toContain("to use N9 here");
      // The same when the install folder itself is given with a trailing separator.
      const bothSlashed = await installOver({
        script: "install.ps1",
        home,
        binDir: `${binDir}\\`,
        env: { [pathKey]: `${binDir}\\;${process.env[pathKey] ?? ""}` },
      });
      expect(bothSlashed.code, bothSlashed.output).toBe(0);
      expect(bothSlashed.output).toContain("to use N9 here");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("installer checksum", () => {
  it.each(
    ["home\\data", "home\ndata"].flatMap((homeName) =>
      [true, false].map((validChecksum) => ({ homeName, validChecksum })),
    ),
  )(
    "verifies home $homeName with valid checksum $validChecksum",
    async ({ homeName, validChecksum }) => {
      const availableTools = ["sha256sum", "shasum"].filter(
        (tool) =>
          NodeChildProcess.spawnSync("sh", ["-c", 'command -v "$1"', "sh", tool]).status === 0,
      );
      expect(availableTools.length).toBeGreaterThan(0);
      for (const checksumTool of availableTools) {
        const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n9-install-checksum-"));
        const home = NodePath.join(root, homeName);
        const version = "1.2.3";
        const stem = `n9-${version}-linux-${HostProcess.Architecture.defaultValue()}`;
        const archiveName = `${stem}.tar.gz`;
        const server = NodeHttp.createServer();
        try {
          const tools = NodePath.join(root, "tools");
          await NodeFSP.mkdir(tools);
          for (const command of [
            "sh",
            "uname",
            "tar",
            "gzip",
            "cut",
            "curl",
            "grep",
            "mkdir",
            "mktemp",
            "rm",
            "mv",
            "ln",
            "chmod",
            "sed",
            checksumTool,
          ]) {
            const executable = NodeChildProcess.execFileSync(
              "sh",
              ["-c", 'command -v "$1"', "sh", command],
              { encoding: "utf8" },
            ).trim();
            await NodeFSP.symlink(executable, NodePath.join(tools, command));
          }
          await NodeFSP.mkdir(NodePath.join(root, stem));
          await NodeFSP.writeFile(
            NodePath.join(root, stem, "n9"),
            "#!/bin/sh\necho 'n9 v1.2.3'\n",
            { mode: 0o755 },
          );
          const archivePath = NodePath.join(root, archiveName);
          NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", root, stem]);
          const archive = await NodeFSP.readFile(archivePath);
          const digest = NodeCrypto.createHash("sha256").update(archive).digest("hex");
          server.on("request", (request, response) => {
            response.end(
              request.url?.endsWith("/SHA256SUMS")
                ? `${validChecksum ? digest : "0".repeat(64)}  ${archiveName}\n`
                : archive,
            );
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          const address = server.address();
          if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
          const { code, output } = await new Promise<{ code: number | null; output: string }>(
            (resolve, reject) => {
              const child = NodeChildProcess.spawn(
                "sh",
                [NodePath.resolve(import.meta.dirname, "install.sh")],
                {
                  env: {
                    ...process.env,
                    PATH: tools,
                    N9CODE_VERSION: version,
                    N9CODE_HOME: home,
                    N9CODE_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
                    N9CODE_RELEASE_BASE_URL: `http://127.0.0.1:${address.port}`,
                  },
                  stdio: ["ignore", "pipe", "pipe"],
                },
              );
              let output = "";
              child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
              child.on("error", reject);
              child.on("close", (code) => resolve({ code, output }));
            },
          );
          const versions = NodePath.join(home, "runtime/versions");
          if (validChecksum) {
            expect(code, `${checksumTool}: ${output}`).toBe(0);
            expect(
              await NodeFSP.readFile(NodePath.join(versions, version, ".install-complete"), "utf8"),
            ).toBe("1.2.3\n");
            expect(
              NodeChildProcess.execFileSync(NodePath.join(root, "bin/n9"), ["--version"], {
                encoding: "utf8",
              }).trim(),
            ).toBe("n9 v1.2.3");
          } else {
            expect(code).not.toBe(0);
            expect(output).toContain("checksum mismatch");
            expect(output).not.toContain("Installed N9");
            expect(await NodeFSP.readdir(versions)).toEqual([]);
          }
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
          await NodeFSP.rm(root, { recursive: true, force: true });
        }
      }
    },
  );
});

describe("installer R2 mirror-first and GitHub fallback", () => {
  const runShellInstaller = (
    scriptPath: string,
    env: Record<string, string | undefined>,
  ): Promise<{ code: number | null; output: string }> =>
    new Promise((resolve, reject) => {
      const child = NodeChildProcess.spawn("sh", [scriptPath], {
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, output }));
    });

  it("prefers R2 mirror for default stable installs and falls back to GitHub on failure", async () => {
    const version = "1.2.3";
    const platform = HostProcess.Platform.defaultValue();
    const arch = HostProcess.Architecture.defaultValue();
    if (`${platform}-${arch}` !== "darwin-arm64" && `${platform}-${arch}` !== "linux-x64") return;
    const stem = `n9-${version}-${platform}-${arch}`;
    const archiveName = `${stem}.tar.gz`;
    const source = await NodeFSP.readFile(
      NodePath.resolve(import.meta.dirname, "install.sh"),
      "utf8",
    );

    const buildArchive = async (root: string) => {
      await NodeFSP.mkdir(NodePath.join(root, stem), { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(root, stem, "n9"),
        `#!/bin/sh\necho 'n9 v${version}'\n`,
        { mode: 0o755 },
      );
      const archivePath = NodePath.join(root, archiveName);
      NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", root, stem]);
      const bytes = await NodeFSP.readFile(archivePath);
      return { bytes, digest: NodeCrypto.createHash("sha256").update(bytes).digest("hex") };
    };

    const runScenario = async (
      mode: "mirror-ok" | "mirror-404" | "mirror-bad-sha" | "explicit-bad-mirror" | "preview",
    ) => {
      const root = await NodeFSP.mkdtemp(
        NodePath.join(NodeOS.tmpdir(), `n9-install-mirror-${mode}-`),
      );
      const seenMirror: string[] = [];
      const seenGithub: string[] = [];
      const { bytes, digest } = await buildArchive(root);
      const mirrorServer = NodeHttp.createServer((req, res) => {
        const pathname = new URL(req.url ?? "/", "http://mirror").pathname;
        seenMirror.push(pathname);
        if (mode === "mirror-404" || mode === "explicit-bad-mirror") {
          return res.writeHead(404).end();
        }
        if (pathname === "/latest-release.json") {
          return res.end(JSON.stringify({ version }));
        }
        if (pathname === `/v${version}/SHA256SUMS`) {
          const sha = mode === "mirror-bad-sha" ? "0".repeat(64) : digest;
          return res.end(`${sha}  ${archiveName}\n`);
        }
        if (pathname === `/v${version}/${archiveName}`) {
          return res.end(bytes);
        }
        res.writeHead(404).end();
      });
      const githubServer = NodeHttp.createServer((req, res) => {
        const pathname = new URL(req.url ?? "/", "http://github").pathname;
        seenGithub.push(pathname);
        if (pathname === "/kwannz/N9/releases/latest/download/latest-release.json") {
          return res.end(JSON.stringify({ version }));
        }
        if (pathname === "/repos/kwannz/N9/releases") {
          return res.end(JSON.stringify([{ tag_name: "v1.2.4-preview.20261019.50" }], null, 2));
        }
        if (pathname === `/kwannz/N9/releases/download/v${version}/SHA256SUMS`) {
          return res.end(`${digest}  ${archiveName}\n`);
        }
        if (pathname === `/kwannz/N9/releases/download/v${version}/${archiveName}`) {
          return res.end(bytes);
        }
        res.writeHead(404).end();
      });
      try {
        await new Promise<void>((resolve) => mirrorServer.listen(0, "127.0.0.1", resolve));
        await new Promise<void>((resolve) => githubServer.listen(0, "127.0.0.1", resolve));
        const mirrorPort = (mirrorServer.address() as { port: number }).port;
        const githubPort = (githubServer.address() as { port: number }).port;
        const mirrorOrigin = `http://127.0.0.1:${mirrorPort}`;
        const githubOrigin = `http://127.0.0.1:${githubPort}`;
        const rewritten = source
          .replace(/https:\/\/download\.berserkapi\.com/g, mirrorOrigin)
          .replace(/https:\/\/(api\.)?github\.com/g, githubOrigin);
        const installer = NodePath.join(root, "install.sh");
        await NodeFSP.writeFile(installer, rewritten);
        const home = NodePath.join(root, "home");
        if (mode === "preview") {
          const target = NodePath.join(home, "runtime/versions/1.2.4-preview.20261019.50");
          await NodeFSP.mkdir(target, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(target, ".install-complete"),
            "1.2.4-preview.20261019.50\n",
          );
        }
        const res = await runShellInstaller(installer, {
          N9_CHANNEL: mode === "preview" ? "preview" : "stable",
          N9CODE_CHANNEL: "",
          N9_VERSION: "",
          N9CODE_VERSION: "",
          N9_HOME: home,
          N9_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
          N9_RELEASE_BASE_URL: mode === "explicit-bad-mirror" ? mirrorOrigin : "",
          N9CODE_RELEASE_BASE_URL: "",
        });
        return { ...res, seenMirror, seenGithub };
      } finally {
        mirrorServer.closeAllConnections();
        githubServer.closeAllConnections();
        await Promise.all([
          new Promise<void>((resolve) => mirrorServer.close(() => resolve())),
          new Promise<void>((resolve) => githubServer.close(() => resolve())),
        ]);
        await NodeFSP.rm(root, { recursive: true, force: true });
      }
    };

    const ok = await runScenario("mirror-ok");
    expect(ok.code, ok.output).toBe(0);
    expect(ok.seenMirror).toContain("/latest-release.json");
    expect(ok.seenMirror).toContain(`/v${version}/${archiveName}`);
    expect(ok.seenGithub).toEqual([]);

    const fallback404 = await runScenario("mirror-404");
    expect(fallback404.code, fallback404.output).toBe(0);
    expect(fallback404.seenMirror).toEqual(["/latest-release.json"]);
    expect(fallback404.seenGithub).toContain(
      "/kwannz/N9/releases/latest/download/latest-release.json",
    );
    expect(fallback404.seenGithub).toContain(
      `/kwannz/N9/releases/download/v${version}/${archiveName}`,
    );

    const fallbackSha = await runScenario("mirror-bad-sha");
    expect(fallbackSha.code, fallbackSha.output).toBe(0);
    expect(fallbackSha.seenMirror).toContain(`/v${version}/SHA256SUMS`);
    expect(fallbackSha.seenGithub).toContain(`/kwannz/N9/releases/download/v${version}/SHA256SUMS`);

    const explicit = await runScenario("explicit-bad-mirror");
    expect(explicit.code).not.toBe(0);
    expect(explicit.seenGithub).toEqual([]);

    const preview = await runScenario("preview");
    expect(preview.code, preview.output).toBe(0);
    expect(preview.seenMirror).toEqual([]);
    expect(preview.seenGithub).toContain("/repos/kwannz/N9/releases");
  });

  it("treats whitespace-only N9_RELEASE_BASE_URL as unset and falls back normally", async () => {
    const version = "1.2.3";
    const platform = HostProcess.Platform.defaultValue();
    const arch = HostProcess.Architecture.defaultValue();
    if (`${platform}-${arch}` !== "darwin-arm64" && `${platform}-${arch}` !== "linux-x64") return;
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "n9-install-ws-env-"));
    const seenMirror: string[] = [];
    const seenGithub: string[] = [];
    const mirrorServer = NodeHttp.createServer((req, res) => {
      seenMirror.push(new URL(req.url ?? "/", "http://mirror").pathname);
      res.writeHead(404).end();
    });
    const githubServer = NodeHttp.createServer((req, res) => {
      seenGithub.push(new URL(req.url ?? "/", "http://github").pathname);
      res.end(JSON.stringify({ version }));
    });
    try {
      await new Promise<void>((resolve) => mirrorServer.listen(0, "127.0.0.1", resolve));
      await new Promise<void>((resolve) => githubServer.listen(0, "127.0.0.1", resolve));
      const mirrorPort = (mirrorServer.address() as { port: number }).port;
      const githubPort = (githubServer.address() as { port: number }).port;
      const source = await NodeFSP.readFile(
        NodePath.resolve(import.meta.dirname, "install.sh"),
        "utf8",
      );
      const installer = NodePath.join(root, "install.sh");
      await NodeFSP.writeFile(
        installer,
        source
          .replace(/https:\/\/download\.berserkapi\.com/g, `http://127.0.0.1:${mirrorPort}`)
          .replace(/https:\/\/(api\.)?github\.com/g, `http://127.0.0.1:${githubPort}`),
      );
      const home = NodePath.join(root, "home");
      const target = NodePath.join(home, "runtime/versions", version);
      await NodeFSP.mkdir(target, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(target, ".install-complete"), `${version}\n`);
      const res = await runShellInstaller(installer, {
        N9_CHANNEL: "stable",
        N9CODE_CHANNEL: "",
        N9_VERSION: "",
        N9CODE_VERSION: "",
        N9_HOME: home,
        N9_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
        N9_RELEASE_BASE_URL: "   \t  ",
        N9CODE_RELEASE_BASE_URL: "",
      });
      expect(res.code, res.output).toBe(0);
      expect(seenMirror).toEqual(["/latest-release.json"]);
      expect(seenGithub).toContain("/kwannz/N9/releases/latest/download/latest-release.json");
    } finally {
      mirrorServer.closeAllConnections();
      githubServer.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve) => mirrorServer.close(() => resolve())),
        new Promise<void>((resolve) => githubServer.close(() => resolve())),
      ]);
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed on cross-origin 302 redirects without contacting the target or falling back", async () => {
    const platform = HostProcess.Platform.defaultValue();
    const arch = HostProcess.Architecture.defaultValue();
    if (`${platform}-${arch}` !== "darwin-arm64" && `${platform}-${arch}` !== "linux-x64") return;
    const source = await NodeFSP.readFile(
      NodePath.resolve(import.meta.dirname, "install.sh"),
      "utf8",
    );
    const hasWget =
      NodeChildProcess.spawnSync("sh", ["-c", "command -v wget >/dev/null 2>&1"]).status === 0;
    const toolsList: ReadonlyArray<"curl" | "wget"> = hasWget ? ["curl", "wget"] : ["curl"];

    for (const tool of toolsList) {
      for (const redirectTarget of ["other-port", "evil-invalid"] as const) {
        const root = await NodeFSP.mkdtemp(
          NodePath.join(NodeOS.tmpdir(), `n9-install-redir-${tool}-${redirectTarget}-`),
        );
        const seenOther: string[] = [];
        const seenGithub: string[] = [];
        const otherServer = NodeHttp.createServer((req, res) => {
          seenOther.push(req.url ?? "/");
          res.end(JSON.stringify({ version: "1.2.3" }));
        });
        const githubServer = NodeHttp.createServer((req, res) => {
          seenGithub.push(req.url ?? "/");
          res.end(JSON.stringify({ version: "1.2.3" }));
        });
        let redirectTo = "";
        const mirrorServer = NodeHttp.createServer((_req, res) => {
          res.writeHead(302, { Location: redirectTo }).end();
        });
        try {
          await Promise.all([
            new Promise<void>((resolve) => otherServer.listen(0, "127.0.0.1", resolve)),
            new Promise<void>((resolve) => githubServer.listen(0, "127.0.0.1", resolve)),
            new Promise<void>((resolve) => mirrorServer.listen(0, "127.0.0.1", resolve)),
          ]);
          const otherPort = (otherServer.address() as { port: number }).port;
          const githubPort = (githubServer.address() as { port: number }).port;
          const mirrorPort = (mirrorServer.address() as { port: number }).port;
          redirectTo =
            redirectTarget === "other-port"
              ? `http://127.0.0.1:${otherPort}/latest-release.json`
              : "http://evil.invalid/latest-release.json";

          const installer = NodePath.join(root, "install.sh");
          await NodeFSP.writeFile(
            installer,
            source
              .replace(/https:\/\/download\.berserkapi\.com/g, `http://127.0.0.1:${mirrorPort}`)
              .replace(/https:\/\/(api\.)?github\.com/g, `http://127.0.0.1:${githubPort}`),
          );

          let pathEnv = process.env.PATH;
          if (tool === "wget") {
            const toolsDir = NodePath.join(root, "tools");
            await NodeFSP.mkdir(toolsDir);
            for (const cmd of [
              "sh",
              "uname",
              "tar",
              "sha256sum",
              "shasum",
              "sed",
              "grep",
              "cut",
              "mktemp",
              "rm",
              "mv",
              "mkdir",
              "chmod",
              "ln",
              "wget",
              "head",
            ]) {
              const found = NodeChildProcess.spawnSync("sh", ["-c", `command -v ${cmd}`], {
                encoding: "utf8",
              }).stdout.trim();
              if (found) await NodeFSP.symlink(found, NodePath.join(toolsDir, cmd));
            }
            pathEnv = toolsDir;
          }

          const res = await runShellInstaller(installer, {
            PATH: pathEnv,
            N9_CHANNEL: "stable",
            N9CODE_CHANNEL: "",
            N9_VERSION: "",
            N9CODE_VERSION: "",
            N9_HOME: NodePath.join(root, "home"),
            N9_INSTALL_BIN_DIR: NodePath.join(root, "bin"),
            N9_RELEASE_BASE_URL: "",
            N9CODE_RELEASE_BASE_URL: "",
          });
          expect(res.code, `${tool}/${redirectTarget}: ${res.output}`).not.toBe(0);
          expect(res.output, `${tool}/${redirectTarget}`).toContain(
            "redirected to an untrusted host",
          );
          expect(seenOther, `${tool}/${redirectTarget}`).toEqual([]);
          expect(seenGithub, `${tool}/${redirectTarget}`).toEqual([]);
        } finally {
          otherServer.closeAllConnections();
          githubServer.closeAllConnections();
          mirrorServer.closeAllConnections();
          await Promise.all([
            new Promise<void>((resolve) => otherServer.close(() => resolve())),
            new Promise<void>((resolve) => githubServer.close(() => resolve())),
            new Promise<void>((resolve) => mirrorServer.close(() => resolve())),
          ]);
          await NodeFSP.rm(root, { recursive: true, force: true });
        }
      }
    }
  });

  it("property: install.sh fails closed for untrusted explicit base URLs", async () => {
    const installer = NodePath.resolve(import.meta.dirname, "install.sh");
    const samples = fc.sample(
      fc.constantFrom(
        "https://evil.example",
        "https://download.berserkapi.com.evil.example",
        "http://download.berserkapi.com",
        "https://github.com/evil/fork/releases",
        "https://user:pass@download.berserkapi.com",
        "http://127.0.0.1:80@evil.example",
        "http://localhost:80@evil.example/feed",
        "http://[::1]:80@evil.example",
        "http://127.0.0.1.evil.example",
        "http://127.0.0.1:abc",
        "https://github.com:8443/kwannz/N9/releases",
        "https://github.com/kwannz/N9/releases?foo=bar",
        "https://download.berserkapi.com#frag",
      ),
      { numRuns: 20 },
    );
    const uniqueSamples = new Set<string>(samples);
    for (const fixed of [
      "http://127.0.0.1:80@evil.example",
      "http://localhost:80@evil.example/feed",
      "http://127.0.0.1.evil.example",
      "https://n9.codes",
      "https://releases.n9.codes",
    ]) {
      uniqueSamples.add(fixed);
    }
    for (const url of uniqueSamples) {
      const res = await runShellInstaller(installer, {
        N9_RELEASE_BASE_URL: url,
        N9CODE_RELEASE_BASE_URL: "",
        N9_VERSION: "1.2.3",
      });
      expect(res.code, url).not.toBe(0);
      expect(res.output, url).toContain("N9_RELEASE_BASE_URL");
      expect(res.output, url).toContain("trusted HTTPS update feed");
    }

    // Randomized userinfo@host bypass fuzzing against loopback and trusted hosts.
    const fuzzTargets = fc.sample(
      fc
        .tuple(
          fc.constantFrom("http", "https"),
          fc.constantFrom(
            "127.0.0.1",
            "127.0.0.1:80",
            "localhost",
            "localhost:8080",
            "[::1]",
            "download.berserkapi.com",
          ),
          fc.stringMatching(/^[a-z]{3,8}$/),
        )
        .map(([scheme, decoy, host]) => `${scheme}://${decoy}@${host}.evil.example/feed`),
      { numRuns: 8 },
    );
    for (const url of fuzzTargets) {
      const res = await runShellInstaller(installer, {
        N9_RELEASE_BASE_URL: url,
        N9CODE_RELEASE_BASE_URL: "",
        N9_VERSION: "1.2.3",
      });
      expect(res.code, url).not.toBe(0);
      expect(res.output, url).toContain("trusted HTTPS update feed");
    }
  });

  it("keeps install.ps1 aligned on R2-first default and explicit single-source fail-closed", async () => {
    const ps1 = await NodeFSP.readFile(
      NodePath.resolve(import.meta.dirname, "install.ps1"),
      "utf8",
    );
    expect(ps1).toContain('$mirrorFeed = "https://download.berserkapi.com"');
    expect(ps1).toContain('$explicitBaseUrl = $rawBaseUrl -ne ""');
    expect(ps1).toContain("$mirrorFailed = $false");
    expect(ps1).toContain("function Test-TrustedRedirectUri");
    expect(ps1).toContain("function Get-HttpStatusCode");
    expect(ps1).toContain("AllowAutoRedirect = $false");
    expect(ps1).toContain("function Install-ArchiveFromFeed");
    expect(ps1).toContain("Mirror unavailable; falling back to GitHub Releases...");
    expect(ps1).toContain("if (-not (Test-TrustedFeedUrl $baseUrl))");
    expect(ps1).toContain("N9_RELEASE_BASE_URL must be a trusted HTTPS update feed");
  });
});
