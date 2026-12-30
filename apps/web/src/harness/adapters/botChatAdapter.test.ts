import { EnvironmentId, ThreadId } from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { buildBotMemoryExtensionTarget, createBotChatAdapter } from "./botChatAdapter";
import { BOT_MEMORY_EXTENSION_ID, botMemorySurfaceId } from "../inspector/BotMemoryPanel";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");

describe("botChatAdapter", () => {
  it("routes onSendMessage to bots.sendMessage and disables worktree capabilities", async () => {
    const sendMessage = vi.fn(() => Promise.resolve(AsyncResult.success(undefined)));
    const onMessageSent = vi.fn();
    const adapter = createBotChatAdapter({
      environmentId,
      botId: "bot:scout",
      sendMessage,
      onMessageSent,
    });

    expect(adapter.capabilities).toEqual({
      branchToolbar: false,
      revert: false,
      modelPicker: false,
    });

    const outcome = await adapter.onSendMessage?.({
      environmentId,
      threadId,
      text: "  hello bot  ",
    });

    expect(outcome).toBeNull();
    expect(sendMessage).toHaveBeenCalledWith({
      environmentId,
      input: { botId: "bot:scout", text: "hello bot" },
    });
    expect(onMessageSent).toHaveBeenCalledTimes(1);
  });

  it("returns failure message without calling onMessageSent when sendMessage fails", async () => {
    const sendMessage = vi.fn(() =>
      Promise.resolve(AsyncResult.failure(Cause.fail(new Error("Bot unavailable")))),
    );
    const onMessageSent = vi.fn();
    const adapter = createBotChatAdapter({
      environmentId,
      botId: "bot:scout",
      sendMessage,
      onMessageSent,
    });

    const outcome = await adapter.onSendMessage?.({
      environmentId,
      threadId,
      text: "ping",
    });

    expect(outcome).toBe("Bot unavailable");
    expect(onMessageSent).not.toHaveBeenCalled();
  });

  it("builds a deterministic harness:bot-memory extension target", () => {
    expect(
      buildBotMemoryExtensionTarget({
        botId: "bot:scout",
        environmentId,
        title: "Bot notes",
        readOnly: true,
      }),
    ).toEqual({
      id: botMemorySurfaceId("bot:scout"),
      extensionId: BOT_MEMORY_EXTENSION_ID,
      title: "Bot notes",
      params: {
        botId: "bot:scout",
        environmentId,
        readOnly: "true",
      },
    });
  });
});
