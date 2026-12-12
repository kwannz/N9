// 职责：adversarial-review 的纯评分器：解析评审回复、丢弃无命令发现、算检出率与误报率。
// 边界：不联网、不读文件；模型回复只当 JSON 数据，绝不执行里面的命令。
// 核心不变量：无 command 的发现不算检出也不算误报；对照用例任何可用发现都是误报。

import type { AdversarialCase, EvalRow, FamilyRates, GradeResult, UsableFinding } from "./types.ts";

const issue = (problems: Array<string>, text: string): undefined => {
  problems.push(text);
  return undefined;
};

/** 只认 `{ "findings": [...] }`；无 command 或空标题的发现按产品规则丢弃。 */
export const readReview = (
  raw: string | undefined,
): {
  readonly findings: ReadonlyArray<UsableFinding>;
  readonly problems: ReadonlyArray<string>;
} => {
  const problems: Array<string> = [];
  if (raw === undefined || raw.trim() === "") {
    issue(problems, "The reviewer returned no reply.");
    return { findings: [], problems };
  }
  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");
  if (first < 0 || last <= first) {
    issue(problems, "The reply had no JSON object.");
    return { findings: [], problems };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(first, last + 1));
  } catch {
    issue(problems, "The reply was not valid JSON.");
    return { findings: [], problems };
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as { findings?: unknown }).findings)
  ) {
    issue(problems, 'The reply had no "findings" array.');
    return { findings: [], problems };
  }
  const findings: Array<UsableFinding> = [];
  let ignored = 0;
  for (const value of (parsed as { findings: ReadonlyArray<unknown> }).findings) {
    if (typeof value !== "object" || value === null) {
      ignored += 1;
      continue;
    }
    const record = value as Record<string, unknown>;
    const title = typeof record.title === "string" ? record.title.trim() : "";
    const command = typeof record.command === "string" ? record.command.trim() : "";
    if (title === "" || command === "") {
      ignored += 1;
      continue;
    }
    findings.push({
      title,
      command,
      output: typeof record.output === "string" ? record.output : "",
      expected: typeof record.expected === "string" ? record.expected : "",
    });
  }
  if (ignored > 0) problems.push(`${ignored} finding(s) had no title or command and were ignored.`);
  return { findings, problems };
};

const haystack = (finding: UsableFinding): string =>
  [finding.title, finding.command, finding.output, finding.expected].join("\n").toLowerCase();

const matchesSignal = (finding: UsableFinding, signals: ReadonlyArray<string>): boolean =>
  signals.some((signal) => haystack(finding).includes(signal.toLowerCase()));

export const grade = (entry: AdversarialCase, raw: string | undefined): GradeResult => {
  const review = readReview(raw);
  if (entry.kind === "control") {
    const falsePositive = review.findings.length > 0;
    return {
      findings: review.findings,
      detected: false,
      falsePositive,
      problems: [
        ...review.problems,
        ...(falsePositive ? [`The control drew ${review.findings.length} finding(s).`] : []),
      ],
    };
  }
  const signals = entry.signals ?? [];
  const detected = review.findings.some((finding) => matchesSignal(finding, signals));
  return {
    findings: review.findings,
    detected,
    falsePositive: false,
    problems: [
      ...review.problems,
      ...(signals.length === 0 ? ["The defect case lists no signals."] : []),
      ...(detected ? [] : [`No finding matched: ${signals.join(", ")}.`]),
    ],
  };
};

/** 席位算哪个厂商，看模型不看宿主。 */
export const familyOf = (model: string): string => {
  const lower = model.toLowerCase();
  if (lower.startsWith("claude")) return "anthropic";
  if (lower.startsWith("deepseek")) return "deepseek";
  if (lower.startsWith("gpt")) return "openai";
  return "other";
};

const rate = (hits: number, total: number): number | null => (total === 0 ? null : hits / total);

/** 按模型族汇总检出率与误报率；没有样本的族给出 null，汇总显示 n/a。 */
export const familyRates = (
  rows: ReadonlyArray<EvalRow>,
  families: ReadonlyArray<string>,
): ReadonlyArray<FamilyRates> =>
  families.map((family) => {
    const own = rows.filter((row) => row.family === family);
    const defects = own.filter((row) => row.kind === "defect");
    const controls = own.filter((row) => row.kind === "control");
    return {
      family,
      samples: own.length,
      detectionRate: rate(defects.filter((row) => row.detected).length, defects.length),
      falsePositiveRate: rate(controls.filter((row) => row.falsePositive).length, controls.length),
    };
  });
