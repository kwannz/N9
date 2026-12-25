// 职责：给出 Berserk 的 Claude Code 实例环境变量，并把旧的 `berserk-n9-*`（N9 Harness）实例改写成它。
// 边界：纯函数，不触网络与存储；设置加载时由 serverSettings 复制密钥并落盘。
// 不变量：迁移幂等；密钥只以「引用或已脱敏标记」搬动，不出现明文；指向旧实例的模型选择一并改到新实例。
import {
  BERSERK_API_ORIGIN,
  BERSERK_GATEWAY_ORIGIN,
  GATEWAY_ACCOUNTS,
  gatewayInstancePrefix,
  isSecretReference,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  ProviderInstanceId,
  type SecretReference,
  type ServerSettings,
} from "@n9tools/contracts";

import {
  providerConfigSecretName,
  providerEnvironmentSecretName,
  SECRET_REDACTED,
} from "../settingsSecrets.ts";

const BERSERK_MODEL = "deepseek-v4.1-flash";
const LEGACY_MODEL_PREFIX = "n9-harness/";
const PREFIX = gatewayInstancePrefix("berserk");
const LEGACY_ID = new RegExp(`^${PREFIX}n9-(\\d+)$`, "u");

/**
 * Berserk maps no `claude-*` name, so every slot Claude Code may pick a model from is named here;
 * one left out fails with HTTP 400. The key itself is added by the caller.
 */
export function berserkClaudeEnvironment(
  origin: string,
  models: ReadonlyArray<string>,
): ReadonlyArray<ProviderInstanceEnvironmentVariable> {
  const model = models.length === 0 || models.includes(BERSERK_MODEL) ? BERSERK_MODEL : models[0]!;
  return Object.entries({
    // The site address also answers, but the documented API address is the one to depend on.
    ANTHROPIC_BASE_URL: `${origin === BERSERK_GATEWAY_ORIGIN ? BERSERK_API_ORIGIN : origin}/anthropic`,
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    CLAUDE_CODE_EFFORT_LEVEL: "max",
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: "786432",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  }).map(([name, value]) => ({ name, value, sensitive: false }));
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const slugOf = (model: unknown): string | undefined =>
  typeof model === "string" ? model : isRecord(model) ? String(model.slug) : undefined;

const originOf = (baseUrl: unknown): string =>
  typeof baseUrl === "string" && URL.canParse(baseUrl)
    ? new URL(baseUrl).origin
    : GATEWAY_ACCOUNTS.berserk.origin;

function keyVariable(
  apiKey: unknown,
): Pick<ProviderInstanceEnvironmentVariable, "value" | "valueRedacted"> {
  if (apiKey === SECRET_REDACTED) return { value: "", valueRedacted: true };
  if (isSecretReference(apiKey)) return { value: apiKey as SecretReference };
  return { value: typeof apiKey === "string" ? apiKey : "" };
}

export interface BerserkHarnessMigration {
  readonly settings: ServerSettings;
  readonly secretMoves: ReadonlyArray<{ readonly from: string; readonly to: string }>;
}

export function migrateBerserkHarnessInstances(settings: ServerSettings): BerserkHarnessMigration {
  const instances: Record<string, ProviderInstanceConfig> = { ...settings.providerInstances };
  const renamed = new Map<string, ProviderInstanceId>();
  const secretMoves: Array<{ readonly from: string; readonly to: string }> = [];
  for (const [legacyId, instance] of Object.entries(settings.providerInstances)) {
    const group = LEGACY_ID.exec(legacyId)?.[1];
    if (group === undefined || instance.driver !== "n9") continue;
    const id = ProviderInstanceId.make(`${PREFIX}claude-${group}`);
    renamed.set(legacyId, id);
    delete instances[legacyId];
    // A Claude instance already signed in for this group keeps its own key.
    if (instances[id] !== undefined) continue;
    const {
      binaryPath: _pi,
      protocol: _protocol,
      baseUrl,
      apiKey,
      enabled: _enabled,
      ...config
    } = isRecord(instance.config) ? instance.config : {};
    const slugs = Array.isArray(config.customModels)
      ? config.customModels.map(slugOf).filter((slug) => slug !== undefined)
      : [];
    if (apiKey === SECRET_REDACTED) {
      secretMoves.push({
        from: providerConfigSecretName(legacyId, instance.driver, "apiKey"),
        to: providerEnvironmentSecretName(id, "ANTHROPIC_AUTH_TOKEN"),
      });
    }
    const managed = [
      ...berserkClaudeEnvironment(originOf(baseUrl), slugs),
      { name: "ANTHROPIC_AUTH_TOKEN", sensitive: true, ...keyVariable(apiKey) },
    ];
    const names = new Set(managed.map((variable) => variable.name));
    instances[id] = {
      ...instance,
      driver: ProviderDriverKind.make("claudeAgent"),
      environment: [
        ...(instance.environment ?? []).filter((variable) => !names.has(variable.name)),
        ...managed,
      ],
      config,
    };
  }
  if (renamed.size === 0) return { settings, secretMoves };

  // Every setting that picks a model holds `{ instanceId, model }`, at the top level or per project.
  const repoint = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(repoint);
    // Decoded settings hold class instances (Duration) that a copied plain object would break.
    if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) return value;
    const id = typeof value.instanceId === "string" ? renamed.get(value.instanceId) : undefined;
    if (id !== undefined && typeof value.model === "string") {
      const model = value.model.startsWith(LEGACY_MODEL_PREFIX)
        ? value.model.slice(LEGACY_MODEL_PREFIX.length)
        : value.model;
      return { instanceId: id, model };
    }
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, repoint(entry)]));
  };
  const { providerInstances: _instances, ...rest } = settings;
  return {
    settings: {
      ...(repoint(rest) as Omit<ServerSettings, "providerInstances">),
      providerInstances: instances as ServerSettings["providerInstances"],
    },
    secretMoves,
  };
}
