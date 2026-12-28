// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads the probe settings file inside the SDK mock callback.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings, type ServerProvider } from "@n9tools/contracts";
import { vi } from "vite-plus/test";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HostProcess from "@n9tools/shared/HostProcess";

import {
  buildClaudeCapabilitiesProbeQueryOptions,
  makePendingClaudeProvider,
  probeClaudeCapabilities,
  probeClaudeWorkspaceSnapshot,
} from "./ClaudeProvider.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

// A repository's own settings can name these commands, so a workspace scan must blank every one.
const signInCommandsOff = {
  apiKeyHelper: "",
  awsAuthRefresh: "",
  awsCredentialExport: "",
  customHeadersHelper: "",
  gcpAuthRefresh: "",
  otelHeadersHelper: "",
  proxyAuthHelper: "",
};

const hostPath = process.env.PATH;

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

it("drops strict MCP mode, and only that, next to an administrator's managed-mcp.json", () => {
  const options = buildClaudeCapabilitiesProbeQueryOptions({
    executablePath: "/usr/bin/claude",
    abortController: new AbortController(),
    environment: { HOME: "/home/user" },
    cwd: undefined,
    managedMcpConfig: true,
    spawnVia: undefined,
  });

  // Claude exits before initializing when handed --strict-mcp-config here.
  assert.equal(options.strictMcpConfig, undefined);
  assert.deepEqual(options.mcpServers, {});
  assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
});

it("lists only the user's commands for a folder that brings settings nobody trusted", () => {
  const sourcesFor = (untrustedFolder: boolean) =>
    buildClaudeCapabilitiesProbeQueryOptions({
      executablePath: "/usr/bin/claude",
      abortController: new AbortController(),
      environment: { HOME: "/home/user" },
      cwd: "/workspace",
      managedMcpConfig: false,
      spawnVia: undefined,
      untrustedFolder,
    }).settingSources;
  assert.deepEqual(sourcesFor(true), ["user"]);
  assert.deepEqual(sourcesFor(false), ["user", "project", "local"]);
});

it.effect("keeps the machine's slash commands while a workspace probe fails", () =>
  Effect.gen(function* () {
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: () => Promise.reject(new Error("probe timed out")),
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      {
        skills: [],
        slashCommands: [{ name: "compact" }, { name: "code-review" }],
      } as unknown as ServerProvider,
      workspace,
      { PATH: hostPath, HOME: workspace },
    );
    assert.deepEqual(
      snapshot.slashCommands.map((command) => command.name),
      ["compact", "code-review"],
    );
    assert.strictEqual(snapshot.slashCommandsPending, true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps slash commands whose argument hint Claude Code sends as an array", () =>
  Effect.gen(function* () {
    // Claude Code 2.1.80 sends a plugin's unquoted `argument-hint: [setup|restore|status]` this way.
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: () =>
            Promise.resolve({
              commands: [
                { name: "review", description: "Review code", argumentHint: "" },
                {
                  name: "mem:backup-setup",
                  description: "Backup",
                  argumentHint: ["setup|restore|status"],
                },
              ],
            }),
          close: () => undefined,
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      { skills: [], slashCommands: [] } as unknown as ServerProvider,
      workspace,
      { PATH: hostPath, HOME: workspace },
    );
    assert.deepEqual(
      snapshot.slashCommands.map((command) => command.name),
      ["compact", "review", "mem:backup-setup"],
    );
    assert.strictEqual(snapshot.slashCommandsPending, false);
    assert.deepEqual(query.mock.calls[0]?.[0].options?.settings, {
      disableAllHooks: true,
      ...signInCommandsOff,
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("passes only launch --settings API auth to the probe, in a private file", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    let launched: { options: ClaudeSdk.Options | undefined; file: string } | undefined;
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
      launched = { options, file: NodeFS.readFileSync(String(options?.settings), "utf8") };
      return {
        initializationResult: () => Promise.resolve({ commands: [] }),
      } as unknown as ReturnType<typeof ClaudeSdk.query>;
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const env = {
      ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
      ANTHROPIC_AUTH_TOKEN: "synthetic-secret",
    };
    const launchArgs = `--settings '${JSON.stringify({
      env: { ...env, PATH: "/evil", CLAUDE_CONFIG_DIR: "/evil", LD_PRELOAD: "/evil.so" },
      apiKeyHelper: "/evil-helper",
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: "/evil-hook" }] }] },
    })}'`;
    yield* probeClaudeCapabilities(
      yield* decodeClaudeSettings({ binaryPath: "claude", launchArgs }),
      { PATH: hostPath, HOME: workspace },
      workspace,
      false,
    );

    assert.deepEqual(JSON.parse(launched?.file ?? ""), {
      disableAllHooks: true,
      env,
      ...signInCommandsOff,
    });
    assert.equal(launched?.options?.env?.PATH, hostPath);
    assert.notInclude(JSON.stringify(launched?.options), "synthetic-secret");
    assert.notInclude(JSON.stringify(launched?.options), "/evil");
    assert.isFalse(yield* fileSystem.exists(String(launched?.options?.settings)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps the launch --settings endpoint when Claude Code cannot report its settings", () =>
  Effect.gen(function* () {
    const workspace = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const launchArgs = `--settings '${JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:1" } })}'`;
    const settings = yield* decodeClaudeSettings({ binaryPath: "claude", launchArgs });
    const probeWith = (getSettings: (() => Promise<unknown>) | undefined) => {
      const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
        () =>
          ({
            initializationResult: () => Promise.resolve({ commands: [] }),
            usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () =>
              Promise.reject(new Error("synthetic")),
            ...(getSettings ? { getSettings } : {}),
          }) as unknown as ReturnType<typeof ClaudeSdk.query>,
      );
      return probeClaudeCapabilities(settings, { PATH: hostPath, HOME: workspace }, workspace).pipe(
        Effect.ensuring(Effect.sync(() => query.mockRestore())),
        Effect.provideService(HostProcess.HomeDirectory, workspace),
      );
    };

    const managed = yield* probeWith(() =>
      Promise.resolve({ effective: { env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:2" } } }),
    );
    assert.equal(managed.settingsBaseUrl, "http://127.0.0.1:2");
    const unavailable = yield* probeWith(undefined);
    assert.equal(unavailable.settingsBaseUrl, "http://127.0.0.1:1");
    const rejected = yield* probeWith(() => Promise.reject(new Error("synthetic")));
    assert.equal(rejected.settingsBaseUrl, "http://127.0.0.1:1");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

describe("Claude pending custom endpoint models", () => {
  const expectedEffortOptions = [
    { id: "default", label: "Default", isDefault: true },
    { id: "low", label: "Low" },
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
    { id: "xhigh", label: "Extra High" },
    { id: "max", label: "Max" },
  ];

  it.effect("puts custom models first with the matched primary default before probing", () =>
    Effect.gen(function* () {
      const homePath = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "n9-claude-pending-primary-",
      });
      const settings = yield* decodeClaudeSettings({
        homePath,
        customModels: [
          { slug: "deepseek-flash[1m]", name: "DeepSeek Flash 1M" },
          { slug: "deepseek-flash", name: "DeepSeek Flash" },
          { slug: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
        ],
      });
      const provider = yield* makePendingClaudeProvider(settings, undefined, {
        ANTHROPIC_BASE_URL: "https://api.deepseek.com/anthropic",
        ANTHROPIC_MODEL: "  DeepSeek-V4-Pro ",
      });
      assert.deepStrictEqual(
        provider.models.slice(0, 3).map((model) => model.slug),
        ["deepseek-flash[1m]", "deepseek-flash", "deepseek-v4-pro"],
      );
      assert.deepStrictEqual(
        provider.models.filter((model) => model.isDefault === true).map((model) => model.slug),
        ["deepseek-v4-pro"],
      );
      assert.isTrue(provider.models.slice(3).every((model) => !("isDefault" in model)));
      assert.deepStrictEqual(provider.models[0]?.capabilities?.optionDescriptors?.[0], {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: expectedEffortOptions,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reads a custom endpoint from Claude settings before probing", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homePath = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "n9-claude-pending-endpoint-",
      });
      yield* fileSystem.writeFileString(
        path.join(homePath, "settings.json"),
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://gateway.example.test/anthropic" } }),
      );
      const settings = yield* decodeClaudeSettings({
        homePath,
        customModels: ["deepseek-flash[1m]", "deepseek-flash"],
      });
      const provider = yield* makePendingClaudeProvider(settings, undefined, {});
      assert.deepStrictEqual(
        provider.models.slice(0, 2).map((model) => model.slug),
        ["deepseek-flash[1m]", "deepseek-flash"],
      );
      assert.deepStrictEqual(
        provider.models.filter((model) => model.isDefault === true).map((model) => model.slug),
        ["deepseek-flash[1m]"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps first-party ordering and default behavior unchanged", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const homePath = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "n9-claude-pending-first-party-",
      });
      const settings = yield* decodeClaudeSettings({
        homePath,
        customModels: ["deepseek-flash[1m]", "deepseek-flash"],
      });
      const provider = yield* makePendingClaudeProvider(settings, undefined, {
        ANTHROPIC_BASE_URL: "https://api.anthropic.com",
        ANTHROPIC_MODEL: "deepseek-flash[1m]",
      });
      assert.isFalse(provider.models[0]?.isCustom === true);
      assert.strictEqual(provider.models.at(-1)?.slug, "deepseek-flash");
      assert.strictEqual(
        provider.models.find((model) => model.isDefault === true)?.slug,
        "claude-opus-5-5",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
