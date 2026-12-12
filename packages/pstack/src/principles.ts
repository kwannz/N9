// 职责：解析 vendor/principles 下的 pstack 叶子原则，暴露标题、frontmatter 描述与原文。
// 边界：纯文本解析；阶段指令后续按 id 内联原文，不在本文件做路由或筛选。
// 不变量：24 条原则全部有 `---` frontmatter、`description` 与一级标题，缺一即抛错。

import attackThePremise from "../vendor/principles/principle-attack-the-premise/SKILL.md.txt?raw";
import boundaryDiscipline from "../vendor/principles/principle-boundary-discipline/SKILL.md.txt?raw";
import buildTheLever from "../vendor/principles/principle-build-the-lever/SKILL.md.txt?raw";
import encodeLessonsInStructure from "../vendor/principles/principle-encode-lessons-in-structure/SKILL.md.txt?raw";
import exhaustTheDesignSpace from "../vendor/principles/principle-exhaust-the-design-space/SKILL.md.txt?raw";
import experienceFirst from "../vendor/principles/principle-experience-first/SKILL.md.txt?raw";
import explainTheNumber from "../vendor/principles/principle-explain-the-number/SKILL.md.txt?raw";
import fixRootCauses from "../vendor/principles/principle-fix-root-causes/SKILL.md.txt?raw";
import foundationalThinking from "../vendor/principles/principle-foundational-thinking/SKILL.md.txt?raw";
import guardTheContextWindow from "../vendor/principles/principle-guard-the-context-window/SKILL.md.txt?raw";
import lazinessProtocol from "../vendor/principles/principle-laziness-protocol/SKILL.md.txt?raw";
import makeOperationsIdempotent from "../vendor/principles/principle-make-operations-idempotent/SKILL.md.txt?raw";
import migrateCallersThenDeleteLegacyApis from "../vendor/principles/principle-migrate-callers-then-delete-legacy-apis/SKILL.md.txt?raw";
import minimizeReaderLoad from "../vendor/principles/principle-minimize-reader-load/SKILL.md.txt?raw";
import modelTheDomain from "../vendor/principles/principle-model-the-domain/SKILL.md.txt?raw";
import neverBlockOnTheHuman from "../vendor/principles/principle-never-block-on-the-human/SKILL.md.txt?raw";
import outcomeOrientedExecution from "../vendor/principles/principle-outcome-oriented-execution/SKILL.md.txt?raw";
import proveItWorks from "../vendor/principles/principle-prove-it-works/SKILL.md.txt?raw";
import redesignFromFirstPrinciples from "../vendor/principles/principle-redesign-from-first-principles/SKILL.md.txt?raw";
import separateBeforeSerializingSharedState from "../vendor/principles/principle-separate-before-serializing-shared-state/SKILL.md.txt?raw";
import sequenceVerifiableUnits from "../vendor/principles/principle-sequence-verifiable-units/SKILL.md.txt?raw";
import subtractBeforeYouAdd from "../vendor/principles/principle-subtract-before-you-add/SKILL.md.txt?raw";
import testBehaviorNotImplementation from "../vendor/principles/principle-test-behavior-not-implementation/SKILL.md.txt?raw";
import typeSystemDiscipline from "../vendor/principles/principle-type-system-discipline/SKILL.md.txt?raw";

const HEADING_PATTERN = /^#\s+(.+?)\s*$/mu;

export interface Principle {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly markdown: string;
}

const parseError = (principleId: string, reason: string): Error =>
  new Error(`Cannot parse pstack principle '${principleId}': ${reason}`);

const parseDescription = (raw: string): string => {
  if (!raw.startsWith('"')) return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "string" ? parsed : raw;
  } catch {
    return raw.replace(/^"|"$/gu, "");
  }
};

export function parsePrinciple(id: string, markdown: string): Principle {
  const text = markdown.replace(/\r\n?/gu, "\n");
  if (!text.startsWith("---\n")) {
    throw parseError(id, "missing frontmatter");
  }
  const frontmatterEnd = text.indexOf("\n---", 4);
  if (frontmatterEnd === -1) {
    throw parseError(id, "unterminated frontmatter");
  }
  const frontmatter = text.slice(4, frontmatterEnd);
  const body = text.slice(frontmatterEnd + 4).replace(/^\n+/u, "");
  const descriptionLine = frontmatter.split("\n").find((line) => line.startsWith("description: "));
  if (descriptionLine === undefined) {
    throw parseError(id, "missing description");
  }
  const description = parseDescription(descriptionLine.slice("description: ".length).trim());
  const title = HEADING_PATTERN.exec(body)?.[1];
  if (title === undefined) {
    throw parseError(id, "missing '# ' heading");
  }
  return { id, title, description, markdown: text };
}

const sources: ReadonlyArray<readonly [string, string]> = [
  ["principle-attack-the-premise", attackThePremise],
  ["principle-boundary-discipline", boundaryDiscipline],
  ["principle-build-the-lever", buildTheLever],
  ["principle-encode-lessons-in-structure", encodeLessonsInStructure],
  ["principle-exhaust-the-design-space", exhaustTheDesignSpace],
  ["principle-experience-first", experienceFirst],
  ["principle-explain-the-number", explainTheNumber],
  ["principle-fix-root-causes", fixRootCauses],
  ["principle-foundational-thinking", foundationalThinking],
  ["principle-guard-the-context-window", guardTheContextWindow],
  ["principle-laziness-protocol", lazinessProtocol],
  ["principle-make-operations-idempotent", makeOperationsIdempotent],
  ["principle-migrate-callers-then-delete-legacy-apis", migrateCallersThenDeleteLegacyApis],
  ["principle-minimize-reader-load", minimizeReaderLoad],
  ["principle-model-the-domain", modelTheDomain],
  ["principle-never-block-on-the-human", neverBlockOnTheHuman],
  ["principle-outcome-oriented-execution", outcomeOrientedExecution],
  ["principle-prove-it-works", proveItWorks],
  ["principle-redesign-from-first-principles", redesignFromFirstPrinciples],
  ["principle-separate-before-serializing-shared-state", separateBeforeSerializingSharedState],
  ["principle-sequence-verifiable-units", sequenceVerifiableUnits],
  ["principle-subtract-before-you-add", subtractBeforeYouAdd],
  ["principle-test-behavior-not-implementation", testBehaviorNotImplementation],
  ["principle-type-system-discipline", typeSystemDiscipline],
];

export const PRINCIPLES: ReadonlyArray<Principle> = sources.map(([id, markdown]) =>
  parsePrinciple(id, markdown),
);
