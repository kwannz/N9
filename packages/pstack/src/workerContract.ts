// 职责：解析 vendor/worker.md，提供流程模式委派时内联到子任务指令首部的 worker 契约。
// 边界：只暴露原文、前言和 9 条规则；如何注入委派消息属于 P32 的服务层。
// 不变量：规则条数恒为 9，原文缺条或多条都抛错，防止契约在同步中悄然缩水。

import workerMarkdown from "../vendor/worker.md.txt?raw";

export const WORKER_CONTRACT_RULE_COUNT = 9;

const RULE_PATTERN = /^- (.*)$/u;

export interface WorkerContractRule {
  readonly number: number;
  readonly text: string;
}

export interface WorkerContract {
  /** 规则之前的“You are working for the operator”前言。 */
  readonly intro: string;
  readonly rules: ReadonlyArray<WorkerContractRule>;
  /** 归一化后的完整原文，供逐字内联。 */
  readonly text: string;
}

const parseError = (reason: string): Error =>
  new Error(`Cannot parse pstack worker contract: ${reason}`);

export function parseWorkerContract(markdown: string): WorkerContract {
  const text = markdown.replace(/\r\n?/gu, "\n");
  const lines = text.split("\n");
  const starts: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (RULE_PATTERN.test(lines[index] ?? "")) starts.push(index);
  }
  if (starts.length !== WORKER_CONTRACT_RULE_COUNT) {
    throw parseError(`expected ${WORKER_CONTRACT_RULE_COUNT} rules but found ${starts.length}`);
  }

  const rules = starts.map((start, position): WorkerContractRule => {
    const end = starts[position + 1] ?? lines.length;
    const ruleText = RULE_PATTERN.exec(lines[start] ?? "")?.[1];
    if (ruleText === undefined) {
      throw parseError(`rule at line ${start + 1} is not readable`);
    }
    return {
      number: position + 1,
      text: [ruleText, ...lines.slice(start + 1, end)].join("\n").trim(),
    };
  });
  return {
    intro: lines
      .slice(0, starts[0] ?? lines.length)
      .join("\n")
      .trim(),
    rules,
    text: text.trim(),
  };
}

export const WORKER_CONTRACT: WorkerContract = parseWorkerContract(workerMarkdown);
