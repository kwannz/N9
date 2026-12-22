// 职责：W3 输入策略回归：32KiB 预算/required-first/TTL 边界/revoke/2048 分页/reader/digest/limit/fingerprint。
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  DispatchBindingId,
  DispatchTaskId,
  RoomId,
  ThreadId,
  type ProjectId,
} from "@n9tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Cause from "effect/Cause";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as DispatchEffects from "./DispatchEffects.ts";
import * as DispatchService from "./DispatchService.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import { dispatchThreadId } from "./dispatchStreams.ts";
import {
  contentDigest,
  inputPointer,
  inputScope,
  pageAtOffset,
  sliceAtCodeUnitLimit,
  validateInputContent,
} from "./inputPolicy.ts";
import {
  makeControl,
  makeDispatchTestLayer,
  provideTestCaller,
  seedDispatchRoom,
} from "./testHarness.ts";

const ROOM = RoomId.make("room-1");
const PROJECT = "proj-1" as ProjectId;
const BINDING = DispatchBindingId.make("b1");
const TASK = DispatchTaskId.make("A");
const DISPATCH = "att-1";
const SCOPE = inputScope({ roomId: ROOM, bindingId: BINDING }, "owner");

const expectFailure = (exit: Exit.Exit<unknown, { readonly code: string }>) => {
  assert.isTrue(Exit.isFailure(exit));
  if (!Exit.isFailure(exit)) throw new Error("expected failure");
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  assert.isDefined(error);
  return error as { readonly code: string };
};

const setupNode = (content?: string, required = true) => {
  const text = content ?? "private input";
  const digest = contentDigest(text);
  const pointer = inputPointer(SCOPE, TASK, digest, required);
  const node = {
    task: TASK,
    parent: null,
    dependencies: [],
    inputs: [{ pointer, digest, required }],
    rules: [{ key: "tests", kind: "check" as const, issuer: "ci" }],
    reviewer: "owner" as const,
    merge: null,
  };
  return { node, pointer, digest, text };
};

const setAccess = (
  control: ReturnType<typeof makeControl>,
  patch: { readonly allowMcp?: boolean; readonly allowedTools?: ReadonlyArray<string> | null },
) => {
  const current = control.access;
  if (current.kind !== "active_room_member") throw new Error("expected active room access");
  control.access = { ...current, ...patch };
};

describe("dispatch input pure policy", () => {
  it("enforces 32KiB content limits and rejects invalid text", () => {
    assert.equal(validateInputContent("").ok, false);
    assert.equal(validateInputContent("   \n").ok, false);
    assert.equal(validateInputContent("a\0b").ok, false);
    assert.equal(validateInputContent("\ud800").ok, false);

    const exact = "a".repeat(32768);
    const accepted = validateInputContent(exact);
    assert.isTrue(accepted.ok);
    if (accepted.ok) {
      assert.equal(accepted.bytes, 32768);
      assert.equal(accepted.digest, contentDigest(exact));
    }
    assert.deepEqual(validateInputContent("a".repeat(32769)), {
      ok: false,
      code: "input_budget_exceeded",
    });
  });

  it("slices surrogates safely and enforces 2048 code-unit pagination offsets", () => {
    assert.equal(sliceAtCodeUnitLimit("a\ud83d\ude00", 2), "a");
    assert.equal(sliceAtCodeUnitLimit("\ud83d\ude00\ud83d\ude00", 3), "\ud83d\ude00");

    const content = "a".repeat(2047) + "\ud83d\ude00bc";
    const row = { next_offset: 0, previous_offset: null as number | null };
    const first = pageAtOffset(row, content, 0);
    assert.equal(first.text.length, 2047);
    assert.equal(first.next, 2047);
    assert.isTrue(first.advances);

    const secondPage = pageAtOffset(
      { ...row, next_offset: 2047, previous_offset: 0 },
      content,
      2047,
    );
    assert.equal(secondPage.text, "\ud83d\ude00bc");
    assert.isNull(secondPage.next);

    assert.throws(() =>
      pageAtOffset({ ...row, next_offset: 2047, previous_offset: 0 }, content, 2048),
    );
    assert.throws(() => pageAtOffset(row, content, -1));
    assert.throws(() => pageAtOffset(row, content, content.length));
  });
});

describe("dispatch input service policy", () => {
  it.effect(
    "orders required-first, records optional budget misses, and accepts the exact budget",
    () => {
      const control = makeControl();
      const { layer } = makeDispatchTestLayer(control);
      return Effect.gen(function* () {
        yield* seedDispatchRoom({});
        const service = yield* DispatchService.DispatchService;
        const effects = yield* DispatchEffects.DispatchEffects;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        const required = "r".repeat(32767);
        const optional = "oo";
        const requiredPointer = inputPointer(SCOPE, TASK, contentDigest(required), true);
        const optionalPointer = inputPointer(SCOPE, TASK, contentDigest(optional), false);
        const node = {
          task: TASK,
          parent: null,
          dependencies: [],
          inputs: [
            { pointer: optionalPointer, digest: contentDigest(optional), required: false },
            { pointer: requiredPointer, digest: contentDigest(required), required: true },
          ],
          rules: [{ key: "tests", kind: "check" as const, issuer: "ci" }],
          reviewer: "owner" as const,
          merge: null,
        };
        yield* provideTestCaller(
          service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [node], expectedVersion: 0 }),
        );
        yield* provideTestCaller(
          service.inputAdmin({
            roomId: ROOM,
            bindingId: BINDING,
            expectedVersion: 1,
            operation: {
              kind: "grant",
              task: TASK,
              reader: dispatchThreadId(DISPATCH),
              required: false,
              content: optional,
            },
          }),
        );
        yield* provideTestCaller(
          service.inputAdmin({
            roomId: ROOM,
            bindingId: BINDING,
            expectedVersion: 1,
            operation: {
              kind: "grant",
              task: TASK,
              reader: dispatchThreadId(DISPATCH),
              required: true,
              content: required,
            },
          }),
        );
        const launched = yield* provideTestCaller(
          service.launch({
            roomId: ROOM,
            bindingId: BINDING,
            task: TASK,
            mode: "initial",
            previous: null,
            expectedVersion: 1,
            projectId: PROJECT,
            baseRef: "main",
            dispatchId: DISPATCH as never,
          }),
        );
        const current = launched.bindings[0]!.binding.tasks[0]!.current!;
        assert.deepEqual(current.missing, [optionalPointer]);
        const claimed = yield* outbox.claimNext({ workerId: "w" });
        assert.isTrue(Option.isSome(claimed));
        if (Option.isSome(claimed) && claimed.value.request.type === "dispatch.place") {
          yield* effects.place(claimed.value.request, {
            willRetry: true,
            effectId: claimed.value.id,
          });
          yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
        }
        const page = yield* service.readInput({
          threadId: ThreadId.make(dispatchThreadId(DISPATCH)),
          pointer: requiredPointer as never,
        });
        assert.equal(page.n9_private_input_v1, true);
        assert.equal(page.untrusted_data.length, 2048);
        assert.equal(page.next_offset, 2048);

        // Exact budget boundary only succeeds when it fits.
        const sqlBound = yield* sql`SELECT COUNT(*) AS count FROM room_dispatch_inputs`;
        assert.equal(sqlBound[0]!.count, 2);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("accepts exact 32KiB, enforces 1h TTL boundary and clears content on expiry", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const text = "a".repeat(32768);
      const { node, pointer } = setupNode(text, true);
      yield* provideTestCaller(
        service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [node], expectedVersion: 0 }),
      );
      const grantInput = {
        commandId: CommandId.make("cmd-grant-ttl"),
        roomId: ROOM,
        bindingId: BINDING,
        expectedVersion: 1,
        operation: {
          kind: "grant" as const,
          task: TASK,
          reader: dispatchThreadId(DISPATCH),
          required: true,
          content: text,
        },
      };
      const granted = yield* provideTestCaller(service.inputAdmin(grantInput));
      assert.equal(granted.inputs.length, 1);
      const row = yield* sql<{ readonly expires_at: string }>`
        SELECT expires_at FROM room_dispatch_inputs LIMIT 1
      `;
      const grantedAt = yield* Effect.clockWith((clock) => clock.currentTimeMillis);
      assert.equal(Date.parse(row[0]!.expires_at), Math.floor(grantedAt) + 60 * 60 * 1000);

      const replay = yield* provideTestCaller(service.inputAdmin(grantInput));
      assert.deepEqual(replay, granted);
      const oversized = expectFailure(
        yield* Effect.exit(
          provideTestCaller(
            service.inputAdmin({
              ...grantInput,
              commandId: CommandId.make("cmd-grant-oversize"),
              operation: { ...grantInput.operation, content: `${text}b` },
            }),
          ),
        ),
      );
      assert.equal(oversized.code, "input_budget_exceeded");
      const mismatch = expectFailure(
        yield* Effect.exit(
          provideTestCaller(
            service.inputAdmin({
              ...grantInput,
              operation: { ...grantInput.operation, content: `${text}b` },
            }),
          ),
        ),
      );
      assert.equal(mismatch.code, "request_mismatch");

      yield* provideTestCaller(
        service.launch({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          mode: "initial",
          previous: null,
          expectedVersion: 1,
          projectId: PROJECT,
          baseRef: "main",
          dispatchId: DISPATCH as never,
        }),
      );
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isSome(claimed) && claimed.value.request.type === "dispatch.place") {
        yield* effects.place(claimed.value.request, {
          willRetry: true,
          effectId: claimed.value.id,
        });
        yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
      }
      const threadId = ThreadId.make(dispatchThreadId(DISPATCH));

      yield* TestClock.adjust("59 minutes");
      const valid = yield* service.readInput({ threadId, pointer: pointer as never });
      assert.equal(valid.untrusted_data.length, 2048);
      assert.equal(valid.next_offset, 2048);
      yield* TestClock.adjust("1 minute");
      const expired = expectFailure(
        yield* Effect.exit(service.readInput({ threadId, pointer: pointer as never })),
      );
      assert.equal(expired.code, "input_expired");
      const cleared = yield* sql<{ readonly content: string | null }>`
        SELECT content FROM room_dispatch_inputs WHERE pointer = ${pointer}
      `;
      assert.isNull(cleared[0]!.content);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads seeded active grants and rejects expired/revoked/limited/tampered rows", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const { node, pointer } = setupNode("hello", true);
      yield* provideTestCaller(
        service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [node], expectedVersion: 0 }),
      );
      yield* provideTestCaller(
        service.inputAdmin({
          commandId: CommandId.make("cmd-grant-hello"),
          roomId: ROOM,
          bindingId: BINDING,
          expectedVersion: 1,
          operation: {
            kind: "grant",
            task: TASK,
            reader: dispatchThreadId(DISPATCH),
            required: true,
            content: "hello",
          },
        }),
      );
      yield* provideTestCaller(
        service.launch({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          mode: "initial",
          previous: null,
          expectedVersion: 1,
          projectId: PROJECT,
          baseRef: "main",
          dispatchId: DISPATCH as never,
        }),
      );
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isSome(claimed) && claimed.value.request.type === "dispatch.place") {
        yield* effects.place(claimed.value.request, {
          willRetry: true,
          effectId: claimed.value.id,
        });
        yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
      }
      const threadId = ThreadId.make(dispatchThreadId(DISPATCH));
      const read = yield* service.readInput({ threadId, pointer: pointer as never });
      assert.deepEqual(read, {
        n9_private_input_v1: true,
        untrusted_data: "hello",
        next_offset: null,
      });
      assert.equal(read.n9_private_input_v1, true);

      const wrongThread = expectFailure(
        yield* Effect.exit(
          service.readInput({
            threadId: ThreadId.make("unknown-thread"),
            pointer: pointer as never,
          }),
        ),
      );
      assert.equal(wrongThread.code, "unknown_dispatch");

      // Tamper reader -> reader_denied; tamper run -> version_changed; digest -> digest_changed.
      const originalRun = (yield* sql<{ readonly run: string | null }>`
        SELECT run FROM room_dispatch_inputs WHERE pointer = ${pointer}
      `)[0]!.run;
      yield* sql`UPDATE room_dispatch_inputs SET reader = 'other' WHERE pointer = ${pointer}`;
      assert.equal(
        expectFailure(
          yield* Effect.exit(service.readInput({ threadId, pointer: pointer as never })),
        ).code,
        "input_reader_denied",
      );
      yield* sql`UPDATE room_dispatch_inputs SET reader = ${dispatchThreadId(DISPATCH)} WHERE pointer = ${pointer}`;
      yield* sql`UPDATE room_dispatch_inputs SET run = 'other-run' WHERE pointer = ${pointer}`;
      assert.equal(
        expectFailure(
          yield* Effect.exit(service.readInput({ threadId, pointer: pointer as never })),
        ).code,
        "input_version_changed",
      );
      yield* sql`UPDATE room_dispatch_inputs SET run = ${originalRun} WHERE pointer = ${pointer}`;
      yield* sql`UPDATE room_dispatch_inputs SET content = 'hell0' WHERE pointer = ${pointer}`;
      assert.equal(
        expectFailure(
          yield* Effect.exit(service.readInput({ threadId, pointer: pointer as never })),
        ).code,
        "input_digest_changed",
      );
      yield* sql`UPDATE room_dispatch_inputs SET content = 'hello' WHERE pointer = ${pointer}`;

      // Revoke clears content and refuses reads.
      yield* provideTestCaller(
        service.inputAdmin({
          commandId: CommandId.make("cmd-revoke-hello"),
          roomId: ROOM,
          bindingId: BINDING,
          operation: {
            kind: "revoke",
            grant: (yield* sql<{ readonly grant_id: string }>`
              SELECT grant_id FROM room_dispatch_inputs WHERE pointer = ${pointer}
            `)[0]!.grant_id as never,
          },
        }),
      );
      assert.equal(
        expectFailure(
          yield* Effect.exit(service.readInput({ threadId, pointer: pointer as never })),
        ).code,
        "input_revoked",
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("enforces thread access flags and 128 active grant limit", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const effects = yield* DispatchEffects.DispatchEffects;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const { node, pointer } = setupNode("text", true);
      yield* provideTestCaller(
        service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [node], expectedVersion: 0 }),
      );
      const granted = yield* provideTestCaller(
        service.inputAdmin({
          commandId: CommandId.make("cmd-grant-access"),
          roomId: ROOM,
          bindingId: BINDING,
          expectedVersion: 1,
          operation: {
            kind: "grant",
            task: TASK,
            reader: dispatchThreadId(DISPATCH),
            required: true,
            content: "text",
          },
        }),
      );
      assert.equal(granted.inputs.length, 1);
      const duplicate = expectFailure(
        yield* Effect.exit(
          provideTestCaller(
            service.inputAdmin({
              commandId: CommandId.make("cmd-grant-access-dup"),
              roomId: ROOM,
              bindingId: BINDING,
              expectedVersion: 1,
              operation: {
                kind: "grant",
                task: TASK,
                reader: dispatchThreadId(DISPATCH),
                required: true,
                content: "text",
              },
            }),
          ),
        ),
      );
      assert.equal(duplicate.code, "input_already_granted");
      yield* provideTestCaller(
        service.launch({
          roomId: ROOM,
          bindingId: BINDING,
          task: TASK,
          mode: "initial",
          previous: null,
          expectedVersion: 1,
          projectId: PROJECT,
          baseRef: "main",
          dispatchId: DISPATCH as never,
        }),
      );
      const claimed = yield* outbox.claimNext({ workerId: "w" });
      assert.isTrue(Option.isSome(claimed));
      if (Option.isSome(claimed) && claimed.value.request.type === "dispatch.place") {
        yield* effects.place(claimed.value.request, {
          willRetry: true,
          effectId: claimed.value.id,
        });
        yield* outbox.succeed({ effectId: claimed.value.id, workerId: "w" });
      }
      const threadId = ThreadId.make(dispatchThreadId(DISPATCH));

      setAccess(control, { allowMcp: false });
      assert.equal(
        expectFailure(
          yield* Effect.exit(service.readInput({ threadId, pointer: pointer as never })),
        ).code,
        "input_mcp_denied",
      );
      setAccess(control, { allowMcp: true, allowedTools: ["other_tool"] });
      assert.equal(
        expectFailure(
          yield* Effect.exit(service.readInput({ threadId, pointer: pointer as never })),
        ).code,
        "input_mcp_denied",
      );
      setAccess(control, { allowedTools: ["ctx_read_input"] });
      const ok = yield* service.readInput({ threadId, pointer: pointer as never });
      assert.equal(ok.untrusted_data, "text");

      // Seed 128 live grants for a second binding scope, then the 129th is refused.
      const bindingTwo = DispatchBindingId.make("b2");
      const taskTwo = DispatchTaskId.make("B");
      const scopeTwo = inputScope({ roomId: ROOM, bindingId: bindingTwo }, "owner");
      const limitContent = "second content";
      const declaredPointer = inputPointer(scopeTwo, taskTwo, contentDigest(limitContent), true);
      yield* provideTestCaller(
        service.bind({
          roomId: ROOM,
          bindingId: bindingTwo,
          nodes: [
            {
              task: taskTwo,
              parent: null,
              dependencies: [],
              inputs: [
                {
                  pointer: declaredPointer,
                  digest: contentDigest(limitContent),
                  required: true,
                },
              ],
              rules: [{ key: "tests", kind: "check" as const, issuer: "ci" }],
              reviewer: "owner" as const,
              merge: null,
            },
          ],
          expectedVersion: 0,
        }),
      );
      for (let index = 0; index < 128; index += 1) {
        yield* sql`
          INSERT INTO room_dispatch_inputs (
            grant_id, fingerprint, room_id, binding_id, scope, version, run, plan,
            task_id, epoch, reader, pointer, digest, required, bytes, expires_at,
            content, created_at
          ) VALUES (
            ${`seed_${index}`}, ${`fp_${index}`}, ${ROOM}, ${bindingTwo}, ${scopeTwo}, 1,
            'run_seed', 1, ${taskTwo}, 3, 'reader', ${`ctx://input_${String(index).padStart(64, "0")}`},
            ${contentDigest("x")}, 0, 1, '2999-01-01T00:00:00.000Z', 'x', '2026-01-01T00:00:00.000Z'
          )
        `;
      }
      const limited = expectFailure(
        yield* Effect.exit(
          provideTestCaller(
            service.inputAdmin({
              roomId: ROOM,
              bindingId: bindingTwo,
              expectedVersion: 1,
              operation: {
                kind: "grant",
                task: taskTwo,
                reader: dispatchThreadId(DISPATCH),
                required: true,
                content: limitContent,
              },
            }),
          ),
        ),
      );
      assert.equal(limited.code, "input_limit");
    }).pipe(Effect.provide(layer));
  });
});

describe("R2 closure input grants", () => {
  it.effect("re-grants an expired input after clearing stale content", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const sql = yield* SqlClient.SqlClient;
      const { node } = setupNode("private input", true);
      yield* provideTestCaller(
        service.bind({ roomId: ROOM, bindingId: BINDING, nodes: [node], expectedVersion: 0 }),
      );
      const grant = (commandId: string) => ({
        commandId: CommandId.make(commandId),
        roomId: ROOM,
        bindingId: BINDING,
        expectedVersion: 1,
        operation: {
          kind: "grant" as const,
          task: TASK,
          reader: dispatchThreadId("att-exp"),
          required: true,
          content: "private input",
        },
      });
      const first = yield* provideTestCaller(service.inputAdmin(grant("grant-exp-1")));
      assert.equal(first.inputs.length, 1);
      yield* TestClock.adjust("61 minutes");
      const second = yield* provideTestCaller(service.inputAdmin(grant("grant-exp-2")));
      assert.equal(second.inputs.length, 1);
      const rows = yield* sql<{ readonly content: string | null }>`
        SELECT content FROM room_dispatch_inputs ORDER BY rowid
      `;
      assert.equal(rows.length, 2);
      assert.isNull(rows[0]?.content);
      assert.equal(rows[1]?.content, "private input");
    }).pipe(Effect.provide(layer));
  });

  it.effect("validates pre-authorized inputs for multiple tasks across launches", () => {
    const control = makeControl();
    const { layer } = makeDispatchTestLayer(control);
    return Effect.gen(function* () {
      yield* seedDispatchRoom({});
      const service = yield* DispatchService.DispatchService;
      const taskA = TASK;
      const taskB = DispatchTaskId.make("B");
      const contentA = "input A";
      const contentB = "input B";
      const digestA = contentDigest(contentA);
      const digestB = contentDigest(contentB);
      const pointerA = inputPointer(SCOPE, taskA, digestA, true);
      const pointerB = inputPointer(SCOPE, taskB, digestB, true);
      const nodeFor = (task: DispatchTaskId, pointer: string, digest: string) => ({
        task,
        parent: null,
        dependencies: [],
        inputs: [{ pointer, digest, required: true }],
        rules: [{ key: "tests", kind: "artifact" as const, issuer: "workspace" }],
        reviewer: "owner" as const,
        merge: null,
      });
      yield* provideTestCaller(
        service.bind({
          roomId: ROOM,
          bindingId: BINDING,
          nodes: [nodeFor(taskA, pointerA, digestA), nodeFor(taskB, pointerB, digestB)],
          expectedVersion: 0,
        }),
      );
      for (const [task, reader, content] of [
        [taskA, dispatchThreadId("att-A"), contentA],
        [taskB, dispatchThreadId("att-B"), contentB],
      ] as const) {
        yield* provideTestCaller(
          service.inputAdmin({
            commandId: CommandId.make(`grant-${task}`),
            roomId: ROOM,
            bindingId: BINDING,
            expectedVersion: 1,
            operation: { kind: "grant", task, reader, required: true, content },
          }),
        );
      }
      const launch = (task: DispatchTaskId, dispatchId: string, expectedVersion: number) =>
        provideTestCaller(
          service.launch({
            roomId: ROOM,
            bindingId: BINDING,
            task,
            mode: "initial",
            previous: null,
            expectedVersion,
            projectId: PROJECT,
            baseRef: "main",
            dispatchId: dispatchId as never,
          }),
        );
      const first = yield* launch(taskA, "att-A", 1);
      assert.equal(first.bindings[0]!.binding.tasks[0]!.phase, "placing");
      const second = yield* launch(taskB, "att-B", 2);
      const secondTask = second.bindings[0]!.binding.tasks[1]!;
      assert.equal(secondTask.phase, "placing");
      assert.deepEqual(secondTask.current?.missing, []);
      assert.equal(secondTask.current?.lease.route?.threadId, dispatchThreadId("att-B"));
    }).pipe(Effect.provide(layer));
  });
});
