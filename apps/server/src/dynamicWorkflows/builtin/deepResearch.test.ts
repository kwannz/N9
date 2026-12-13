// 职责：内置 deep-research 脚本的单元测试：预检、真实 QuickJS 运行时里的分类、引用与差异化处理。
// 边界：不调用真实模型；替身代理按阶段返回固定结果，运行环境是 packages/dynamic-workflow 的隔离解释器。
// 不变量：正文只含 support 且有来源的结论；refute 不进正文；unclear 与核对失败只出现在「未核实」。
import { describe, expect, it } from "vite-plus/test";

import type {
  AgentOutcome,
  AgentPort,
  AgentRequest,
  JsonValue,
} from "@t4tools/dynamic-workflow/hooks";
import { preflight } from "@t4tools/dynamic-workflow/preflight";
import { runWorkflow, type DynamicWorkflowRunResult } from "@t4tools/dynamic-workflow/runtime";

import { readBuiltinDeepResearchSource } from "../builtin.ts";

const ok = (value: JsonValue): AgentOutcome => ({ status: "ok", value });
const skipped: AgentOutcome = { status: "null", reason: "no result" };

const CANBERRA_SOURCE = {
  title: "Capital record",
  url: "https://example.org/canberra",
  quote: "Canberra has been the capital of Australia since 1927.",
};
const CANBERRA_SECOND_SOURCE = {
  title: "Parliament record",
  url: "https://example.org/canberra-parliament",
  quote: "Parliament sits in Canberra.",
};
const SYDNEY_SOURCE = {
  title: "City history",
  url: "https://example.org/sydney",
  quote: "Sydney is the largest city; the capital is Canberra.",
};
const POPULATION_SOURCE = {
  title: "Population estimates",
  url: "https://example.org/population",
  quote: "Estimates vary and do not settle the exact population.",
};

/** 替身核对代理的“实际打开过的页面”：从提示词列出的来源行里取回 URL 与标题。 */
const verifiedSourcesOf = (
  prompt: string,
): Array<{ readonly url: string; readonly title?: string }> => {
  const seen = new Set<string>();
  const sources: Array<{ readonly url: string; readonly title?: string }> = [];
  for (const line of prompt.split("\n")) {
    const match = /^- (https?:\/\/\S+)(?: \((.*)\))?$/u.exec(line.trim());
    if (match === null || match[1] === undefined) continue;
    const url = match[1];
    if (seen.has(url)) continue;
    seen.add(url);
    sources.push({ url, ...(match[2] === undefined ? {} : { title: match[2] }) });
  }
  return sources;
};

const CANBERRA = "Canberra is the capital of Australia";
const SYDNEY = "Sydney is the capital of Australia";
const POPULATION = "Canberra has a population over one million";
const PURPOSE_BUILT = "The capital was purpose-built";

/** 按阶段回答的替身代理；verify 返回 null 时模拟核对未完成。 */
function scriptedAgents(options: {
  readonly verifyAllSkipped?: boolean;
  readonly researchSkippedLabel?: string;
  readonly prompts?: Array<string>;
}): AgentPort {
  return {
    agent: (request: AgentRequest): Promise<AgentOutcome> => {
      options.prompts?.push(request.prompt);
      if (request.options.phase === "Plan") {
        return Promise.resolve(ok({ angles: ["alpha", "beta", "gamma"] }));
      }
      if (request.options.phase === "Research") {
        const label = request.options.label ?? "";
        if (label === options.researchSkippedLabel) return Promise.resolve(skipped);
        if (label === "alpha") {
          return Promise.resolve(
            ok({
              claims: [
                { claim: CANBERRA, sources: [CANBERRA_SOURCE, CANBERRA_SECOND_SOURCE] },
                { claim: SYDNEY, sources: [SYDNEY_SOURCE] },
              ],
            }),
          );
        }
        return Promise.resolve(
          ok({
            claims: [
              { claim: POPULATION, sources: [POPULATION_SOURCE] },
              { claim: PURPOSE_BUILT, sources: [] },
            ],
          }),
        );
      }
      if (request.options.phase === "Verify") {
        if (options.verifyAllSkipped === true) return Promise.resolve(skipped);
        if (request.prompt.includes(SYDNEY)) {
          return Promise.resolve(ok({ vote: "refute", reason: "sources name Canberra" }));
        }
        if (request.prompt.includes(POPULATION)) {
          return Promise.resolve(ok({ vote: "unclear", reason: "estimates conflict" }));
        }
        // 核对代理只报告它实际打开过的 URL：替身把提示词里给的来源当作已核对。
        return Promise.resolve(
          ok({
            vote: "support",
            reason: "two sources agree",
            sources: verifiedSourcesOf(request.prompt),
          }),
        );
      }
      return Promise.resolve({ status: "error", message: "unexpected agent" });
    },
  };
}

const sectionOf = (report: string, title: string): string => {
  const start = report.indexOf(`## ${title}`);
  if (start === -1) return "";
  const bodyStart = report.indexOf("\n", start);
  const next = report.indexOf("\n## ", bodyStart + 1);
  return report.slice(bodyStart + 1, next === -1 ? undefined : next).trim();
};

const run = async (input: {
  readonly args: JsonValue;
  readonly agentPort?: AgentPort;
  readonly logs?: Array<string>;
}): Promise<{ readonly result: DynamicWorkflowRunResult; readonly report: string }> => {
  const result = await runWorkflow({
    script: readBuiltinDeepResearchSource(),
    args: input.args,
    filename: "deepResearch.js",
    agentPort: input.agentPort ?? scriptedAgents({}),
    ...(input.logs === undefined
      ? {}
      : {
          hooks: {
            onLog: (event: { readonly message: string }) => input.logs!.push(event.message),
          },
        }),
  });
  return { result, report: typeof result.value === "string" ? result.value : "" };
};

describe("the built-in deep-research script", () => {
  it("preflights with literal meta and the progress phases", () => {
    const prepared = preflight(readBuiltinDeepResearchSource(), { filename: "deepResearch.js" });
    expect(prepared.meta.name).toBe("deep-research");
    expect(prepared.meta.description.length).toBeGreaterThan(0);
    expect(prepared.meta.phases?.map((phase) => phase.title)).toEqual([
      "Plan",
      "Research",
      "Verify",
      "Report",
    ]);
  });

  it("puts only supported, cited claims in the body and files the rest as unverified", async () => {
    const logs: Array<string> = [];
    const { result, report } = await run({
      args: { question: "What is the capital of Australia?" },
      agentPort: scriptedAgents({ researchSkippedLabel: "beta" }),
      logs,
    });

    expect(result.status).toBe("completed");
    const findings = sectionOf(report, "Findings");
    const sources = sectionOf(report, "Sources");
    const unverified = sectionOf(report, "Unverified");

    expect(findings).toContain(CANBERRA);
    expect(findings).toContain("[1][2]");
    expect(findings).not.toContain(SYDNEY);
    expect(findings).not.toContain(POPULATION);
    expect(sources).toContain(`[1] Capital record: ${CANBERRA_SOURCE.url}`);
    expect(sources).toContain(`[2] Parliament record: ${CANBERRA_SECOND_SOURCE.url}`);
    expect(sources).not.toContain(POPULATION_SOURCE.url);
    expect(unverified).toContain(POPULATION);
    expect(unverified).toContain("verification was unclear");
    expect(unverified).toContain(PURPOSE_BUILT);
    expect(unverified).toContain("no citable source URL");
    expect(report).not.toMatch(/disproven|debunked|refuted/iu);
    expect(report).toContain("Skipped angles: beta");
    expect(logs.some((line) => line.includes('Skipped angle "beta"'))).toBe(true);
  });

  it("resolves every finding citation to a listed source with an http(s) URL", async () => {
    const { report } = await run({ args: { question: "What is the capital of Australia?" } });
    const findings = sectionOf(report, "Findings");
    const sources = sectionOf(report, "Sources");
    const sourceLines = sources.split("\n").filter((line) => /^\[\d+\] /u.test(line));
    const cited = [...findings.matchAll(/\[(\d+)\]/gu)].map((match) => Number(match[1]));
    expect(cited.length).toBeGreaterThan(0);
    for (const number of cited) {
      expect(number).toBeGreaterThanOrEqual(1);
      expect(number).toBeLessThanOrEqual(sourceLines.length);
    }
    for (const line of sourceLines) {
      expect(line).toMatch(/^\[\d+\] .+: https?:\/\//u);
    }
  });

  it("cites only the sources the verifier reports, never a URL the researcher invented", async () => {
    const fakeUrl = "https://fake.example/paper";
    const realUrl = "https://real.example/record";
    const agentPort: AgentPort = {
      agent: (request) => {
        if (request.options.phase === "Plan") return Promise.resolve(ok({ angles: ["alpha"] }));
        if (request.options.phase === "Research") {
          return Promise.resolve(
            ok({
              claims: [
                {
                  claim: CANBERRA,
                  sources: [{ title: "Fabricated", url: fakeUrl, quote: "quote" }],
                },
              ],
            }),
          );
        }
        if (request.options.phase === "Verify") {
          return Promise.resolve(
            ok({
              vote: "support",
              reason: "confirmed elsewhere",
              sources: [{ title: "Real record", url: realUrl }],
            }),
          );
        }
        return Promise.resolve({ status: "error", message: "unexpected agent" });
      },
    };
    const { report } = await run({
      args: { question: "What is the capital of Australia?" },
      agentPort,
    });
    const sources = sectionOf(report, "Sources");
    expect(sources).toContain(realUrl);
    expect(sources).not.toContain(fakeUrl);
    expect(sectionOf(report, "Findings")).toContain("[1]");
  });

  it("moves citation-like brackets inside a claim out of the citation syntax", async () => {
    const agentPort: AgentPort = {
      agent: (request) => {
        if (request.options.phase === "Plan") return Promise.resolve(ok({ angles: ["alpha"] }));
        if (request.options.phase === "Research") {
          return Promise.resolve(
            ok({
              claims: [{ claim: `${CANBERRA} [42]`, sources: [CANBERRA_SOURCE] }],
            }),
          );
        }
        if (request.options.phase === "Verify") {
          return Promise.resolve(
            ok({ vote: "support", reason: "checked", sources: [{ url: CANBERRA_SOURCE.url }] }),
          );
        }
        return Promise.resolve({ status: "error", message: "unexpected agent" });
      },
    };
    const { report } = await run({
      args: { question: "What is the capital of Australia?" },
      agentPort,
    });
    const findings = sectionOf(report, "Findings");
    expect(findings).toContain("(42)");
    expect(findings).not.toContain("[42]");
    const sources = sectionOf(report, "Sources");
    const sourceLines = sources.split("\n").filter((line) => /^\[\d+\] /u.test(line));
    const cited = [...findings.matchAll(/\[(\d+)\]/gu)].map((match) => Number(match[1]));
    expect(cited).toEqual([1]);
    expect(cited.every((number) => number >= 1 && number <= sourceLines.length)).toBe(true);
  });

  it("keeps every claim out of the body when verification never completes", async () => {
    const { report } = await run({
      args: { question: "What is the capital of Australia?" },
      agentPort: scriptedAgents({ verifyAllSkipped: true }),
    });
    expect(sectionOf(report, "Findings")).toContain("No claim passed verification.");
    expect(sectionOf(report, "Unverified")).toContain("verification did not complete");
    expect(sectionOf(report, "Unverified")).toContain(CANBERRA);
    expect(report).not.toMatch(/disproven|debunked|refuted/iu);
  });

  it("starts no agent and explains the usage when the question is missing", async () => {
    const prompts: Array<string> = [];
    const { result, report } = await run({
      args: {},
      agentPort: scriptedAgents({ prompts }),
    });
    expect(result.status).toBe("completed");
    expect(result.agentCalls).toBe(0);
    expect(prompts).toEqual([]);
    expect(report).toContain("/deep-research <question>");
  });

  it("accepts the question as a bare string or under query", async () => {
    const argsList: ReadonlyArray<JsonValue> = [
      "What is the capital of Australia?",
      { query: "What is the capital of Australia?" },
    ];
    for (const args of argsList) {
      const { result, report } = await run({ args });
      expect(result.status).toBe("completed");
      expect(report).toContain("What is the capital of Australia?");
    }
  });

  it("passes an odd question through unchanged and normalizes whitespace", async () => {
    const question = 'A "quoted" `tick` </script> and 漢字\nsecond line';
    const prompts: Array<string> = [];
    const { result, report } = await run({
      args: { question },
      agentPort: scriptedAgents({ prompts }),
    });
    expect(result.status).toBe("completed");
    expect(report).toContain('A "quoted" `tick` </script> and 漢字 second line');
    expect(prompts.some((prompt) => prompt.includes(question.replace(/\s+/gu, " ")))).toBe(true);
  });

  it("keeps the twelfth claim's sources when research returns more claims than the cap", async () => {
    const claims = Array.from({ length: 20 }, (_, index) => ({
      claim: `claim-${index + 1}`,
      sources: [
        {
          title: `source ${index + 1}`,
          url: `https://example.org/claim-${index + 1}`,
          quote: `quote ${index + 1}`,
        },
      ],
    }));
    const angles = ["alpha", "beta", "gamma", "delta", "epsilon"];
    const agentPort: AgentPort = {
      agent: (request) => {
        if (request.options.phase === "Plan") {
          return Promise.resolve(ok({ angles }));
        }
        if (request.options.phase === "Research") {
          const index = angles.indexOf(request.options.label ?? "");
          return Promise.resolve(ok({ claims: claims.slice(index * 4, index * 4 + 4) }));
        }
        if (request.options.phase === "Verify") {
          return Promise.resolve(
            ok({ vote: "support", reason: "checked", sources: verifiedSourcesOf(request.prompt) }),
          );
        }
        return Promise.resolve({ status: "error", message: "unexpected agent" });
      },
    };
    const { result, report } = await run({
      args: { question: "What is the capital of Australia?" },
      agentPort,
    });
    expect(result.status).toBe("completed");
    expect(sectionOf(report, "Findings")).toContain("claim-12");
    expect(sectionOf(report, "Sources")).toContain("https://example.org/claim-12");
    expect(sectionOf(report, "Unverified")).not.toContain("claim-12");
    // The cap drops claims past the twelfth entirely.
    expect(report).not.toContain("claim-13");
  });

  it("produces the same report for the same inputs and agent results", async () => {
    const args = { question: "What is the capital of Australia?" };
    const first = await run({ args });
    const second = await run({ args });
    expect(first.report).toBe(second.report);
  });
});
