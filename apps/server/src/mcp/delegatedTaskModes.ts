import {
  type ModelSelection,
  OrchestratorMcpFailure,
  type OrchestratorMcpDelegateTaskInput,
  type OrchestratorMcpInteractionMode,
  type OrchestratorMcpRuntimeMode,
  type ProviderInteractionMode,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type RuntimeMode,
} from "@t4tools/contracts";
import { ACP_SESSION_MODE_OPTION_ID } from "@t4tools/provider-acp/server/sessionConfig";
import * as Effect from "effect/Effect";

/** How much a runtime mode allows, narrowest first. */
export function runtimeModeRank(mode: RuntimeMode): number {
  switch (mode) {
    case "approval-required":
      return 0;
    case "auto-accept-edits":
      return 1;
    case "auto":
      return 2;
    case "full-access":
      return 3;
  }
}

/** How much an interaction mode allows: plan, then default. */
export function interactionModeRank(mode: ProviderInteractionMode): number {
  return mode === "plan" ? 0 : 1;
}

/**
 * The mode a child runs at: the one asked for, never broader than its parent's.
 * An inherited mode the target provider does not offer steps down to the
 * broadest one it does; an explicitly requested one is refused instead.
 */
export function resolveRuntimeMode(
  parentMode: RuntimeMode,
  requested: OrchestratorMcpRuntimeMode | undefined,
  target?: {
    readonly modelSelection: ModelSelection;
    readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode> | undefined;
  },
): Effect.Effect<RuntimeMode, OrchestratorMcpFailure> {
  const inherited = requested === undefined || requested === "inherit";
  const resolved = inherited ? parentMode : requested;
  if (runtimeModeRank(resolved) > runtimeModeRank(parentMode)) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "runtime_mode_escalation_denied",
        message: `Child runtime mode ${resolved} is broader than parent mode ${parentMode}.`,
      }),
    );
  }
  const supported = target?.supportedRuntimeModes;
  if (supported === undefined || supported.length === 0 || supported.includes(resolved)) {
    return Effect.succeed(resolved);
  }
  if (!inherited) {
    return Effect.fail(
      new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Provider ${target?.modelSelection.instanceId} does not offer runtime mode ${resolved}, so it would run as approval-required. Use one of: ${supported.join(", ")}.`,
      }),
    );
  }
  return Effect.succeed(
    supported
      .filter((mode) => runtimeModeRank(mode) <= runtimeModeRank(resolved))
      .toSorted((left, right) => runtimeModeRank(right) - runtimeModeRank(left))[0] ??
      "approval-required",
  );
}

/** The same, for interaction modes. */
export function resolveInteractionMode(
  parentMode: ProviderInteractionMode,
  requested: OrchestratorMcpInteractionMode | undefined,
): Effect.Effect<ProviderInteractionMode, OrchestratorMcpFailure> {
  const resolved = requested === undefined || requested === "inherit" ? parentMode : requested;
  return interactionModeRank(resolved) > interactionModeRank(parentMode)
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "interaction_mode_escalation_denied",
          message: `Child interaction mode ${resolved} is broader than parent mode ${parentMode}.`,
        }),
      )
    : Effect.succeed(resolved);
}

/** True for the option that sets an agent's own session mode. */
const isAgentModePick = (
  selection: ProviderOptionSelection,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
) =>
  // The adapter applies the synthetic mode id whether or not the probe advertised it.
  selection.id === ACP_SESSION_MODE_OPTION_ID ||
  descriptors.some((descriptor) => descriptor.id === selection.id && descriptor.role === "mode");

/**
 * An agent's own session mode can skip the approvals a runtime mode asks for, and T4 cannot rank
 * it against one. So only a full-access caller may pick one. `held` is the selection the caller
 * already runs with or the thread already has; repeating it grants nothing new.
 */
export function refuseAgentModePick(input: {
  readonly callerRuntimeMode: RuntimeMode;
  readonly picked: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly descriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly held: ReadonlyArray<ProviderOptionSelection> | undefined;
}): Effect.Effect<void, OrchestratorMcpFailure> {
  if (input.callerRuntimeMode === "full-access") return Effect.void;
  const pick = input.picked?.find(
    (selection) =>
      isAgentModePick(selection, input.descriptors) &&
      !input.held?.some((held) => held.id === selection.id && held.value === selection.value),
  );
  return pick === undefined
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "runtime_mode_escalation_denied",
          message: `Option ${pick.id} sets the agent's own mode, which T4 cannot hold to ${input.callerRuntimeMode}. Only a full-access caller may set it; leave it out.`,
        }),
      );
}

/**
 * Options that carry a person's standing consent. The workflow permission trusts the thread's
 * Ultracode selection, so an agent may repeat what the thread already holds but must never set a
 * new value through `t4_thread_configure`; only the composer (a person's client) may.
 */
const HUMAN_CONSENT_OPTION_IDS: ReadonlySet<string> = new Set(["ultracode"]);

/** Ultracode's old spelling: an effort level that ran at xhigh and meant the same standing consent. */
export const LEGACY_ULTRACODE_EFFORT = "ultracode";

/**
 * 归一化旧档位别名：`effort: "ultracode"` 与布尔 `ultracode` 是同一条人的常设许可。
 * 守卫必须先归一化再比较，否则代理换一条拼写就能绕过；旧线程的许可也要能跨实例继承。
 * 与 shared 的 `withLegacyUltracodeEffort` 不同，这里不需要描述符：守卫不信任目标模型。
 */
export function withUltracodeConsentAlias(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  const legacy = options?.some(
    (selection) => selection.id === "effort" && selection.value === LEGACY_ULTRACODE_EFFORT,
  );
  if (options === undefined || legacy !== true) return options;
  const explicit = options.some((selection) => selection.id === "ultracode");
  return [
    ...options.map((selection) =>
      selection.id === "effort" && selection.value === LEGACY_ULTRACODE_EFFORT
        ? { id: "effort", value: "xhigh" }
        : selection,
    ),
    ...(explicit ? [] : [{ id: "ultracode", value: true }]),
  ];
}

/** 线程持有的 Ultracode 常设许可（旧档位别名也算）；没有时返回 undefined。 */
export const ultracodeConsentSelection = (
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
): ProviderOptionSelection | undefined =>
  withUltracodeConsentAlias(options)?.find(
    (selection) => selection.id === "ultracode" && selection.value === true,
  );

export function refuseHumanConsentPick(input: {
  readonly picked: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly held: ReadonlyArray<ProviderOptionSelection> | undefined;
}): Effect.Effect<void, OrchestratorMcpFailure> {
  const picked = withUltracodeConsentAlias(input.picked);
  const held = withUltracodeConsentAlias(input.held);
  const pick = picked?.find(
    (selection) =>
      HUMAN_CONSENT_OPTION_IDS.has(selection.id) &&
      !held?.some((option) => option.id === selection.id && option.value === selection.value),
  );
  return pick === undefined
    ? Effect.void
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "runtime_mode_escalation_denied",
          message: `Option ${pick.id} records a person's consent, which an agent cannot set on a thread. Ask the person to change it in the composer.`,
        }),
      );
}

/**
 * 人的常设许可不会因为一次未提及它的配置而被清掉：省略等于删除，同样需要人的客户端来做。
 * picked 没提到 consent 时补上线程持有的那个（旧档位别名写成新的布尔开关）。
 */
export const preserveHumanConsent = (
  picked: ReadonlyArray<ProviderOptionSelection> | undefined,
  held: ReadonlyArray<ProviderOptionSelection> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined => {
  const consent = ultracodeConsentSelection(held);
  if (consent === undefined) return picked;
  const named = withUltracodeConsentAlias(picked)?.some((selection) => selection.id === consent.id);
  return named === true ? picked : [...(picked ?? []), consent];
};

/** `options` without the agent's own mode, for work that starts where only full access may pick one. */
export const withoutAgentModePicks = (
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ProviderOptionSelection> | undefined =>
  options?.filter((selection) => !isAgentModePick(selection, descriptors));

/** Every option a provider instance advertises, across its models. */
export const providerOptionDescriptors = (
  provider:
    | {
        readonly models: ReadonlyArray<{
          readonly capabilities?:
            | { readonly optionDescriptors?: ReadonlyArray<ProviderOptionDescriptor> | undefined }
            | null
            | undefined;
        }>;
      }
    | undefined,
): ReadonlyArray<ProviderOptionDescriptor> =>
  provider?.models.flatMap((model) => model.capabilities?.optionDescriptors ?? []) ?? [];

/** The task as its child receives it, with the role the caller asked for. */
export function taskPrompt(input: OrchestratorMcpDelegateTaskInput): string {
  return input.role === undefined || input.role === "general"
    ? input.task
    : `Act as the ${input.role} sub-agent for this task.\n\n${input.task}`;
}
