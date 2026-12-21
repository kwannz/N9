import { assert, describe, it } from "@effect/vitest";

import {
  N9_CODE_BROWSER_TOOL_INSTRUCTIONS,
  N9_CODE_COMPUTER_TOOL_INSTRUCTIONS,
  N9_CODE_DEVICE_TOOL_INSTRUCTIONS,
  N9_CODE_ORCHESTRATION_INSTRUCTIONS,
  n9AcpPromptWithInstructions,
  n9OrchestrationPrompt,
  n9OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("N9 device instructions", () => {
  it.each([
    ["device", "## N9 devices"],
    ["browser", "## N9 browser"],
    ["computer", "## N9 computer use"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        n9OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasN9Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          hasComputerTools: tool === "computer" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
          computerInstructionsDelivered: tool === "computer" && input.delivered,
        });
      const block =
        tool === "device"
          ? N9_CODE_DEVICE_TOOL_INSTRUCTIONS
          : tool === "computer"
            ? N9_CODE_COMPUTER_TOOL_INSTRUCTIONS
            : N9_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        n9OrchestrationSystemPrompt(
          true,
          tool === "device",
          tool === "browser",
          tool === "computer",
        ),
        block,
      );
      assert.notInclude(n9OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(n9OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, N9_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      n9OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasN9Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), N9_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasN9Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = n9AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = n9AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## N9 browser"), hasBrowserTools);
      assert.equal(
        n9AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        n9AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## N9 browser",
      );
    }
    assert.include(
      n9AcpPromptWithInstructions({
        prompt: "Read my note.",
        state: { ...state, hasComputerTools: true },
        previousState: state,
      }),
      N9_CODE_COMPUTER_TOOL_INSTRUCTIONS,
    );
    assert.include(withDevices, N9_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      n9AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(n9AcpPromptWithInstructions({ prompt: "Hi.", state }), "## N9 devices");
    const withProxy = n9AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(n9AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});
