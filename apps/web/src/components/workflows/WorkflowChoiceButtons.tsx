// 职责：把流程问题的全部选项画成按钮，供聊天问答面板与运行动态里的问题卡片共用。
// 边界：只负责展示与点击回调；提交、理由校验与权限判断由调用方负责。
// 核心不变量：选项与说明必须完整可读——长文本与无空格长串一律换行，不截断、不溢出容器。

import type { WorkflowQuestionChoice } from "@n9tools/client-runtime/workflows";

import { Button } from "../ui/button";

export function WorkflowChoiceButtons({
  choices,
  disabled,
  onChoose,
}: {
  readonly choices: ReadonlyArray<WorkflowQuestionChoice>;
  readonly disabled: boolean;
  readonly onChoose: (choice: WorkflowQuestionChoice) => void;
}) {
  return (
    <div className="flex flex-wrap items-start gap-2">
      {choices.map((choice, index) => (
        <div key={choice.value} className="flex max-w-full min-w-0 flex-col items-start gap-1">
          <Button
            size="sm-multiline"
            variant={index === 0 ? "default" : "outline"}
            disabled={disabled}
            onClick={() => onChoose(choice)}
          >
            <span className="min-w-0 text-left wrap-anywhere whitespace-pre-wrap">
              {choice.value}
            </span>
          </Button>
          {choice.description === null ? null : (
            <span className="max-w-60 text-xs wrap-anywhere whitespace-pre-wrap text-muted-foreground">
              {choice.description}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}
