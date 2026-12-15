// 职责：把 harness-core 的上下文纯函数绑定到 Pi 的 context 事件：冻结前缀、懒加载规则、追加提醒。
// 边界：本文件只持有回合状态并做事件适配；文件读取、Pi 注册与协议发送由调用方注入和接线。
// 不变量：前缀在构造时冻结一次；提醒只追加到最新用户消息或工具结果；未命中规则永不读取；
// 并发 noteRead 串行生效，session_compact 后规则交付状态与待激活来源一起重置。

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
  type InstructionEntry,
  type InstructionReader,
  type InstructionRoots,
  type InstructionSection,
  type PathGatedRule,
  type PathGatedRuleSource,
  type PiMessageLike,
  type StaticPrefixParts,
  type TurnCacheRecord,
  type TurnCacheUsage,
} from "@n9tools/harness-core/context";

export interface T4ContextBindingOptions {
  readonly workspaceRoot: string;
  readonly userInstructionRoots?: readonly string[] | undefined;
  readonly staticPrefix?: StaticPrefixParts | undefined;
  /** 入口指令文件（绝对路径）；其 @path 引用按 I6 递归加载。 */
  readonly entryInstructionPaths?: readonly (string | InstructionEntry)[] | undefined;
  /** `@~/x` 引用的展开目录。 */
  readonly homeDir?: string | undefined;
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

/** 附加到同一条 <system-reminder> 的动态正文；只有成功写入消息后才调用 commit。 */
export interface T4ContextReminder {
  readonly body: string;
  commit(): void;
}

/**
 * Pi context 事件的绑定对象。`noteRead` 可在工具结果到达时异步调用，`onContext` 保持同步，
 * 只把已经加载好的规则与调用方传入的动态提醒渲染成一条提醒。
 */
export class T4ContextBinding {
  readonly prefix: FrozenStaticPrefix;
  private readonly roots: InstructionRoots;
  private readonly reader: InstructionReader;
  private readonly entryInstructionPaths: readonly (string | InstructionEntry)[];
  private readonly homeDir: string | undefined;
  private readonly initialRuleSources: readonly PathGatedRuleSource[];
  private pendingSources: PathGatedRuleSource[];
  private instructionSections: readonly InstructionSection[] = [];
  private undeliveredRules: readonly PathGatedRule[] = [];
  private readonly deliveredRuleIds = new Set<string>();
  private readonly diagnostics: InstructionDiagnostic[] = [];
  private readonly cache: CacheObservationLog = createCacheObservationLog();
  private ruleGeneration = 0;
  private noteReadChain: Promise<void> = Promise.resolve();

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
    this.homeDir = options.homeDir;
    this.initialRuleSources = [...(options.ruleSources ?? [])];
    this.pendingSources = [...this.initialRuleSources];
  }

  get workspaceRoot(): string {
    return this.roots.workspaceRoot;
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
    const loaded = await loadInstructionTree(
      this.reader,
      this.roots,
      this.entryInstructionPaths,
      this.homeDir === undefined ? {} : { homeDir: this.homeDir },
    );
    this.instructionSections = loaded.sections;
    this.diagnostics.push(...loaded.diagnostics);
    return loaded.diagnostics;
  }

  /** 压缩或新会话后重新允许交付规则，并恢复全部待激活来源。 */
  reset(): void {
    this.ruleGeneration += 1;
    this.deliveredRuleIds.clear();
    this.pendingSources = [...this.initialRuleSources];
    this.undeliveredRules = [];
  }

  /**
   * 工具结果到达后调用。只有命中某条规则时才读取该规则文件；并发调用按到达顺序串行执行，
   * 避免同一规则被两次同时激活并重复交付。
   */
  noteRead(absolutePath: string): Promise<void> {
    const next = this.noteReadChain.then(() => this.processNoteRead(absolutePath));
    this.noteReadChain = next.catch(() => undefined);
    return next;
  }

  private async processNoteRead(absolutePath: string): Promise<void> {
    const generation = this.ruleGeneration;
    if (this.pendingSources.length === 0) return;
    const loaded = await loadActivePathRules(this.reader, this.roots, this.pendingSources, [
      absolutePath,
    ]);
    if (generation !== this.ruleGeneration) return;
    this.diagnostics.push(...loaded.diagnostics);
    const failedSourceFiles = new Set(
      loaded.diagnostics
        .filter((diagnostic) => diagnostic.code === "missing" || diagnostic.code === "outside-root")
        .map((diagnostic) => diagnostic.path),
    );
    const matchedIds = new Set(loaded.active.map((rule) => rule.id));
    for (const source of this.pendingSources) {
      if (failedSourceFiles.has(source.file)) matchedIds.add(source.id);
    }
    // 命中但读取失败的来源与成功激活的一样移出队列，避免重复 IO 与诊断膨胀。
    this.pendingSources = this.pendingSources.filter((source) => !matchedIds.has(source.id));
    if (loaded.active.length === 0) return;

    const queuedIds = new Set(this.undeliveredRules.map((rule) => rule.id));
    const activated = loaded.active.filter(
      (rule) => !this.deliveredRuleIds.has(rule.id) && !queuedIds.has(rule.id),
    );
    if (activated.length > 0) {
      this.undeliveredRules = [...this.undeliveredRules, ...activated];
    }
  }

  /**
   * 下一条用户消息或工具结果能承载时，把待交付规则与调用方动态提醒渲染成一条
   * <system-reminder>。没有可追加目标时保持全部状态不变，等待下一次上下文事件。
   */
  onContext(
    event: T4ContextEvent,
    extras: ReadonlyArray<T4ContextReminder> = [],
  ): T4ContextResult | undefined {
    const parts: string[] = [];
    const commits: Array<() => void> = [];
    if (this.undeliveredRules.length > 0) {
      const rules = this.undeliveredRules;
      parts.push(renderPathRulesReminder(rules));
      commits.push(() => {
        const delivered = new Set(rules.map((rule) => rule.id));
        for (const rule of rules) this.deliveredRuleIds.add(rule.id);
        this.undeliveredRules = this.undeliveredRules.filter((rule) => !delivered.has(rule.id));
      });
    }
    for (const extra of extras) {
      if (extra.body.trim() === "") continue;
      parts.push(extra.body);
      commits.push(extra.commit);
    }
    if (parts.length === 0) return undefined;
    const reminder = renderSystemReminder(parts.join("\n\n"));
    const messages = appendSystemReminder(event.messages, reminder);
    if (messages === undefined) return undefined;
    for (const commit of commits) commit();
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
