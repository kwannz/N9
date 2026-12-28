// 职责：顶栏里的三态分段控件（编程 / AgentBot (ANC) / 画布），较窄时只留图标与提示，手机宽度收成一个图标菜单。
// 边界：只显示当前模式并调用 switchWorkspaceMode；记忆与落点规则在 workspaceModeStore.ts。
// 不变量：始终恰有一项按下；切换会换掉所在顶栏，用键盘切换时焦点跟到新顶栏的同一项上；宽窄按最近的 mode-header 容器判断。
import { useAtomValue } from "@effect/atom-react";
import { useRouter } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { BotIcon, CodeIcon, ShapesIcon } from "lucide-react";
import { useEffect, useRef } from "react";

import { shortcutLabelForCommand } from "../../keybindings";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import { switchWorkspaceMode, type WorkspaceMode } from "./workspaceModeStore";

export const WORKSPACE_MODE_OPTIONS = [
  {
    mode: "coding",
    label: msg("Coding"),
    title: msg("Switch to Coding"),
    Icon: CodeIcon,
    command: "workspaceMode.coding",
  },
  {
    mode: "agentbot-anc",
    label: msg("AgentBot (ANC)"),
    title: msg("Switch to AgentBot (ANC)"),
    Icon: BotIcon,
    command: "workspaceMode.agentBot",
  },
  {
    mode: "canvas",
    label: msg("Canvas"),
    title: msg("Switch to Canvas"),
    Icon: ShapesIcon,
    command: "workspaceMode.canvas",
  },
] as const satisfies ReadonlyArray<{
  readonly mode: WorkspaceMode;
  readonly [key: string]: unknown;
}>;

let focusNextSwitcher = false;

export function WorkspaceModeSwitcher({ mode }: { readonly mode: WorkspaceMode }) {
  const gt = useGT();
  const m = useMessages();
  const router = useRouter();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const rootRef = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- moves DOM focus from the header a switch replaced to the same control in this one
  useEffect(() => {
    if (!focusNextSwitcher) return;
    focusNextSwitcher = false;
    rootRef.current?.querySelector<HTMLElement>("[data-pressed]")?.focus({ preventScroll: true });
  });
  const current = WORKSPACE_MODE_OPTIONS.find((option) => option.mode === mode)!;
  const pick = (value: unknown, event: Event) => {
    const next = WORKSPACE_MODE_OPTIONS.find((option) => option.mode === value);
    if (next === undefined || next.mode === mode) return;
    // A keyboard press reaches a button as a click without a pointer press.
    focusNextSwitcher = event instanceof MouseEvent && event.detail === 0;
    switchWorkspaceMode(router, next.mode);
  };
  return (
    <>
      {/* A phone's header has no room for three buttons beside the thread title. */}
      <div className="shrink-0 @md/mode-header:hidden">
        <Menu>
          <MenuTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Workspace mode: ${{ mode: m(current.label) }}`}
              />
            }
          >
            <current.Icon aria-hidden />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuRadioGroup value={mode} onValueChange={(value, { event }) => pick(value, event)}>
              {WORKSPACE_MODE_OPTIONS.map((option) => (
                <MenuRadioItem key={option.mode} value={option.mode} closeOnClick>
                  <span className="flex items-center gap-2">
                    <option.Icon aria-hidden className="size-4" />
                    {m(option.label)}
                  </span>
                </MenuRadioItem>
              ))}
            </MenuRadioGroup>
          </MenuPopup>
        </Menu>
      </div>
      <ToggleGroup
        ref={rootRef}
        aria-label={gt`Workspace mode`}
        data-testid="workspace-mode-switcher"
        className="hidden shrink-0 @md/mode-header:flex"
        value={[mode]}
        onValueChange={([value], { event }) => pick(value, event)}
      >
        {WORKSPACE_MODE_OPTIONS.map(({ mode: value, label, Icon, command }) => {
          const shortcut = shortcutLabelForCommand(keybindings, command);
          return (
            <SharedTooltipTrigger
              key={value}
              side="bottom"
              label={shortcut === null ? m(label) : `${m(label)} · ${shortcut}`}
              render={<ToggleGroupItem value={value} aria-label={m(label)} />}
            >
              <Icon aria-hidden className="size-3.5 @2xl/mode-header:hidden" />
              <span className="hidden @2xl/mode-header:inline">{m(label)}</span>
            </SharedTooltipTrigger>
          );
        })}
      </ToggleGroup>
    </>
  );
}
