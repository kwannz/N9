import { HITSTOP_COOLDOWN_DEFAULT_MS } from "@n9tools/client-runtime/ux/hitstopGate";
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { createApprovalTapGuard } from "./approvalTapGuard";

describe("approvalTapGuard", () => {
  it("∀ taps and card changes: an answer runs only on cards that have been still", () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.nat(900), fc.constantFrom("tap", "cards")), { minLength: 1 }),
        (events) => {
          let clock = 0;
          let movedAt: number | null = null;
          const guard = createApprovalTapGuard(() => clock);
          for (const [wait, event] of events) {
            clock += wait;
            if (event === "cards") {
              guard.cardsMoved();
              movedAt = clock;
              continue;
            }
            let answered = false;
            guard.answer(() => {
              answered = true;
            });
            expect(answered).toBe(
              movedAt === null || clock - movedAt >= HITSTOP_COOLDOWN_DEFAULT_MS,
            );
            if (answered) movedAt = clock;
          }
        },
      ),
    );
  });
});
