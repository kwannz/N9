import {
  initialRoomEmptyMentionNoticeState,
  roomEmptyMentionNoticeVisible,
  showRoomEmptyMentionNotice,
  syncRoomEmptyMentionNoticeContext,
} from "@n9tools/client-runtime/state/rooms";
import { describe, expect, it } from "vite-plus/test";

describe("mobile room empty-mention notice", () => {
  it("clears on A→B→A and ignores a late send from the old context", () => {
    let state = initialRoomEmptyMentionNoticeState("A");
    const sent = state;
    state = showRoomEmptyMentionNotice(state, {
      wokeNobody: true,
      sentContextKey: sent.contextKey,
      sentGeneration: sent.generation,
    });
    expect(roomEmptyMentionNoticeVisible(state, "A")).toBe(true);
    state = syncRoomEmptyMentionNoticeContext(state, "B");
    expect(roomEmptyMentionNoticeVisible(state, "B")).toBe(false);
    state = syncRoomEmptyMentionNoticeContext(state, "A");
    expect(roomEmptyMentionNoticeVisible(state, "A")).toBe(false);
    expect(
      showRoomEmptyMentionNotice(state, {
        wokeNobody: true,
        sentContextKey: sent.contextKey,
        sentGeneration: sent.generation,
      }),
    ).toBe(state);
  });
});
