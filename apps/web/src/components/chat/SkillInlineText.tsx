import { collectComposerModelMentions } from "@n9tools/client-runtime/composer-model-mentions";
import type { EnvironmentId, ScopedThreadRef, ServerProviderSkill } from "@n9tools/contracts";
import { formatProviderSkillDisplayName } from "@n9tools/shared/inlineSkills";
import { T, useGT } from "gt-react";
import { Children, cloneElement, isValidElement, type ReactNode } from "react";
import { matchInlineSkills } from "@n9tools/shared/inlineSkills";

import { cn } from "../../lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { SKILL_CHIP_ICON_SVG } from "../composerInlineChip";
import { ContextChipPopover } from "../contextChipParts";
import { Button } from "../ui/button";
import { PopoverClose } from "../ui/popover";
import { ModelMentionChip } from "./ModelMentionChip";

const MENTION_PREFIX_CHAR = /[A-Za-z0-9._+-]/u;
const MENTION_TRAILING_PUNCT = /[.,;:!?)\]}>'"，。；：！？）】》、”’…—～]/u;

export interface InlineRoomMentionMatch {
  readonly start: number;
  readonly end: number;
  readonly name: string;
  readonly rawText: string;
}

/** Finds `@MemberName` and `@everyone` tokens in plain prose outside code and links. */
export function matchInlineRoomMentions(
  text: string,
  mentionNames: ReadonlyArray<string>,
): ReadonlyArray<InlineRoomMentionMatch> {
  if (mentionNames.length === 0 || !text.includes("@")) return [];
  const targets = [...new Set(["everyone", ...mentionNames])]
    .map((name) => name.normalize("NFC").trim())
    .filter((name) => name.length > 0)
    .toSorted((left, right) => right.length - left.length);
  if (targets.length === 0) return [];

  const lower = text.normalize("NFC").toLowerCase();
  const normalized = text.normalize("NFC");
  const matches: InlineRoomMentionMatch[] = [];
  let cursor = 0;
  while (cursor < normalized.length) {
    const at = normalized.indexOf("@", cursor);
    if (at === -1) break;
    if (at > 0 && MENTION_PREFIX_CHAR.test(normalized[at - 1]!)) {
      cursor = at + 1;
      continue;
    }
    const rest = lower.slice(at + 1);
    let matched: string | null = null;
    for (const candidate of targets) {
      const candidateLower = candidate.toLowerCase();
      if (!rest.startsWith(candidateLower)) continue;
      const end = at + 1 + candidate.length;
      const next = normalized[end];
      if (next !== undefined && !/\s/u.test(next) && !MENTION_TRAILING_PUNCT.test(next)) {
        continue;
      }
      matched = candidate;
      break;
    }
    if (matched === null) {
      cursor = at + 1;
      continue;
    }
    const end = at + 1 + matched.length;
    matches.push({
      start: at,
      end,
      name: matched,
      rawText: normalized.slice(at, end),
    });
    cursor = end;
  }
  return matches;
}

const MENTION_BADGE_TONES = [
  "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  "bg-violet-500/15 text-violet-700 dark:text-violet-300",
  "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  "bg-rose-500/15 text-rose-700 dark:text-rose-300",
  "bg-teal-500/15 text-teal-700 dark:text-teal-300",
] as const;

function mentionBadgeTone(name: string): string {
  if (name.toLowerCase() === "everyone") return "bg-primary/15 text-primary";
  let hash = 0;
  for (let index = 0; index < name.length; index += 1) {
    hash = (hash * 31 + name.charCodeAt(index)) >>> 0;
  }
  return MENTION_BADGE_TONES[hash % MENTION_BADGE_TONES.length]!;
}

function SkillInlineText(props: {
  text: string;
  skills: ReadonlyArray<ServerProviderSkill>;
  threadRef: ScopedThreadRef | undefined;
  environmentId: EnvironmentId | null;
  mentionNames: ReadonlyArray<string>;
  onMentionClick: ((name: string) => void) | undefined;
}) {
  const chips: Array<{ start: number; end: number; node: ReactNode }> = [];
  for (const { start, end, skill, rawText } of matchInlineSkills(props.text, props.skills)) {
    chips.push({
      start,
      end,
      node: (
        <SkillChipPopover
          key={`${start}:${skill.name}`}
          label={formatProviderSkillDisplayName(skill)}
          description={skillPopoverDescription(skill)}
          copyMarkdown={rawText}
          onViewInstructions={skillInstructionsOpener(props.threadRef, skill)}
        />
      ),
    });
  }
  for (const mention of collectComposerModelMentions(props.text)) {
    chips.push({
      start: mention.start,
      end: mention.end,
      node: (
        <ModelMentionChip
          key={`${mention.start}:model`}
          environmentId={props.environmentId}
          instanceId={mention.instanceId}
          model={mention.model}
          source={mention.source}
        />
      ),
    });
  }
  for (const mention of matchInlineRoomMentions(props.text, props.mentionNames)) {
    const className = cn(
      "inline-flex items-center rounded-md px-1.5 py-0.5 align-baseline font-medium text-xs leading-tight",
      mentionBadgeTone(mention.name),
      props.onMentionClick !== undefined && "cursor-pointer hover:opacity-85",
    );
    chips.push({
      start: mention.start,
      end: mention.end,
      node:
        props.onMentionClick !== undefined ? (
          <button
            key={`${mention.start}:room-mention`}
            type="button"
            data-room-mention={mention.name}
            className={className}
            onClick={() => props.onMentionClick?.(mention.name)}
          >
            {mention.rawText}
          </button>
        ) : (
          <span
            key={`${mention.start}:room-mention`}
            data-room-mention={mention.name}
            className={className}
          >
            {mention.rawText}
          </span>
        ),
    });
  }
  if (chips.length === 0) {
    return <>{props.text}</>;
  }

  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const chip of chips.toSorted((left, right) => left.start - right.start)) {
    if (chip.start < cursor) continue;
    if (chip.start > cursor) {
      nodes.push(props.text.slice(cursor, chip.start));
    }
    nodes.push(chip.node);
    cursor = chip.end;
  }
  if (cursor < props.text.length) {
    nodes.push(props.text.slice(cursor));
  }
  return <>{nodes}</>;
}

const EMPTY_MENTION_NAMES: ReadonlyArray<string> = [];

export function renderSkillInlineMarkdownChildren(
  children: ReactNode,
  skills: ReadonlyArray<ServerProviderSkill>,
  threadRef: ScopedThreadRef | undefined,
  environmentId: EnvironmentId | null,
  mentionNames: ReadonlyArray<string> = EMPTY_MENTION_NAMES,
  onMentionClick?: ((name: string) => void) | undefined,
): ReactNode {
  return Children.map(children, (child) => {
    if (typeof child === "string") {
      return (
        <SkillInlineText
          text={child}
          skills={skills}
          threadRef={threadRef}
          environmentId={environmentId}
          mentionNames={mentionNames}
          onMentionClick={onMentionClick}
        />
      );
    }
    if (!isValidElement<{ children?: ReactNode; node?: { tagName?: string } }>(child)) {
      return child;
    }
    // Custom markdown components replace intrinsic types; check their hast tags.
    const markdownTagName = typeof child.type === "string" ? child.type : child.props.node?.tagName;
    if (markdownTagName === "code" || markdownTagName === "a") {
      return child;
    }
    if (!("children" in child.props)) {
      return child;
    }
    return cloneElement(
      child,
      undefined,
      renderSkillInlineMarkdownChildren(
        child.props.children,
        skills,
        threadRef,
        environmentId,
        mentionNames,
        onMentionClick,
      ),
    );
  });
}

export function skillPopoverDescription(
  skill: Pick<ServerProviderSkill, "description" | "shortDescription">,
) {
  return skill.description?.trim() || skill.shortDescription?.trim() || null;
}

export function skillInstructionsOpener(
  threadRef: ScopedThreadRef | null | undefined,
  skill: Pick<ServerProviderSkill, "path"> | undefined,
) {
  if (!threadRef || !skill?.path) return undefined;
  return () => useRightPanelStore.getState().openFile(threadRef, skill.path);
}

export function SkillChipPopover(props: {
  label: string;
  description: string | null | undefined;
  copyMarkdown?: string | undefined;
  onViewInstructions: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <ContextChipPopover
      kind="skill"
      icon={<SkillChipIcon />}
      label={props.label}
      accessibleLabel={gt`Skill ${{ label: props.label }}`}
      copyMarkdown={props.copyMarkdown}
    >
      <div className="space-y-3 p-2 text-sm">
        <p className="font-medium">{props.label}</p>
        <p>{props.description || gt`No description is available for this skill.`}</p>
        {props.onViewInstructions ? (
          <PopoverClose
            render={<Button variant="outline" size="sm" />}
            onClick={props.onViewInstructions}
          >
            <T>View instructions</T>
          </PopoverClose>
        ) : null}
      </div>
    </ContextChipPopover>
  );
}

export function SkillChipIcon() {
  return (
    <span
      aria-hidden="true"
      className="contents"
      dangerouslySetInnerHTML={{ __html: SKILL_CHIP_ICON_SVG }}
    />
  );
}
