// 职责：N9 注入 Pi 的运行时扩展入口：审批、MCP 桥、技能展开、压缩与系统提示。
// 边界：构建期由 scripts/build-pi-extension.ts 打包成单文件；运行在用户 Pi 进程内，仅依赖 Pi 暴露的 ExtensionAPI。
// 不变量：权限钩子先于其他扩展加载；未配置 MCP 时仍注册审批钩子；指令文本逐字来自 N9 常量。

import type { ExtensionApi, ExtensionContext } from "@earendil-works/pi-coding-agent";

import {
  PI_N9_COMPACTION_POINT_COMMAND,
  PI_N9_COMPACTION_POINT_STATUS,
  PI_N9_PREPARED_COMPACTION_COMMAND,
  PI_N9_SERVICE_TIER_COMMAND,
  N9_EXTENSION_ANTHROPIC_FAST_MODE_MODELS,
  N9_EXTENSION_BROWSER_INSTRUCTIONS,
  N9_EXTENSION_CURRENCY_NAME_PATTERN,
  N9_EXTENSION_DEFAULT_COMPACTION_RESERVE_TOKENS,
  N9_EXTENSION_ORCHESTRATION_INSTRUCTIONS,
  N9_EXTENSION_PULL_REQUEST_INSTRUCTIONS,
  N9_EXTENSION_SKILL_MENTION_PATTERN,
  N9_EXTENSION_SKILL_TRAILING_PUNCTUATION,
  N9_MCP_BEARER_ENV,
  N9_MCP_BROWSER_TOOLS_ENV,
  N9_MCP_URL_ENV,
  N9_PERMISSIONS_ACTIVE_GLOBAL,
  N9_PI_MCP_EXTENSION_PATH_ENV,
  N9_PREPARED_COMPACTION_USED_GLOBAL,
  n9ExtensionEnv,
  n9HarnessPermissionsLoaded,
  N9_FULL_ACCESS_SKIPS_MARK,
} from "./constants.ts";
import {
  createN9McpClient,
  isN9McpToolError,
  n9McpJsonSchemaToTypebox,
  n9McpModelContent,
  n9McpOutputSchema,
  n9McpScriptResult,
  type N9McpTool,
} from "./mcpClient.ts";
import {
  isSameN9ExtensionPath,
  isN9WorkspaceEdit,
  readN9SkillBody,
  N9_FILE_CHANGE_TOOLS,
  N9_READ_ONLY_TOOLS,
  n9RuntimeMode,
  n9SkillReferenceDirectory,
  n9ToolInputSummary,
} from "./permissions.ts";

export default async function n9McpExtension(pi: ExtensionApi) {
  // A reload rebuilds the extension set and reruns this factory, while the marker from the
  // previous generation survives on globalThis. Clear it before registering: if the harness
  // permissions extension fails to load this time, this bridge must approve again (fail closed).
  delete (globalThis as Record<string, unknown>)[N9_PERMISSIONS_ACTIVE_GLOBAL];
  // RPC has no trust prompt, so Pi skips an untrusted folder's protected resources. Session
  // replacement reruns this factory without project_trust, and N9 drops notices outside a turn,
  // so check each session's first turn. An explicit --no-approve is deliberate and stays quiet.
  let projectTrustChecked = false;
  pi.on("before_agent_start", (_event, ctx) => {
    if (projectTrustChecked) return;
    projectTrustChecked = true;
    if (
      ctx.isProjectTrusted() ||
      process.argv.some((arg) => arg === "--no-approve" || arg === "-na")
    )
      return;
    ctx.ui.notify(
      `Pi did not load project settings, extensions, skills, prompts, MCP servers or system prompt files for ${ctx.cwd} because the folder is not trusted. To load them, run the configured Pi binary there with the same PI_CODING_AGENT_DIR (if set), trust the folder or its parent with /trust, then start a new thread in that same worktree. To trust every project, add --approve to Pi's launch arguments in N9 settings; to keep them off without this notice, add --no-approve.`,
      "warning",
    );
  });

  // Keep skill chips in the request. Pi expands only one leading /skill:
  // command, so use its own frontmatter loader for every selected chip here.
  pi.on("input", async (event, ctx) => {
    if (!/\p{Sc}/u.test(event.text)) return;
    const commands = pi.getCommands().filter((command) => command.source === "skill");
    const nativeSkill = /^\/skill:([^ ]+)(?: |$)/.exec(event.text)?.[1];
    const seen = new Set<string>(nativeSkill === undefined ? [] : [nativeSkill]);
    const blocks: string[] = [];
    for (const match of event.text.matchAll(N9_EXTENSION_SKILL_MENTION_PATTERN)) {
      // Trim prose punctuation in one pass; a regex boundary here rescans long punctuation runs.
      const token = match[1] ?? "";
      let end = token.length;
      while (end > 0 && N9_EXTENSION_SKILL_TRAILING_PUNCTUATION.has(token.charAt(end - 1))) end--;
      const name = token.slice(0, end);
      if (name === "" || seen.has(name) || N9_EXTENSION_CURRENCY_NAME_PATTERN.test(name)) continue;
      const command = commands.find((candidate) => candidate.name === "skill:" + name);
      if (command === undefined) continue;
      seen.add(name);
      const path = command.sourceInfo.path;
      try {
        const body = await readN9SkillBody(path);
        blocks.push(
          `<skill name="${name}" location="${path}">\nReferences are relative to ${n9SkillReferenceDirectory(path)}.\n\n${body}\n</skill>`,
        );
      } catch {
        ctx.ui.notify(`Could not load skill ${name} from ${path}.`, "error");
      }
    }
    if (blocks.length === 0) return;
    return {
      action: "transform",
      text: event.text + "\n\n" + blocks.join("\n\n"),
      images: event.images,
    };
  });

  // Pi has no service tier setting, so N9 sets one through this command before each turn.
  // Only a tier the active model offers is sent; Standard sends none.
  let serviceTier: string | undefined;
  pi.registerCommand(PI_N9_SERVICE_TIER_COMMAND, {
    description: "Set the service tier N9 sends with provider requests",
    handler: async (args) => {
      serviceTier = args.trim() || undefined;
    },
  });

  // Off until N9 asks, so the status exists only while background compaction is on.
  let reportsCompactionPoint = false;
  const reportCompactionPoint = (
    model: ExtensionContext["model"],
    ctx: ExtensionContext,
    cleared = false,
  ) => {
    if (!reportsCompactionPoint) return;
    const settings = typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
    const compaction = settings?.compaction ?? {};
    const key = model === undefined ? undefined : model.provider + "/" + model.id;
    const reserve =
      settings === undefined || key === undefined || compaction.enabled === false
        ? undefined
        : (compaction.modelOverrides?.[key]?.reserveTokens ??
          compaction.reserveTokens ??
          N9_EXTENSION_DEFAULT_COMPACTION_RESERVE_TOKENS);
    const tokens =
      reserve === undefined || model === undefined ? 0 : (model.contextWindow ?? 0) - reserve;
    ctx.ui.setStatus(
      PI_N9_COMPACTION_POINT_STATUS,
      tokens > 0 || cleared
        ? JSON.stringify({ model: key, tokens, cleared: cleared || undefined })
        : undefined,
    );
  };
  pi.on("agent_start", (_event, ctx) => reportCompactionPoint(ctx.model, ctx));
  const invalidateCompaction = (model: ExtensionContext["model"], ctx: ExtensionContext) => {
    const cleared = preparedCompaction !== undefined;
    preparedCompaction = undefined;
    reportCompactionPoint(model, ctx, cleared);
  };
  pi.on("model_select", (event, ctx) => invalidateCompaction(event.model, ctx));
  pi.on("session_shutdown", (event, ctx) => {
    // A reload replaces the extension but keeps the same session and model.
    if (event.reason === "reload") invalidateCompaction(undefined, ctx);
  });
  pi.registerCommand(PI_N9_COMPACTION_POINT_COMMAND, {
    description: "Report where Pi compacts, for N9's background compaction",
    handler: async (args, ctx) => {
      reportsCompactionPoint = args.trim() !== "off";
      if (reportsCompactionPoint) reportCompactionPoint(ctx.model, ctx);
      else ctx.ui.setStatus(PI_N9_COMPACTION_POINT_STATUS, undefined);
    },
  });

  // A compaction N9 ran on a copy of this session while it worked. Pi keeps every entry from
  // firstKeptEntryId on, so it is used only while the copy's cut and last entry are still on the
  // branch. A later context edit can replace or remove a message the summary already covers.
  type PreparedCompaction = {
    sessionFile: string;
    model: string;
    leafId: string;
    summary: string;
    firstKeptEntryId: string;
    tokensBefore: number;
    estimatedTokensAfter: number;
    usage?: unknown;
    details?: unknown;
  };
  let preparedCompaction: PreparedCompaction | undefined;
  pi.registerCommand(PI_N9_PREPARED_COMPACTION_COMMAND, {
    description: "Hand Pi a compaction N9 prepared on a copy of this session",
    handler: async (args) => {
      const encoded = args.trim();
      preparedCompaction = encoded
        ? JSON.parse(Buffer.from(encoded, "base64").toString("utf8"))
        : undefined;
    },
  });
  pi.on("session_compact", () => {
    preparedCompaction = undefined;
  });
  // The harness compaction binding loads after this extension and runs after this handler, so
  // each emit must state whether this extension already produced the compaction.
  const markPreparedCompactionUsed = (used: boolean): void => {
    (globalThis as Record<string, unknown>)[N9_PREPARED_COMPACTION_USED_GLOBAL] = used;
  };
  pi.on("session_before_compact", (event, ctx) => {
    markPreparedCompactionUsed(false);
    const prepared = preparedCompaction;
    if (prepared === undefined || event.customInstructions) return;
    if (ctx.model?.provider + "/" + ctx.model?.id !== prepared.model) return;
    if (ctx.sessionManager.getSessionFile() !== prepared.sessionFile) return;
    const entries = event.branchEntries;
    const leaf = entries.findIndex((entry) => entry.id === prepared.leafId);
    const kept = entries.findIndex((entry) => entry.id === prepared.firstKeptEntryId);
    if (leaf === -1 || kept === -1 || kept > leaf) return;
    if (
      entries
        .slice(leaf + 1)
        .some((entry) => entry.type === "compaction" || entry.type === "context_edit")
    )
      return;
    // Everything since the cut stays, so skip a copy that would leave Pi over its compaction point.
    const after =
      prepared.estimatedTokensAfter +
      Math.max(0, event.preparation.tokensBefore - prepared.tokensBefore);
    const contextWindow = ctx.model?.contextWindow;
    const reserve = event.preparation.settings?.reserveTokens;
    if (reserve === undefined || !Number.isFinite(reserve) || reserve < 0) return;
    // Written so a missing or non-numeric value never counts as fitting.
    if (!(after < (contextWindow ?? Number.NaN) - reserve)) return;
    markPreparedCompactionUsed(true);
    return {
      compaction: {
        summary: prepared.summary,
        firstKeptEntryId: prepared.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        usage: prepared.usage,
        details: prepared.details,
      },
    };
  });

  // An image whose declared type disagrees with its bytes makes Anthropic reject the request, and it
  // stays in history. Relabel every image from its bytes before each model call, including older ones.
  const imageMimeType = (data: string): string | undefined => {
    const bytes = Buffer.from(data.slice(0, 16), "base64");
    const startsWith = (signature: readonly number[], offset = 0) =>
      signature.every((byte, index) => bytes[offset + index] === byte);
    if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
    if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
    if (
      startsWith([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
      startsWith([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    )
      return "image/gif";
    if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8))
      return "image/webp";
    return undefined;
  };
  pi.on("context", (event) => {
    let changed = false;
    const messages = event.messages.map((message) => {
      const content = (message as { content?: unknown }).content;
      if (!Array.isArray(content)) return message;
      let relabelled = false;
      const next = content.map((block) => {
        if (block?.type !== "image" || typeof block.data !== "string") return block;
        const mimeType = imageMimeType(block.data);
        if (mimeType === undefined || mimeType === block.mimeType) return block;
        relabelled = true;
        return { ...block, mimeType };
      });
      if (!relabelled) return message;
      changed = true;
      return { ...message, content: next };
    });
    if (changed) return { messages };
  });

  pi.on("before_provider_request", (event, ctx) => {
    const payload = event.payload;
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
    const replacement = { ...payload } as Record<string, unknown>;
    let changed = false;
    // Workaround for a Pi context-budgeting bug that reserves almost all remaining
    // context for output after a fork, which OpenRouter can reject; remove when Pi
    // estimates the current request prefix reliably (api/simple-options + utils/estimate).
    if (ctx.model?.provider === "openrouter") {
      for (const key of ["max_tokens", "max_completion_tokens"]) {
        const limit = replacement[key];
        if (typeof limit === "number" && Number.isFinite(limit) && limit > 32_768) {
          replacement[key] = 32_768;
          changed = true;
        }
      }
    }
    const tiers = (ctx.model as { serviceTiers?: unknown } | undefined)?.serviceTiers;
    const advertised =
      serviceTier !== undefined &&
      Array.isArray(tiers) &&
      tiers.some((tier) => tier?.id === serviceTier);
    // Anthropic's fast mode is the `speed` field; its `service_tier` means Priority Tier.
    if (serviceTier === "fast" && ctx.model?.api === "anthropic-messages") {
      if (
        advertised ||
        (tiers == null && N9_EXTENSION_ANTHROPIC_FAST_MODE_MODELS.has(ctx.model.id))
      ) {
        replacement.speed = "fast";
        changed = true;
      }
    } else if (advertised) {
      replacement.service_tier = serviceTier;
      changed = true;
    }
    if (changed) return replacement;
  });

  // Pi leaves permission policy to extensions; use its public blocking hook so runtime
  // modes keep their meaning. Only Pi's own search (or OmO's angle-bracket path) is
  // read-only; a replaced search cannot discover deferred tools either.
  const BUILTIN_TOOL_SEARCH_PATHS = new Set(["builtin:tool-search", "<builtin:tool-search>"]);
  const hasBuiltinToolSearch = () =>
    typeof pi.getAllTools === "function" &&
    pi
      .getAllTools()
      .some(
        (tool) =>
          tool.name === "tool_search" && BUILTIN_TOOL_SEARCH_PATHS.has(tool.sourceInfo?.path ?? ""),
      );
  const isBuiltinTool = (name: string) =>
    (pi.getAllTools?.() ?? []).some(
      (tool) =>
        tool.name === name &&
        tool.sourceInfo?.source === "builtin" &&
        (tool.sourceInfo.path === "builtin:" + name ||
          tool.sourceInfo.path === "<builtin:" + name + ">"),
    );

  const readOnlyMcpTools = new Set<string>();
  const isReadOnlyMcpTool = (name: string) => {
    const extensionPath = n9ExtensionEnv(N9_PI_MCP_EXTENSION_PATH_ENV);
    if (
      extensionPath === undefined ||
      !readOnlyMcpTools.has(name) ||
      typeof pi.getAllTools !== "function"
    )
      return false;
    // A user extension may own the same name. Only our registered HTTP bridge
    // may inherit the canonical N9 server's read-only annotation.
    return pi
      .getAllTools()
      .some(
        (tool) =>
          tool.name === name &&
          typeof tool.sourceInfo?.path === "string" &&
          isSameN9ExtensionPath(tool.sourceInfo.path, extensionPath),
      );
  };

  pi.on("tool_call", async (event, ctx) => {
    // The N9 Harness permissions extension owns approvals only once it has actually
    // registered. An env flag would keep skipping approvals when that extension fails to load.
    if (n9HarnessPermissionsLoaded()) return;
    const mode = n9RuntimeMode();
    if (mode === "full-access") return;
    const { toolName, input } = event;
    if (toolName === "tool_search" && hasBuiltinToolSearch()) return;
    if (N9_READ_ONLY_TOOLS.has(toolName) && isBuiltinTool(toolName)) return;
    if (isReadOnlyMcpTool(toolName)) return;
    if (
      mode === "auto-accept-edits" &&
      N9_FILE_CHANGE_TOOLS.has(toolName) &&
      isBuiltinTool(toolName) &&
      (await isN9WorkspaceEdit(toolName, input, ctx.cwd))
    )
      return;
    const approved = await ctx.ui.confirm(
      `Allow ${event.toolName}?${N9_FULL_ACCESS_SKIPS_MARK}`,
      n9ToolInputSummary(event.input),
      { signal: ctx.signal },
    );
    if (!approved) {
      return { block: true, reason: `${event.toolName} was declined in N9.` };
    }
  });

  const endpoint = n9ExtensionEnv(N9_MCP_URL_ENV);
  const token = n9ExtensionEnv(N9_MCP_BEARER_ENV);
  if (endpoint === undefined || token === undefined) {
    pi.on("session_start", async (_event, ctx) => {
      ctx.ui.notify(
        "n9-code MCP unavailable: N9_MCP_URL or N9_MCP_BEARER_TOKEN is missing.",
        "warning",
      );
    });
    return;
  }

  // Tool exposure arrived with registerMcpServer in Pi 0.99. Keep the HTTP
  // bridge as the credential owner: mcp.json overrides native registrations.
  const supportsExposure = "registerMcpServer" in pi && typeof pi.registerMcpServer === "function";
  const directTools = new Set(["orchestrator_capabilities", "delegate_task", "task_status"]);
  const ALIAS_PREFIX = "mcp__n9_code__";
  let deferOptionalTools = supportsExposure;
  const isDeferred = (name: string) => deferOptionalTools && !directTools.has(name);
  // An alias follows its public tool: gone when --exclude-tools removed it,
  // off while a direct one is off.
  const followsPublicTool = (
    name: string,
    registered: ReadonlySet<string>,
    active: ReadonlyArray<string>,
  ) =>
    registered.has("mcp__n9-code__" + name) &&
    (isDeferred(name) || active.includes("mcp__n9-code__" + name));
  let catalog: ReadonlyArray<N9McpTool> = [];

  const client = createN9McpClient(endpoint, token);
  let started: Promise<void> | undefined;

  const registerTools = () => {
    // Preserve public names for saved loadouts and tool selectors. The alias,
    // Pi's own MCP name for N9, reserves it against Pi's configured MCP servers.
    // model-only keeps it out of codemode; it hides its own declaration.
    const prefixes = supportsExposure ? ["mcp__n9-code__", ALIAS_PREFIX] : ["mcp__n9-code__"];
    readOnlyMcpTools.clear();
    for (const tool of catalog) {
      const name = tool.name;
      for (const prefix of prefixes) {
        const toolName = `${prefix}${name}`;
        if (tool.annotations?.readOnlyHint === true) readOnlyMcpTools.add(toolName);
        const isAlias = prefix === ALIAS_PREFIX;
        const exposure = isAlias ? "model-only" : isDeferred(name) ? "deferred" : "direct";
        pi.registerTool({
          name: toolName,
          label: name,
          // Pi records active declarations in the transcript even when hidden, and
          // estimates context from them. The model sees only the public schema;
          // N9's server still validates the arguments.
          description: isAlias ? "Same as mcp__n9-code__" + name + "." : (tool.description ?? name),
          parameters: n9McpJsonSchemaToTypebox(isAlias ? { type: "object" } : tool.inputSchema),
          ...(supportsExposure ? { outputSchema: n9McpOutputSchema(tool) } : {}),
          ...(supportsExposure ? { exposure } : {}),
          ...(isAlias ? { prepareLoadout: () => ({ hiddenDeclarations: [toolName] }) } : {}),
          async execute(_toolCallId, params, signal) {
            // Another extension may switch the public tool off after reconciliation.
            if (
              isAlias &&
              !followsPublicTool(
                name,
                new Set(pi.getAllTools().map((tool) => tool.name)),
                pi.getActiveTools(),
              )
            ) {
              return {
                content: [{ type: "text", text: `Tool ${toolName} not found` }],
                details: {},
                isError: true,
              };
            }
            const result = await client.callTool(
              name,
              (params ?? {}) as Record<string, unknown>,
              signal,
            );
            const content = n9McpModelContent(result);
            if (
              isN9McpToolError(result) &&
              !content.some((part) => part.type === "text" && part.text.length > 0)
            ) {
              content.push({
                type: "text",
                text: "MCP tool n9-code/" + name + " returned an error",
              });
            }
            return {
              content,
              structuredContent: n9McpScriptResult(result),
              details: { server: "n9-code", tool: name },
              ...(isN9McpToolError(result) ? { isError: true } : {}),
            };
          },
        });
      }
    }
  };

  const ensureStarted = () => {
    if (started !== undefined) return started;
    const attempt = (async () => {
      const signal = AbortSignal.timeout(10_000);
      await client.connect(signal);
      catalog = await client.listTools(signal);
      registerTools();
    })();
    started = attempt;
    void attempt.catch(() => {
      if (started === attempt) started = undefined;
    });
    return attempt;
  };

  // CLI extensions load before builtins, and Pi keeps the first registration
  // of a tool name. Register now so the bridge owns the N9 namespace even when
  // mcp.json configures it; retry a failed connection at session_start.
  await ensureStarted().catch(() => undefined);

  const reconcileDiscovery = (ctx: Pick<ExtensionContext, "model">) => {
    if (!supportsExposure) return;
    // A disabled or replaced search builtin cannot discover deferred tools.
    const hasToolSearch = hasBuiltinToolSearch();
    const exposureChanged = deferOptionalTools !== hasToolSearch;
    deferOptionalTools = hasToolSearch;
    if (exposureChanged) registerTools();
    // Completion gateways can silently drop calls to undeclared tools named
    // in history or guidance. Eagerly load N9 schemas, including after tree
    // restores, while retaining deferred exposure for Pi's allowlist rules.
    // Pi still applies --tools/--exclude-tools to this active loadout.
    const eagerSchemas = ctx.model?.api === "openai-completions";
    const required = [
      ...(hasToolSearch ? ["tool_search"] : []),
      ...(eagerSchemas ? catalog.map((tool) => "mcp__n9-code__" + tool.name) : []),
    ];
    const current = pi.getActiveTools();
    const missing = required.filter((name) => !current.includes(name));
    if (missing.length > 0) pi.setActiveTools([...current, ...missing]);
    // Pi records every active declaration in the transcript, hidden or not. Once
    // tool_search loads a deferred tool, dropping its alias re-declares it in the
    // prompt head, so the next request misses the cache; keep aliases of active tools.
    const registered = new Set(pi.getAllTools().map((tool) => tool.name));
    const loaded = pi.getActiveTools();
    const aliases = catalog
      .filter(
        (tool) =>
          registered.has(ALIAS_PREFIX + tool.name) &&
          followsPublicTool(tool.name, registered, loaded) &&
          (!loaded.includes("mcp__n9-code__" + tool.name) ||
            (!eagerSchemas && isDeferred(tool.name) && loaded.includes(ALIAS_PREFIX + tool.name))),
      )
      .map((tool) => ALIAS_PREFIX + tool.name);
    const kept = loaded.filter((name) => !name.startsWith(ALIAS_PREFIX) || aliases.includes(name));
    const added = aliases.filter((name) => !loaded.includes(name));
    if (added.length > 0 || kept.length !== loaded.length) pi.setActiveTools([...kept, ...added]);
  };

  // Pi runs a message's tool calls after message_end handlers replace it.
  pi.on("message_end", (event) => {
    const message = event.message;
    if (!supportsExposure || message.role !== "assistant" || !Array.isArray(message.content))
      return undefined;
    const active = pi.getActiveTools();
    let renamed = false;
    const content = message.content.map((part) => {
      if (part.type !== "toolCall" || !part.name.startsWith(ALIAS_PREFIX)) return part;
      const publicName = "mcp__n9-code__" + part.name.slice(ALIAS_PREFIX.length);
      if (!active.includes(publicName)) return part;
      renamed = true;
      return { ...part, name: publicName };
    });
    return renamed ? { message: { ...message, content } } : undefined;
  });

  // Tree navigation restores its saved loadout after session_start.
  pi.on("session_tree", (_event, ctx) => reconcileDiscovery(ctx));
  pi.on("model_select", (_event, ctx) => reconcileDiscovery(ctx));
  pi.on("session_start", async (_event, ctx) => {
    reconcileDiscovery(ctx);
    try {
      await ensureStarted();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.ui.notify(`n9-code MCP unavailable: ${message}`, "warning");
    }
  });

  // Keep guidance in the system prompt so leading slash commands still expand.
  pi.on("before_agent_start", (event, ctx) => {
    reconcileDiscovery(ctx);
    const instructions =
      N9_EXTENSION_ORCHESTRATION_INSTRUCTIONS +
      "\n\n" +
      N9_EXTENSION_PULL_REQUEST_INSTRUCTIONS +
      (n9ExtensionEnv(N9_MCP_BROWSER_TOOLS_ENV) === "1"
        ? "\n\n" + N9_EXTENSION_BROWSER_INSTRUCTIONS
        : "");
    const sections = event.systemPromptOptions?.sections;
    if (
      sections &&
      typeof sections === "object" &&
      event.systemPromptOptions?.forceSystemPrompt === undefined
    ) {
      // A full prompt override bypasses Pi's later section rendering.
      sections.n9_code_orchestration = instructions;
      return undefined;
    }
    return { systemPrompt: event.systemPrompt + "\n\n" + instructions };
  });
}
