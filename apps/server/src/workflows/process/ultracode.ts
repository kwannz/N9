// 职责：Ultracode 严格度画像：读取模型上的布尔描述符，展开 feature 阶段并约束路由。
// 边界：纯逻辑，不启动 workflow、不读设置；Workflows 开关与模型能力由调用方注入。
// 核心不变量：只有布尔描述符存在且选择为 true 才开启；Workflows 关闭时绝不展开，只给降级提示；
// 展开只改名实现阶段（runner 据 "arena" 真跑候选）并强制验证阶段的 interrogate，不改写阶段指令文本。

import type { ModelCapabilities, ProviderOptionSelection } from "@t4tools/contracts";

import type { Gate, PhaseDefinition } from "./phase.ts";
import type { RouteOptions } from "./router.ts";

/** 与 Claude 模型能力、T4 Harness 能力、shared/model 的旧档位兼容逻辑共用同一个 id。 */
export const ULTRACODE_OPTION_ID = "ultracode";

const FEATURE_IMPLEMENT_PHASE_ID = "implement";
const FEATURE_VERIFY_PHASE_ID = "verify";

/** 与 interrogate 内置定义一致：两个评审者，厂商不足两家时判 INCONCLUSIVE。 */
const ULTRACODE_INTERROGATE_REVIEWERS = 2;

export type UltracodeImplementation = "arena" | "swarm";

/** 必须是布尔描述符；同名的 select 档位（旧 Claude manifest）不算开关。 */
const hasUltracodeDescriptor = (capabilities: ModelCapabilities | null | undefined): boolean =>
  capabilities?.optionDescriptors?.some(
    (descriptor) => descriptor.id === ULTRACODE_OPTION_ID && descriptor.type === "boolean",
  ) === true;

/** 只认布尔 true；字符串 "true" 与缺失都不算开启。 */
const ultracodeSelected = (
  options: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): boolean =>
  options?.some((option) => option.id === ULTRACODE_OPTION_ID && option.value === true) === true;

/** Workflows 关闭时唯一允许的降级路径：不跑画像，只用 delegate_task 扇出。 */
export const ULTRACODE_WORKFLOWS_OFF_NOTICE =
  "Ultracode is on, but Workflows are off on this server. Turn on Settings → Labs → Workflows to run the process profile; until then Ultracode only fans out with delegate_task.";

export interface ActiveUltracodeProfile {
  readonly kind: "active";
  readonly implementation: UltracodeImplementation;
  readonly verification: { readonly gate: "interrogate"; readonly reviewers: number };
  readonly route: RouteOptions;
  /** 子任务沿用父线程的 ultracode 选择；委派合并选项时保留它。 */
  readonly childOptions: ReadonlyArray<ProviderOptionSelection>;
}

export type UltracodeProfile =
  | { readonly kind: "off" }
  | { readonly kind: "degraded"; readonly notice: string }
  | ActiveUltracodeProfile;

export interface UltracodeProfileInput {
  readonly capabilities: ModelCapabilities | null | undefined;
  readonly options: ReadonlyArray<ProviderOptionSelection> | null | undefined;
  readonly workflowsEnabled: boolean;
  /** 默认 arena（多候选）；切片边界清楚时由调用方选 swarm（切片并行）。 */
  readonly implementation?: UltracodeImplementation;
}

/**
 * 模型声明了布尔 ultracode 且线程选择为 true 才开启画像。
 * 开启但 Workflows 关闭时返回降级提示，绝不假装展开阶段。
 */
export function ultracodeProfile(input: UltracodeProfileInput): UltracodeProfile {
  if (!hasUltracodeDescriptor(input.capabilities) || !ultracodeSelected(input.options)) {
    return { kind: "off" };
  }
  if (!input.workflowsEnabled) {
    return { kind: "degraded", notice: ULTRACODE_WORKFLOWS_OFF_NOTICE };
  }
  return {
    kind: "active",
    implementation: input.implementation ?? "arena",
    verification: { gate: "interrogate", reviewers: ULTRACODE_INTERROGATE_REVIEWERS },
    route: { avoidDirect: true },
    childOptions: [{ id: ULTRACODE_OPTION_ID, value: true }],
  };
}

/**
 * 实现阶段改用 arena 或 swarm，验证阶段追加强制 interrogate；其余阶段与指令原样保留。
 * 任何已有的 interrogate 门禁被替换，评审者数由画像统一为 2，避免两套标准并存。
 */
export function expandFeaturePhases(
  phases: ReadonlyArray<PhaseDefinition>,
  profile: ActiveUltracodeProfile,
): ReadonlyArray<PhaseDefinition> {
  return phases.map((phase) => {
    if (phase.id === FEATURE_IMPLEMENT_PHASE_ID) {
      return { ...phase, id: profile.implementation };
    }
    if (phase.id !== FEATURE_VERIFY_PHASE_ID) {
      return phase;
    }
    const gates: ReadonlyArray<Gate> = [
      ...phase.gates.filter((gate) => gate.kind !== "interrogate"),
      { kind: "interrogate", reviewers: profile.verification.reviewers },
    ];
    return { ...phase, gates };
  });
}

/**
 * arena 的隐藏评分标准：只交给评审者，绝不写进候选指令。
 * 与 plan 2.3 的「最高严格度」一致：正确、最小、可验证、证据真实。
 */
export const ULTRACODE_RUBRIC: ReadonlyArray<string> = [
  "The change satisfies the task and every phase requirement.",
  "The commit is self-contained: it builds, and its tests cover the behavior.",
  "The change is the smallest that meets the requirement; no speculative abstraction.",
  "The summary cites real files, commits, or commands.",
];

export const ARENA_WINNER_BRIEF = (
  winner: { readonly index: number; readonly vendor: string; readonly commit: string },
  competitors: number,
): string =>
  [
    "You are continuing an Ultracode arena that already ran this phase in parallel worktrees.",
    `Candidate ${winner.index} (${winner.vendor}) won against ${competitors} candidate(s) with commit ${winner.commit}.`,
    `Bring that commit into this workspace with \`git cherry-pick ${winner.commit}\` and resolve any conflicts.`,
    "Then run the approved test script and return the phase result JSON as usual.",
  ].join("\n");

export const ARENA_NO_WINNER_BRIEF =
  "The Ultracode arena produced no winning commit. Implement this phase directly, then return the phase result JSON as usual.";

export interface UltracodeArenaSummary {
  readonly verdict: string;
  readonly note?: string | undefined;
  readonly winner?:
    | {
        readonly index: number;
        readonly vendor: string;
        readonly commit?: string | undefined;
      }
    | undefined;
  readonly candidates: ReadonlyArray<{
    readonly index: number;
    readonly vendor: string;
    readonly outcome: string;
    readonly score?: number | undefined;
  }>;
}

/** 有获胜提交就交接候选；否则返回带原因的兜底说明。 */
export const arenaHandoffBrief = (summary: UltracodeArenaSummary): string =>
  summary.winner?.commit === undefined
    ? ARENA_NO_WINNER_BRIEF
    : ARENA_WINNER_BRIEF(
        {
          index: summary.winner.index,
          vendor: summary.winner.vendor,
          commit: summary.winner.commit,
        },
        summary.candidates.length,
      );
