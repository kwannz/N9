// 职责：内置 /deep-research 动态 workflow：拆解问题、多角度检索、逐条独立核对，只把有来源支持的结论写进正文。
// 边界：只在 T4 的 QuickJS 隔离解释器里运行，只经 agent()/pipeline() 与宿主交互，没有网络、文件系统与环境变量。
// 不变量：正文只收核对为 support 且核对代理报告了 http(s) 来源的结论；引用只来自核对代理实际打开的页面；
//           claim 正文的 [n] 在写入引用行前改写；unclear 与核对失败的结论单列「未核实」，重放两次报告一致。

export const meta = {
  name: "deep-research",
  description:
    "Research a question from several angles, verify every claim, and cite the sources that support it",
  whenToUse: "A factual question that needs web research with citations",
  phases: [
    { title: "Plan", detail: "break the question into distinct search angles" },
    { title: "Research", detail: "one agent per angle, each returning claims with sources" },
    { title: "Verify", detail: "an independent agent checks every claim" },
    { title: "Report", detail: "merge the supported claims and their citations" },
  ],
};

const MAX_ANGLES = 5;
const MAX_CLAIMS = 12;
const MAX_CLAIMS_PER_ANGLE = 4;
const MAX_SOURCES_PER_CLAIM = 3;
const MAX_QUOTE_CHARS = 400;

const planSchema = {
  type: "object",
  properties: {
    angles: {
      type: "array",
      minItems: 1,
      maxItems: MAX_ANGLES,
      items: { type: "string" },
    },
  },
  required: ["angles"],
  additionalProperties: false,
};

const sourceSchema = {
  type: "object",
  properties: {
    title: { type: "string" },
    url: { type: "string" },
    quote: { type: "string" },
  },
  required: ["title", "url", "quote"],
  additionalProperties: false,
};

const researchSchema = {
  type: "object",
  properties: {
    claims: {
      type: "array",
      maxItems: MAX_CLAIMS_PER_ANGLE,
      items: {
        type: "object",
        properties: {
          claim: { type: "string" },
          sources: {
            type: "array",
            maxItems: MAX_SOURCES_PER_CLAIM,
            items: sourceSchema,
          },
        },
        required: ["claim", "sources"],
        additionalProperties: false,
      },
    },
  },
  required: ["claims"],
  additionalProperties: false,
};

const verifySourceSchema = {
  type: "object",
  properties: {
    title: { type: "string" },
    url: { type: "string" },
  },
  required: ["url"],
  additionalProperties: false,
};

const verifySchema = {
  type: "object",
  properties: {
    vote: { type: "string", enum: ["support", "refute", "unclear"] },
    reason: { type: "string" },
    // 核对代理实际打开过、用来确认结论的页面；报告的引用只从这里来，研究代理给过的 URL
    // 不再被当成已核实来源。
    sources: {
      type: "array",
      maxItems: MAX_SOURCES_PER_CLAIM,
      items: verifySourceSchema,
    },
  },
  required: ["vote", "reason"],
  additionalProperties: false,
};

function asText(value) {
  return typeof value === "string" ? value : "";
}

function normalize(value) {
  return asText(value).replace(/\s+/g, " ").trim();
}

// 模型常在结论正文里自带 [n]。正文会原样进入带引用的 Findings 行，必须改写掉这些方括号，
// 否则读者与评测器都会把它当成指向 Sources 的引用（可能不存在或指向别的事实）。
function neutralizeCitations(value) {
  return normalize(value).replace(/\[(\d+)\]/g, "($1)");
}

function shorten(value, max) {
  const text = normalize(value);
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "…";
}

function isHttpUrl(value) {
  return /^https?:\/\/[^\s]+$/i.test(normalize(value));
}

// 单个代理失败（跳过、终端错误或 schema 不符）只让这一条线变 null；其余角度继续。
async function ask(label, phaseName, prompt, schema) {
  try {
    return await agent(prompt, { label: label, phase: phaseName, schema: schema });
  } catch (error) {
    const message =
      error !== null && typeof error === "object" && typeof error.message === "string"
        ? error.message
        : String(error);
    log("Agent " + label + " failed: " + message);
    return null;
  }
}

function questionOf(value) {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object") return "";
  const keys = ["question", "query", "prompt"];
  for (const key of keys) {
    if (typeof value[key] === "string" && value[key].trim().length > 0) return value[key];
  }
  return "";
}

const question = normalize(questionOf(args));

if (question.length === 0) {
  log("No question was given; returning usage instead of starting any agent.");
  return [
    "# Deep research",
    "",
    "No question was given. Run /deep-research <question> with the question to research.",
  ].join("\n");
}

phase("Plan");
const plan = await ask(
  "plan",
  "Plan",
  [
    "Plan a web research run. Break the question into distinct search angles.",
    "Return 3 to " +
      MAX_ANGLES +
      " angles. Each angle must be a short, self-contained web search query or research direction.",
    "Cover different facets: definitions or background, primary evidence, and counterarguments or recent changes.",
    "Do not answer the question here.",
    "",
    "Question: " + question,
  ].join("\n"),
  planSchema,
);

const angles = [];
if (plan !== null && Array.isArray(plan.angles)) {
  for (const angle of plan.angles) {
    const clean = normalize(angle);
    if (clean.length === 0) continue;
    if (angles.indexOf(clean) !== -1) continue;
    angles.push(clean);
    if (angles.length >= MAX_ANGLES) break;
  }
}
const plannedByAgent = angles.length > 0;
if (!plannedByAgent) {
  log("The planning agent returned no angles; using fallback angles derived from the question.");
  const fallback = [question, question + " background", question + " evidence and criticism"];
  for (const angle of fallback) {
    if (angles.indexOf(angle) === -1) angles.push(angle);
  }
}

phase("Research");
const researchResults = await pipeline(angles, function (original, _item, index) {
  const angle = normalize(original);
  return agent(
    [
      "Research one angle with web search. Search the web and report only claims you can support with a direct quote from a page you actually reached.",
      "Angle " + (index + 1) + " of " + angles.length + ": " + angle,
      "",
      "Question being researched: " + question,
      "",
      "Return at most " +
        MAX_CLAIMS_PER_ANGLE +
        " claims. For each claim give 1 to " +
        MAX_SOURCES_PER_CLAIM +
        " sources with a title, an absolute http(s) URL, and a short quote. Skip claims you cannot support with a quote.",
    ].join("\n"),
    { label: shorten(angle, 60), phase: "Research", schema: researchSchema },
  );
});

const usableResearch = [];
const skippedAngles = [];
for (let index = 0; index < angles.length; index += 1) {
  const result = researchResults[index];
  if (result === null || result === undefined || !Array.isArray(result.claims)) {
    skippedAngles.push(angles[index]);
    log('Skipped angle "' + angles[index] + '": no usable research result.');
    continue;
  }
  usableResearch.push({ angle: angles[index], claims: result.claims });
}

const claims = [];
const claimByText = new Map();
for (const entry of usableResearch) {
  for (const raw of entry.claims) {
    if (raw === null || typeof raw !== "object") continue;
    const text = normalize(raw.claim);
    if (text.length === 0) continue;
    const key = text.toLowerCase();
    let claim = claimByText.get(key);
    if (claim === undefined) {
      claim = { text: text, sources: [] };
      claimByText.set(key, claim);
      claims.push(claim);
    }
    const rawSources = Array.isArray(raw.sources) ? raw.sources : [];
    for (const rawSource of rawSources) {
      if (rawSource === null || typeof rawSource !== "object") continue;
      const url = normalize(rawSource.url);
      if (!isHttpUrl(url)) continue;
      let duplicate = false;
      for (const existing of claim.sources) {
        if (existing.url === url) duplicate = true;
      }
      if (duplicate) continue;
      claim.sources.push({
        title: normalize(rawSource.title),
        url: url,
        quote: shorten(rawSource.quote, MAX_QUOTE_CHARS),
      });
    }
    // Stop after the claim that reached the cap has merged its sources; stopping earlier
    // would drop the 12th claim's citations and file it as unverified.
    if (claims.length >= MAX_CLAIMS) break;
  }
  if (claims.length >= MAX_CLAIMS) break;
}

phase("Verify");
const votes = await pipeline(claims, function (claim) {
  const sourceLines = [];
  for (const source of claim.sources) {
    const line = "- " + source.url + (source.title.length > 0 ? " (" + source.title + ")" : "");
    sourceLines.push(line + (source.quote.length > 0 ? "\n  quote: " + source.quote : ""));
  }
  return agent(
    [
      "Verify one claim independently. Search the web yourself; do not trust the supplied sources without checking them.",
      "Claim: " + claim.text,
      "",
      "Sources found by the researcher:",
      sourceLines.length === 0 ? "- none" : sourceLines.join("\n"),
      "",
      "Vote support only when at least one independent source confirms the claim, refute when sources contradict it, and unclear when you cannot check it.",
      "In `sources`, list the http(s) URLs of the pages you actually opened and used to check this claim, with their titles when you have them. Leave it empty when you reached none: a support vote with no listed source is reported as unverified.",
    ].join("\n"),
    { label: "verify: " + shorten(claim.text, 50), phase: "Verify", schema: verifySchema },
  );
});

phase("Report");
const sources = [];
const sourceNumbers = new Map();
const supported = [];
const unverified = [];
let refuted = 0;

for (let index = 0; index < claims.length; index += 1) {
  const claim = claims[index];
  const vote = votes[index];
  if (vote === null || vote === undefined) {
    unverified.push({ text: claim.text, reason: "verification did not complete" });
    continue;
  }
  const verdict = normalize(vote.vote).toLowerCase();
  const reason = normalize(vote.reason);
  if (verdict === "refute") {
    refuted += 1;
    continue;
  }
  if (verdict !== "support") {
    unverified.push({
      text: claim.text,
      reason: "verification was unclear" + (reason.length > 0 ? ": " + reason : ""),
    });
    continue;
  }
  // 引用只信核对代理亲眼打开过的页面：研究代理给的 URL 没有被任何一个环节验证过可达，
  // 直接写进 Sources 会把编造的链接当成来源。
  const verified = [];
  const reported = Array.isArray(vote.sources) ? vote.sources : [];
  for (const raw of reported) {
    if (raw === null || typeof raw !== "object") continue;
    const url = normalize(raw.url);
    if (!isHttpUrl(url)) continue;
    if (verified.some((source) => source.url === url)) continue;
    verified.push({ title: normalize(raw.title), url: url, quote: "" });
  }
  if (verified.length === 0) {
    unverified.push({
      text: claim.text,
      reason: "verification supported it, but the verifier reported no citable source URL",
    });
    continue;
  }
  const citations = [];
  for (const source of verified) {
    let number = sourceNumbers.get(source.url);
    if (number === undefined) {
      number = sources.length + 1;
      sourceNumbers.set(source.url, number);
      sources.push(source);
    }
    if (citations.indexOf(number) === -1) citations.push(number);
  }
  supported.push({ text: claim.text, citations: citations });
}

const lines = ["# Deep research: " + question, "", "## Findings", ""];
if (supported.length === 0) {
  lines.push("No claim passed verification.");
} else {
  for (let index = 0; index < supported.length; index += 1) {
    const finding = supported[index];
    const markers = [];
    for (const citation of finding.citations) markers.push("[" + citation + "]");
    lines.push(index + 1 + ". " + neutralizeCitations(finding.text) + " " + markers.join(""));
  }
}

lines.push("", "## Sources", "");
if (sources.length === 0) {
  lines.push("None.");
} else {
  for (let index = 0; index < sources.length; index += 1) {
    const source = sources[index];
    const title = source.title.length > 0 ? source.title : source.url;
    lines.push("[" + (index + 1) + "] " + title + ": " + source.url);
  }
}

lines.push("", "## Unverified", "");
if (unverified.length === 0) {
  lines.push("None.");
} else {
  for (const item of unverified) {
    lines.push("- " + neutralizeCitations(item.text) + " (verification: " + item.reason + ")");
  }
}

lines.push("", "## Notes", "");
lines.push(
  "- " +
    angles.length +
    " search angles; " +
    usableResearch.length +
    " returned usable claims; " +
    claims.length +
    " distinct claims were checked.",
);
if (skippedAngles.length > 0) {
  lines.push("- Skipped angles: " + skippedAngles.join("; ") + ".");
}
if (refuted > 0) {
  lines.push(
    "- " + refuted + " claim(s) were left out after verification found contradicting evidence.",
  );
}
lines.push(
  "- Planning ran " + (plannedByAgent ? "with the model's angles." : "with fallback angles."),
);

return lines.join("\n");
