/**
 * 职责：「始终」许可的身份与比较：项目路径、运行名称、脚本内容摘要三元组（I33）。
 * 边界：纯函数与哈希，不读数据库；runStore 用 consentKeyOf 生成主键，服务用 scriptDigest 算摘要。
 * 不变量：脚本任意一字节不同则摘要不同；三元组任一项不同即不命中；摘要只由脚本正文决定。
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- 摘要需要 node:crypto
import * as NodeCrypto from "node:crypto";

export interface WorkflowConsent {
  readonly projectPath: string;
  readonly workflowName: string;
  readonly scriptDigest: string;
}

/** 脚本正文的 SHA-256；保存、审批与续跑都用同一个函数算摘要。 */
export const scriptDigest = (source: string): string =>
  NodeCrypto.createHash("sha256").update(source, "utf8").digest("hex");

/** 三元的稳定主键，用于许可表的唯一约束。 */
export const consentKeyOf = (consent: WorkflowConsent): string =>
  JSON.stringify([consent.projectPath, consent.workflowName, consent.scriptDigest]);

/** 只有三项逐一相等才算同一个许可；任何一项变化都必须重新询问。 */
export const consentMatches = (stored: WorkflowConsent, candidate: WorkflowConsent): boolean =>
  stored.projectPath === candidate.projectPath &&
  stored.workflowName === candidate.workflowName &&
  stored.scriptDigest === candidate.scriptDigest;
