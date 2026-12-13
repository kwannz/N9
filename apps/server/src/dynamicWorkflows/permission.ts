// 职责：判断一条人类消息是否授予动态 workflow 的发起许可（I35）；纯文本解析，不读写任何状态。
// 边界：调用方必须已确认消息由人亲手输入；定时任务、webhook、其他 agent 投递与转入评论在调用方排除。
// 不变量：反引号内联代码与围栏代码块里的关键词不算许可；关键词开关关闭时任何文本都不算。

/** 许可只来自两种来源：消息里的关键词，或线程的 Ultracode 设置（由调用方判定并常设）。 */
export type WorkflowPermissionSource = "keyword" | "ultracode";

export interface WorkflowPermission {
  readonly granted: true;
  readonly source: WorkflowPermissionSource;
}

/** 关键词前后的字符：空白、标点或文本边界；字母数字与下划线紧邻都不算独立关键词。 */
const KEYWORD = /(^|[^\p{L}\p{N}_])ultracode:/iu;

/**
 * 去掉内联代码：成对的等长反引号之间的内容不参与关键词判断。
 * 未配对的反引号按普通字符处理（Markdown 的剩余部分仍是正文）。
 */
export function stripInlineCode(text: string): string {
  let output = "";
  let index = 0;
  while (index < text.length) {
    if (text[index] !== "`") {
      output += text[index];
      index += 1;
      continue;
    }
    let run = 1;
    while (text[index + run] === "`") run += 1;
    const fence = "`".repeat(run);
    const close = text.indexOf(fence, index + run);
    if (close === -1) {
      output += text.slice(index, index + run);
      index += run;
      continue;
    }
    output += " ".repeat(close + run - index);
    index = close + run;
  }
  return output;
}

/** 去掉围栏代码块（``` 或 ~~~，允许缩进与语言标记）；未闭合的围栏一直延伸到文本结尾。 */
export function stripFencedCode(text: string): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  let fence: string | undefined;
  for (const line of lines) {
    const match = /^\s*(```+|~~~+)/u.exec(line);
    if (fence === undefined) {
      if (match !== null) {
        const marker = match[1]?.[0] === "~" ? "~" : "`";
        fence = marker.repeat(match[1]?.length ?? 3);
        kept.push("");
        continue;
      }
      kept.push(line);
      continue;
    }
    // CommonMark：关闭围栏后只能有空白；带正文的同一行仍是围栏内容。
    const rest = line.slice(match?.[0].length ?? 0);
    if (
      match !== null &&
      match[1]?.[0] === fence[0] &&
      (match[1]?.length ?? 0) >= fence.length &&
      rest.trim() === ""
    ) {
      fence = undefined;
    }
    kept.push("");
  }
  return kept.join("\n");
}

/**
 * 关键词许可：只认正文里独立出现的 `ultracode:`；设置关闭时恒为 undefined。
 * 返回 undefined 表示这条消息没有授予许可，调用方仍可应用 Ultracode 常设许可。
 */
export function keywordPermission(input: {
  readonly text: string;
  readonly keywordEnabled: boolean;
}): WorkflowPermission | undefined {
  if (!input.keywordEnabled) return undefined;
  const body = stripInlineCode(stripFencedCode(input.text));
  return KEYWORD.test(body) ? { granted: true, source: "keyword" } : undefined;
}

/** 两条来源合成：Ultracode 常设优先（它带来更强的默认行为），否则看关键词。 */
export function workflowPermission(input: {
  readonly text: string;
  readonly keywordEnabled: boolean;
  readonly ultracode: boolean;
}): WorkflowPermission | undefined {
  if (input.ultracode) return { granted: true, source: "ultracode" };
  return keywordPermission({ text: input.text, keywordEnabled: input.keywordEnabled });
}
