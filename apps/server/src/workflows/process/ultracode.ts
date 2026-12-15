// 职责：Ultracode 严格度画像：读取模型上的布尔描述符，展开各 playbook 阶段并约束路由。
// 边界：纯逻辑，不启动 workflow、不读设置；Workflows 开关与模型能力由调用方注入。
// 核心不变量：开关为 true 才开启（显式选择、旧 effort 档位或目录默认值）；Workflows 关闭只降级；
// 展开只改名实现阶段并强制验证阶段的 interrogate，不改写阶段指令文本。

import type {
  ModelCapabilities,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
} from "@n9tools/contracts";

import type { Gate, PhaseDefinition } from "./phase.ts";
import type { RouteOptions } from "./router.ts";

/** 与 Claude 模型能力、N9 Harness 能力、shared/model 的旧档位兼容逻辑共用同一个 id。 */
export const ULTRACODE_OPTION_ID = "ultracode";

/** 会产出代码提交的阶段 id：Ultracode 把它们改名为 arena/swarm 真跑并行候选。 */
const IMPLEMENTATION_PHASE_IDS: ReadonlySet<string> = new Set([
  "implement",
  "migrate",
  "fix",
  "build",
]);
/** 验证阶段 id：Ultracode 追加强制 interrogate；已有 interrogate 的阶段统一为画像的席位数。 */
const VERIFICATION_PHASE_IDS: ReadonlySet<string> = new Set([
  "verify",
  "value",
  "adversarial",
  "remeasure",
  "loop",
]);

/** 画像要求两席；实际完成数由各门禁的 gate.reviewers 自己比较，interrogate 不硬编码。 */
const ULTRACODE_INTERROGATE_REVIEWERS = 2;

export type UltracodeImplementation = "arena" | "swarm";

/** 必须是布尔描述符；同名的 select 档位（旧 Claude manifest）不算开关。 */
const ultracodeDescriptor = (
  capabilities: ModelCapabilities | null | undefined,
): Extract<ProviderOptionDescriptor, { readonly type: "boolean" }> | undefined =>
  capabilities?.optionDescriptors?.find(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { readonly type: "boolean" }> =>
      descriptor.id === ULTRACODE_OPTION_ID && descriptor.type === "boolean",
  );

const hasUltracodeDescriptor = (capabilities: ModelCapabilities | null | undefined): boolean =>
  ultracodeDescriptor(capabilities) !== undefined;

/**
 * 开关的判定与输入框显示保持一致：显式选择优先；旧 Claude 档位 `effort: "ultracode"`
 * 等价于这个开关；没有显式值时采用描述符的目录默认值。字符串 "true" 不算开启。
 */
const ultracodeSelected = (
  capabilities: ModelCapabilities | null | undefined,
  options: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): boolean => {
  const explicit = options?.find((option) => option.id === ULTRACODE_OPTION_ID);
  if (explicit !== undefined) return explicit.value === true;
  if (options?.some((option) => option.id === "effort" && option.value === "ultracode") === true) {
    return true;
  }
  return ultracodeDescriptor(capabilities)?.currentValue === true;
};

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
  if (
    !hasUltracodeDescriptor(input.capabilities) ||
    !ultracodeSelected(input.capabilities, input.options)
  ) {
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
 * 各 playbook 的实现/验证阶段 id 不同（feature 的 implement/verify、refactoring 的
 * migrate/value、bug-fix 与 perf 的 fix 等），按角色表统一展开，而不是只认 feature。
 * 任何已有的 interrogate 门禁被替换，评审者数由画像统一为 2，避免两套标准并存。
 */
export function expandFeaturePhases(
  phases: ReadonlyArray<PhaseDefinition>,
  profile: ActiveUltracodeProfile,
): ReadonlyArray<PhaseDefinition> {
  return phases.map((phase) => {
    if (IMPLEMENTATION_PHASE_IDS.has(phase.id)) {
      return { ...phase, id: profile.implementation };
    }
    if (!VERIFICATION_PHASE_IDS.has(phase.id)) {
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

const ARENA_WINNER_BRIEF = (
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
