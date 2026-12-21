// 职责：私有输入 marker 输出、工具结果与 turn_item/message 脱敏纯函数回归（原文不落投影字段）。
import { assert, describe, it } from "@effect/vitest";
import {
  DISPATCH_INPUT_MARKER,
  DISPATCH_INPUT_TOOL,
  DISPATCH_LEGACY_INPUT_MARKER,
} from "@n9tools/contracts";

import {
  PRIVATE_INPUT_PLACEHOLDER,
  hasPrivateInputMarker,
  inputResult,
  isPrivateInputToolName,
  redactMessage,
  redactTurnItem,
  withoutMarkerExcerpt,
} from "./inputRedaction.ts";

describe("dispatch input redaction", () => {
  it("returns the private marker envelope without claiming trust", () => {
    assert.deepEqual(inputResult("secret text", 2048), {
      n9_private_input_v1: true,
      untrusted_data: "secret text",
      next_offset: 2048,
    });
    assert.equal(DISPATCH_INPUT_MARKER, "n9_private_input_v1");
    assert.isTrue(hasPrivateInputMarker(`x ${DISPATCH_INPUT_MARKER} y`));
    assert.isTrue(hasPrivateInputMarker(`x ${DISPATCH_LEGACY_INPUT_MARKER} y`));
    assert.isFalse(hasPrivateInputMarker("plain text"));
    assert.isTrue(isPrivateInputToolName(DISPATCH_INPUT_TOOL));
    assert.isTrue(isPrivateInputToolName("mcp__n9-code__ctx_read_input"));
    assert.isFalse(isPrivateInputToolName("ctx_get"));
    assert.isFalse(isPrivateInputToolName(null));
  });

  it("redacts tool results that expose private input markers or the read tool", () => {
    const byTool = redactTurnItem({
      type: "dynamic_tool",
      toolName: "mcp__n9-code__ctx_read_input",
      output: "raw private content",
    });
    assert.equal(byTool.output, PRIVATE_INPUT_PLACEHOLDER);

    const byMarker = redactTurnItem({
      type: "dynamic_tool",
      toolName: "bash",
      input: { command: `cat ${DISPATCH_INPUT_MARKER}` },
      output: "ok",
    });
    assert.equal(byMarker.output, PRIVATE_INPUT_PLACEHOLDER);
    assert.equal(byMarker.input as unknown, PRIVATE_INPUT_PLACEHOLDER);

    const byOutputMarker = redactTurnItem({
      type: "dynamic_tool",
      toolName: "bash",
      output: { nested: `${DISPATCH_LEGACY_INPUT_MARKER}: data` },
    });
    assert.equal(String(byOutputMarker.output), PRIVATE_INPUT_PLACEHOLDER);

    const untouched = redactTurnItem({
      type: "dynamic_tool",
      toolName: "bash",
      output: "normal",
    });
    assert.equal(untouched.output, "normal");

    const command = redactTurnItem({
      type: "command_execution",
      output: `${DISPATCH_INPUT_MARKER} secret`,
    });
    assert.equal(command.output, PRIVATE_INPUT_PLACEHOLDER);
  });

  it("redacts persisted messages and excerpts that carry the private marker", () => {
    const message = { id: "m1", text: `prefix ${DISPATCH_INPUT_MARKER} private` };
    const redacted = redactMessage(message);
    assert.equal(redacted.text, PRIVATE_INPUT_PLACEHOLDER);
    assert.equal(redacted.id, "m1");
    assert.isFalse(redacted.text.includes(DISPATCH_INPUT_MARKER));
    const plain = { id: "m2", text: "public" };
    assert.deepEqual(redactMessage(plain), plain);
    assert.equal(
      withoutMarkerExcerpt(`a ${DISPATCH_LEGACY_INPUT_MARKER} b`),
      PRIVATE_INPUT_PLACEHOLDER,
    );
    assert.equal(withoutMarkerExcerpt("plain"), "plain");
  });
});
