// oxlint-disable n9code/no-mock-soup-in-tests -- 以最小组件替身渲染上下文面板，验证 legacy 房间仍可删除置顶。
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("nitro-ui-renderer", () => ({
  View: ({ children }: { readonly children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { readonly children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../ui/Pressable.tsx", () => ({
  Pressable: ({
    children,
    onPress,
  }: {
    readonly children?: ReactNode;
    readonly onPress?: () => void;
  }) => (
    <button type="button" onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("../../ui/theme.ts", () => ({
  useTheme: () => ({
    groupedCard: "#ffffff",
    foreground: "#000000",
    secondary: "#444444",
    muted: "#666666",
    danger: "#dc2626",
  }),
}));
vi.mock("../../i18n/messages.ts", () => ({
  useMessages: () => (input: unknown) => (typeof input === "string" ? input : String(input)),
}));

import { RoomContextReadOnly } from "./RoomContextReadOnly";
import { roomMetadataWritable, roomWriteState } from "./roomContext.logic";

const overview = {
  summary: { text: "" },
  ledger: { items: [] },
  pins: { pins: [{ pinId: "pin:1", text: "Watch the rollout", author: { name: "You" } }] },
} as never;
const legacyRoom = {
  projectBinding: "legacy",
  archivedAt: null,
  orchestration: { mode: "router", replyPolicy: "mentions", handoffLimit: 4 },
  replyPolicy: "mentions",
  handoffLimit: 4,
  hostThreadId: null,
  hasHostThread: false,
} as never;

describe("RoomContextReadOnly", () => {
  it("still removes pins from a legacy non-archived room", () => {
    const state = roomWriteState(legacyRoom, true);
    expect(state).toEqual({ legacy: true, canChange: false });
    const removed: Array<string> = [];
    const container = document.createElement("div");
    const root = createRoot(container);
    act(() =>
      root.render(
        <RoomContextReadOnly
          overview={overview}
          members={[]}
          items={[]}
          onOpenThread={() => {}}
          canEdit={roomMetadataWritable(legacyRoom, true)}
          onRemovePin={(pinId) => removed.push(pinId)}
          room={legacyRoom}
        />,
      ),
    );
    const button = container.querySelector<HTMLButtonElement>("button");
    expect(button?.textContent).toBe("Remove");
    act(() => button?.click());
    expect(removed).toEqual(["pin:1"]);
    act(() => root.unmount());
    container.remove();
  });
});
