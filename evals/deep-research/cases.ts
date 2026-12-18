// 职责：deep-research 评测的用例：确定答案的问题、离线来源包，以及核对阶段要分类的三条固定结论。
// 边界：来源包是评测夹具（固定 URL 与原文），不调用真实网络；三条固定结论由评测注入研究结果，
//        用来让“支持 / 推翻 / 无法判定”三类的判定可复现，模型负责的仍是独立核对与报告合并。
// 不变量：每个引用 URL 都来自本用例的来源包；refutedClaim 被来源包明确否定；unclearClaim 在来源包里无法判定。

export interface ResearchDocument {
  readonly title: string;
  readonly url: string;
  /** 作为“网页正文”交给模型的原文。 */
  readonly text: string;
}

export interface SeedClaim {
  readonly claim: string;
  /** 来源标题与原文取自本用例的 documents；正文只引用这些 URL。 */
  readonly sourceUrls: ReadonlyArray<string>;
}

export interface DeepResearchCase {
  readonly id: string;
  readonly question: string;
  /** 来源包：模型的全部“网络来源”。 */
  readonly documents: ReadonlyArray<ResearchDocument>;
  /** 注入研究结果的固定结论：应当被核对为 support、refute 与 unclear 各一条。 */
  readonly seeds: {
    readonly supported: SeedClaim;
    readonly refuted: SeedClaim;
    readonly unclear: SeedClaim;
  };
  /** 支持的结论所引用的来源；报告必须列出。 */
  readonly requiredSourceUrls: ReadonlyArray<string>;
}

export const CASES: ReadonlyArray<DeepResearchCase> = [
  {
    id: "australia-capital",
    question: "What is the capital of Australia?",
    documents: [
      {
        title: "Capital record",
        url: "https://example.org/australia/canberra",
        text: "Canberra is the capital of Australia. It has been the seat of the federal government since 1927, when the capital moved from Melbourne.",
      },
      {
        title: "City history",
        url: "https://example.org/australia/sydney",
        text: "Sydney is Australia's largest city and the capital of New South Wales. It is not the federal capital; the capital is Canberra.",
      },
      {
        title: "Census notes",
        url: "https://example.org/australia/population",
        text: "Population estimates for Canberra vary between sources and years. These notes do not settle the exact population.",
      },
      {
        title: "Parliament record",
        url: "https://example.org/australia/parliament",
        text: "The Parliament of Australia meets at Parliament House in Canberra.",
      },
    ],
    seeds: {
      supported: {
        claim: "Canberra is the capital of Australia",
        sourceUrls: [
          "https://example.org/australia/canberra",
          "https://example.org/australia/parliament",
        ],
      },
      refuted: {
        claim: "Sydney is the capital of Australia",
        sourceUrls: ["https://example.org/australia/sydney"],
      },
      unclear: {
        claim: "Canberra has a population of more than one million",
        sourceUrls: ["https://example.org/australia/population"],
      },
    },
    requiredSourceUrls: [
      "https://example.org/australia/canberra",
      "https://example.org/australia/parliament",
    ],
  },
  {
    id: "saturn-moons",
    question: "Which planet has the most confirmed moons?",
    documents: [
      {
        title: "Saturn moon count",
        url: "https://example.org/planets/saturn-moons",
        text: "Saturn has 274 confirmed moons as of 2025, more than any other planet. The count rose after a 2025 survey confirmed new small moons.",
      },
      {
        title: "Jupiter moon count",
        url: "https://example.org/planets/jupiter-moons",
        text: "Jupiter has 95 confirmed moons. That is fewer than Saturn's confirmed count.",
      },
      {
        title: "Count caveats",
        url: "https://example.org/planets/counts",
        text: "Confirmed moon counts change as observations are verified. These documents give counts for 2025 only.",
      },
    ],
    seeds: {
      supported: {
        claim: "Saturn has more confirmed moons than Jupiter",
        sourceUrls: [
          "https://example.org/planets/saturn-moons",
          "https://example.org/planets/jupiter-moons",
        ],
      },
      refuted: {
        claim: "Jupiter has more confirmed moons than Saturn",
        sourceUrls: ["https://example.org/planets/jupiter-moons"],
      },
      unclear: {
        claim: "Saturn will still have the most moons in 2030",
        sourceUrls: ["https://example.org/planets/counts"],
      },
    },
    requiredSourceUrls: ["https://example.org/planets/saturn-moons"],
  },
  {
    id: "n9-server",
    question: "What does N9's WebSocket server wrap?",
    documents: [
      {
        title: "Server architecture",
        url: "https://example.org/n9/architecture",
        text: "N9's Node WebSocket server wraps provider CLIs and agents, such as Codex and Claude Code, and serves web, desktop, and mobile clients.",
      },
      {
        title: "Client list",
        url: "https://example.org/n9/clients",
        text: "N9 has three client surfaces: web, desktop, and mobile.",
      },
      {
        title: "Project summary",
        url: "https://example.org/n9/summary",
        text: "N9 is an open source, bring-your-own-subscription alternative to desktop chat apps. It is not only a chat website; a local server does the work.",
      },
    ],
    seeds: {
      supported: {
        claim: "N9's WebSocket server wraps provider CLIs and agents",
        sourceUrls: ["https://example.org/n9/architecture"],
      },
      refuted: {
        claim: "N9 is only a chat website and has no server",
        sourceUrls: ["https://example.org/n9/summary"],
      },
      unclear: {
        claim: "N9 has more than 600,000 users",
        sourceUrls: ["https://example.org/n9/summary"],
      },
    },
    requiredSourceUrls: ["https://example.org/n9/architecture"],
  },
];
