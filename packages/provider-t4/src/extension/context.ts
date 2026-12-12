// 职责：把 harness-core 的上下文纯函数绑定到 Pi 的 context 事件：冻结前缀、懒加载规则、追加提醒。
// 边界：本文件只持有回合状态并做事件适配；文件读取、Pi 注册与协议发送由调用方注入和接线。
// 不变量：前缀在构造时冻结一次；提醒只追加到最新用户消息或工具结果；未命中规则永不读取。

import {
  appendSystemReminder,
  createCacheObservationLog,
  freezeStaticPrefix,
  loadActivePathRules,
  loadInstructionTree,
  renderInstructionSections,
  renderPathRulesReminder,
  renderSystemReminder,
  type CacheObservationLog,
  type FrozenStaticPrefix,
  type InstructionDiagnostic,
  type InstructionReader,
  type InstructionRoots,
  type InstructionSection,
  type PathGatedRule,
  type PathGatedRuleSource,
  type PiMessageLike,
  type StaticPrefixParts,
  type TurnCacheRecord,
  type TurnCacheUsage,
} from "@t4tools/harness-core/context";

export interface T4ContextBindingOptions {
  readonly workspaceRoot: string;
  readonly userInstructionRoots?: readonly string[] | undefined;
  readonly staticPrefix?: StaticPrefixParts | undefined;
  /** 入口指令文件（绝对路径）；其 @path 引用按 I6 递归加载。 */
  readonly entryInstructionPaths?: readonly string[] | undefined;
  /** 路径门控规则；只有已读文件命中时才会读取规则正文。 */
  readonly ruleSources?: readonly PathGatedRuleSource[] | undefined;
  readonly reader: InstructionReader;
}

export interface T4ContextEvent {
  readonly messages: ReadonlyArray<PiMessageLike>;
}

export interface T4ContextResult {
  readonly messages: ReadonlyArray<PiMessageLike>;
}

/**
 * Pi context 事件的绑定对象。`loadInstructions` 与 `noteRead` 可在工具结果到达时异步调用，
 * `onContext` 保持同步，只把已经加载好的规则渲染成一条提醒。
 */
export class T4ContextBinding {
  readonly prefix: FrozenStaticPrefix;
  private readonly roots: InstructionRoots;
  private readonly reader: InstructionReader;
  private readonly entryInstructionPaths: readonly string[];
  private pendingSources: PathGatedRuleSource[];
  private instructionSections: readonly InstructionSection[] = [];
  private undeliveredRules: readonly PathGatedRule[] = [];
  private readonly deliveredRuleIds = new Set<string>();
  private readonly diagnostics: InstructionDiagnostic[] = [];
  private readonly cache: CacheObservationLog = createCacheObservationLog();

  constructor(options: T4ContextBindingOptions) {
    this.prefix = freezeStaticPrefix(options.staticPrefix ?? {});
    this.roots = {
      workspaceRoot: options.workspaceRoot,
      ...(options.userInstructionRoots === undefined
        ? {}
        : { userInstructionRoots: options.userInstructionRoots }),
    };
    this.reader = options.reader;
    this.entryInstructionPaths = options.entryInstructionPaths ?? [];
    this.pendingSources = [...(options.ruleSources ?? [])];
  }

  get instructionDiagnostics(): readonly InstructionDiagnostic[] {
    return this.diagnostics;
  }

  get cacheRecords(): readonly TurnCacheRecord[] {
    return this.cache.records;
  }

  get prefixStable(): boolean {
    return this.cache.prefixStable;
  }

  /** 静态前缀之后的分层指令文本；由 before_agent_start 一次性追加。 */
  get systemPromptAppend(): string {
    return renderInstructionSections(this.instructionSections);
  }

  async loadInstructions(): Promise<readonly InstructionDiagnostic[]> {
    const loaded = await loadInstructionTree(this.reader, this.roots, this.entryInstructionPaths);
    this.instructionSections = loaded.sections;
    this.diagnostics.push(...loaded.diagnostics);
    return loaded.diagnostics;
  }

  /**
   * 工具结果到达后调用。只有命中某条规则时才读取该规则文件，读取失败的诊断保留给调用方。
   */
  async noteRead(absolutePath: string): Promise<void> {
    if (this.pendingSources.length === 0) return;
    const loaded = await loadActivePathRules(this.reader, this.roots, this.pendingSources, [
      absolutePath,
    ]);
    this.diagnostics.push(...loaded.diagnostics);
    if (loaded.active.length === 0) return;

    const activated = loaded.active.filter((rule) => !this.deliveredRuleIds.has(rule.id));
    const activatedIds = new Set(loaded.active.map((rule) => rule.id));
    this.pendingSources = this.pendingSources.filter((source) => !activatedIds.has(source.id));
    if (activated.length > 0) {
      this.undeliveredRules = [...this.undeliveredRules, ...activated];
    }
  }

  /** 下一条用户消息或工具结果能承载时，把待交付规则渲染成 <system-reminder>。 */
  onContext(event: T4ContextEvent): T4ContextResult | undefined {
    if (this.undeliveredRules.length === 0) return undefined;
    const reminder = renderSystemReminder(renderPathRulesReminder(this.undeliveredRules));
    const messages = appendSystemReminder(event.messages, reminder);
    if (messages === undefined) return undefined;
    for (const rule of this.undeliveredRules) this.deliveredRuleIds.add(rule.id);
    this.undeliveredRules = [];
    return { messages };
  }

  /** 每轮结束时记录缓存读取、写入与前缀哈希；不改写任何缓存断点。 */
  observeUsage(usage: TurnCacheUsage = {}): TurnCacheRecord {
    return this.cache.record(this.prefix, usage);
  }
}

export function createT4ContextBinding(options: T4ContextBindingOptions): T4ContextBinding {
  return new T4ContextBinding(options);
}
