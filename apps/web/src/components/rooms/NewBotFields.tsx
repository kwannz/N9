// 职责：新建 Bot 的表单字段（名称、人设、运行模式上限、管理员）与默认模型选择，供加成员与新建 Bot 两个对话框共用。
// 边界：只渲染受控字段并拼出 rooms.createBot 的入参；不发 RPC、不存状态、不决定默认模型。
// 不变量：运行模式上限默认 approval-required，遇到未知值也回到它；管理员只有勾选时才随请求发送。
import type { RoomCreateBotInput, RuntimeMode } from "@n9tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import type { BotModelChoice } from "../chat/threadN9BotsPanel.logic";
import { runtimeModeConfig, runtimeModeOptions } from "../chat/runtimeModeConfig";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";

const DEFAULT_RUNTIME_MODE_LIMIT: RuntimeMode = "approval-required";

export interface NewBotDraft {
  readonly newBotName: string;
  readonly persona: string;
  readonly runtimeModeLimit: RuntimeMode;
  readonly admin: boolean;
}

export const EMPTY_NEW_BOT: NewBotDraft = {
  newBotName: "",
  persona: "",
  runtimeModeLimit: DEFAULT_RUNTIME_MODE_LIMIT,
  admin: false,
};

export function newBotInput(draft: NewBotDraft, model: BotModelChoice): RoomCreateBotInput {
  return {
    name: draft.newBotName.trim(),
    persona: draft.persona,
    defaultModel: { instanceId: model.instanceId, model: model.model },
    runtimeModeLimit: draft.runtimeModeLimit,
    ...(draft.admin ? { admin: true } : {}),
  };
}

export function NewBotFields(props: {
  readonly draft: NewBotDraft;
  readonly disabled: boolean;
  /** Where bots that are not admins may work. */
  readonly adminHint: ReactNode;
  readonly onChange: (patch: Partial<NewBotDraft>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { draft } = props;
  return (
    <>
      <label className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium">
          <T>Name</T>
        </span>
        <Input
          value={draft.newBotName}
          disabled={props.disabled}
          onChange={(event) => props.onChange({ newBotName: event.currentTarget.value })}
          placeholder={gt`reviewer`}
        />
        <span className="text-xs text-muted-foreground">
          <T>Letters, digits, underscores or dashes, and unique on this machine.</T>
        </span>
      </label>
      <label className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium">
          <T>Persona</T>
        </span>
        <Textarea
          rows={3}
          value={draft.persona}
          disabled={props.disabled}
          onChange={(event) => props.onChange({ persona: event.currentTarget.value })}
          placeholder={gt`How this bot should work in rooms.`}
        />
      </label>

      <label className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium">
          <T>Runtime mode limit</T>
        </span>
        <Select
          value={draft.runtimeModeLimit}
          disabled={props.disabled}
          onValueChange={(value) =>
            props.onChange({
              runtimeModeLimit: runtimeModeOptions.includes(value as RuntimeMode)
                ? (value as RuntimeMode)
                : DEFAULT_RUNTIME_MODE_LIMIT,
            })
          }
        >
          <SelectTrigger aria-label={gt`Runtime mode limit`}>
            <SelectValue>{m(runtimeModeConfig[draft.runtimeModeLimit].label)}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {runtimeModeOptions.map((mode) => (
              <SelectItem key={mode} value={mode}>
                {m(runtimeModeConfig[mode].label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </label>
      <label className="flex cursor-pointer items-start gap-2 text-sm">
        <Checkbox
          className="mt-0.5"
          checked={draft.admin}
          disabled={props.disabled}
          onCheckedChange={(checked) => props.onChange({ admin: checked === true })}
        />
        <span className="flex flex-col gap-0.5">
          <span>
            <T>Admin: may work in any folder</T>
          </span>
          <span className="text-xs text-muted-foreground">{props.adminHint}</span>
        </span>
      </label>
    </>
  );
}

export function BotModelSelect(props: {
  readonly choices: ReadonlyArray<BotModelChoice>;
  readonly selected: BotModelChoice | null;
  readonly disabled: boolean;
  readonly onChange: (key: string) => void;
}) {
  const gt = useGT();
  const { selected } = props;
  return (
    <label className="flex flex-col gap-1.5 text-sm">
      <span className="font-medium">
        <T>Default model</T>
      </span>
      <Select
        value={selected?.key ?? ""}
        disabled={props.disabled}
        onValueChange={(value) => props.onChange(String(value))}
      >
        <SelectTrigger aria-label={gt`Default model`}>
          <SelectValue>{selected?.label ?? <T>No model available</T>}</SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {props.choices.map((choice) => (
            <SelectItem key={choice.key} value={choice.key}>
              {choice.label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </label>
  );
}
