// 职责：先读后改判定与会话文件快照门：未读或磁盘哈希漂移时拒绝编辑。
// 边界：内容哈希是唯一判据；路径归一与快照存储分别由 fingerprint.ts 提供。
// 不变量：被接受的写入，其校验看到的内容哈希等于该会话最近一次读取或自身写入的哈希。

import {
  FingerprintTable,
  canonicalPath,
  formattingLineage,
  snapshotFile,
  snapshotFileIfPresent,
  type FileSnapshot,
  type FileSnapshotIo,
} from "./fingerprint.ts";

/** 模型可见的拒绝文案；登记在 apps/server/src/provider/modelVisibleSurface.ts。 */
export const N9_TOOL_CONTRACT_REJECTION_REASON =
  "FILE_UNEXPECTEDLY_MODIFIED_ERROR: File unread or modified externally on disk; read latest snapshot first.";

export type FileWriteTool = "edit" | "write";

export type RejectionCause = "unread" | "changed";

export type FileWriteAdmission =
  | { readonly admission: "allow" }
  | { readonly admission: "reject"; readonly cause: RejectionCause; readonly reason: string };

const rejection = (cause: RejectionCause): FileWriteAdmission => ({
  admission: "reject",
  cause,
  reason: N9_TOOL_CONTRACT_REJECTION_REASON,
});

/**
 * 只判定，不读写。新文件的 write 无需先读；改写既有文件的 edit/write
 * 必须有本会话快照，且快照哈希等于当前磁盘哈希。
 */
export function admitFileWrite(input: {
  readonly tool: FileWriteTool;
  readonly exists: boolean;
  readonly priorHash: string | undefined;
  readonly diskHash: string | undefined;
}): FileWriteAdmission {
  if (input.tool === "write" && !input.exists) return { admission: "allow" };
  if (input.priorHash === undefined) return rejection("unread");
  if (input.diskHash === undefined || input.priorHash !== input.diskHash) {
    return rejection("changed");
  }
  return { admission: "allow" };
}

export type FileWriteGateAdmission =
  | { readonly admission: "allow"; readonly canonicalPath: string }
  | {
      readonly admission: "reject";
      readonly canonicalPath: string;
      readonly cause: RejectionCause;
      readonly reason: string;
    };

/**
 * 会话快照门。调用方必须在写批次互斥区内调用 admit → 写入 → commitOwnWrite，
 * 这样校验与写入对同一文件是原子的。
 */
export class FileWriteGate {
  private readonly io: FileSnapshotIo;
  private readonly fingerprints: FingerprintTable;

  constructor(io: FileSnapshotIo, fingerprints?: FingerprintTable) {
    this.io = io;
    this.fingerprints = fingerprints ?? new FingerprintTable();
  }

  latest(sessionId: string, canonicalFilePath: string): string | undefined {
    return this.fingerprints.latest(sessionId, canonicalFilePath);
  }

  /** 解析规范路径：跨进程锁要在 admit 之前知道锁文件名。 */
  async resolve(input: { readonly path: string; readonly cwd: string }): Promise<string> {
    return canonicalPath({ path: input.path, cwd: input.cwd }, this.io);
  }

  async diskHash(path: string, cwd: string): Promise<string | undefined> {
    const identity = await canonicalPath({ path, cwd }, this.io);
    return (await snapshotFileIfPresent(identity, this.io))?.hash;
  }

  /** read 工具的 tool_result 阶段调用：记录此刻磁盘内容的哈希。 */
  async recordRead(input: {
    readonly sessionId: string;
    readonly path: string;
    readonly cwd: string;
  }): Promise<FileSnapshot> {
    const identity = await canonicalPath({ path: input.path, cwd: input.cwd }, this.io);
    const snapshot = await snapshotFile(identity, this.io);
    this.fingerprints.record(input.sessionId, identity, snapshot.hash);
    return snapshot;
  }

  async admit(input: {
    readonly sessionId: string;
    readonly tool: FileWriteTool;
    readonly path: string;
    readonly cwd: string;
  }): Promise<FileWriteGateAdmission> {
    const identity = await canonicalPath({ path: input.path, cwd: input.cwd }, this.io);
    const disk = await snapshotFileIfPresent(identity, this.io);
    const priorHash = this.fingerprints.latest(input.sessionId, identity);
    if (disk !== undefined && priorHash !== undefined && priorHash !== disk.hash) {
      // 自身写入后被自己的格式化命令改写：内容仍同谱系，刷新快照而不是要求重读。
      const lineage = this.fingerprints.latestLineage(input.sessionId, identity);
      if (lineage !== undefined && lineage === formattingLineage(disk.content)) {
        this.fingerprints.record(input.sessionId, identity, disk.hash, lineage);
      }
    }
    const decision = admitFileWrite({
      tool: input.tool,
      exists: disk !== undefined,
      priorHash: this.fingerprints.latest(input.sessionId, identity),
      diskHash: disk?.hash,
    });
    if (decision.admission === "reject") {
      return {
        admission: "reject",
        canonicalPath: identity,
        cause: decision.cause,
        reason: decision.reason,
      };
    }
    return { admission: "allow", canonicalPath: identity };
  }

  /**
   * 自身写入（含写入后格式化）完成后重新读盘取快照，而不是相信写入内容；
   * 这样紧接着的下一次编辑不会被误拒。
   */
  async commitOwnWrite(
    sessionId: string,
    canonicalFilePath: string,
  ): Promise<FileSnapshot | undefined> {
    const snapshot = await snapshotFileIfPresent(canonicalFilePath, this.io);
    if (snapshot === undefined) {
      this.fingerprints.forgetPath(sessionId, canonicalFilePath);
      return undefined;
    }
    this.fingerprints.record(
      sessionId,
      canonicalFilePath,
      snapshot.hash,
      formattingLineage(snapshot.content),
    );
    return snapshot;
  }

  forgetPath(sessionId: string, canonicalFilePath: string): void {
    this.fingerprints.forgetPath(sessionId, canonicalFilePath);
  }

  forgetSession(sessionId: string): void {
    this.fingerprints.forgetSession(sessionId);
  }
}
