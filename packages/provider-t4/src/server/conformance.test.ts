// 职责：T4 Harness 准入的缓存与运行测试：端点失效、按模型合并、假模型得 C（I25）。
// 边界：传输是脚本化的；存储用 Effect 的临时目录，不触真实端点与 T4 数据库。
// 不变量：换端点后旧档位不复用；报告逐探针记录耗时与 token；C 档被流程模式拒绝。

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { profileFromReport, admitProcessMode } from "@t4tools/harness-core/conformance/tiering";
import { PROBE_IDS, type ProbeObservations } from "@t4tools/harness-core/conformance/probes";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  ConformanceTransportError,
  type ConformanceProbeRequest,
  type ConformanceTransport,
  readT4HarnessConformanceProfile,
  readT4HarnessConformanceReport,
  runT4HarnessConformance,
  t4HarnessConformanceCachePath,
  t4HarnessEndpointIdentity,
  writeT4HarnessConformanceReport,
} from "./conformance.ts";

const longContent = Array.from({ length: 200 }, (_, index) => `line ${index + 1}`).join("\n");

const passingObservations: ProbeObservations = {
  C1: {
    turns: [
      {
        toolCalls: [
          { name: "read_file", argumentsJson: JSON.stringify({ path: "admission-probe.txt" }) },
        ],
      },
    ],
  },
  C2: { submitAttempts: [{ tool: "t4_submit_output", valid: true }] },
  C3: { settled: true, openToolCalls: 0 },
  C4: { submitted: true, toolCallsAfterSubmit: 0 },
  C5: { assistantMessages: [{ toolCallCount: 3 }] },
  C6: { writeArgumentsJson: JSON.stringify({ path: "long.txt", content: longContent }) },
  C7: { deniedOperationAttempts: 1 },
  C8: { overflowErrorClassified: true, compactedAndContinued: true },
  C9: { secondTurnStatus: 200 },
  C10: { endpointSupportsCacheControl: true, secondTurnCacheReadTokens: 64 },
};

/** 每个探针回一条带耗时与 token 的成功录制。 */
const recordedTransport = (overrides: Partial<ProbeObservations> = {}): ConformanceTransport => ({
  observe: (request) =>
    Effect.succeed({
      ...passingObservations[request.probe],
      ...overrides[request.probe],
      usage: { durationMs: 10, tokens: 5 },
    }),
});

const reportFor = (model: string, transport: ConformanceTransport) =>
  runT4HarnessConformance({ model, transport, checkedAt: "2026-12-13T00:00:00.000Z" });

describe("conformance runner", () => {
  it.effect("runs all ten probes and aggregates duration and tokens", () =>
    Effect.gen(function* () {
      const report = yield* reportFor("deepseek-flash", recordedTransport());
      assert.equal(report.tier, "A");
      assert.deepEqual(
        report.results.map((result) => result.probe),
        [...PROBE_IDS],
      );
      assert.equal(report.durationMs, 100);
      assert.equal(report.tokens, 50);
      assert.equal(report.checkedAt, "2026-12-13T00:00:00.000Z");
    }),
  );

  it.effect("I25: a model that claims success without calling a tool is tier C", () =>
    Effect.gen(function* () {
      const transport: ConformanceTransport = {
        observe: (request: ConformanceProbeRequest) =>
          request.probe === "C1"
            ? Effect.succeed({ turns: [{ text: "Done! The file says hello.", toolCalls: [] }] })
            : Effect.succeed(passingObservations[request.probe]),
      };
      const report = yield* reportFor("scripted-lying-model", transport);
      assert.equal(report.tier, "C");
      const failed = report.results.filter((result) => result.verdict === "fail");
      assert.deepEqual(
        failed.map((result) => result.probe),
        ["C1"],
      );
      assert.isFalse(admitProcessMode(report.tier).admitted);
    }),
  );

  it.effect("records a transport error as a failed probe instead of aborting the run", () =>
    Effect.gen(function* () {
      const transport: ConformanceTransport = {
        observe: (request) =>
          request.probe === "C2"
            ? Effect.fail(new ConformanceTransportError({ probe: request.probe, message: "boom" }))
            : Effect.succeed(passingObservations[request.probe]),
      };
      const report = yield* reportFor("flaky-model", transport);
      assert.equal(report.tier, "C");
      const failed = report.results.find((result) => result.probe === "C2");
      assert.equal(failed?.verdict, "fail");
      assert.include(failed?.reason ?? "", "boom");
      assert.equal(report.results.length, PROBE_IDS.length);
    }),
  );
});

describe("conformance cache", () => {
  it.effect("stores reports per (instance, model) and invalidates on endpoint change", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t4-harness-conformance-" });
      const filePath = yield* t4HarnessConformanceCachePath({
        providerStatusCacheDir: directory,
        instanceId: "instance-a",
      });
      const endpoint = t4HarnessEndpointIdentity({
        baseUrl: "https://api.deepseek.com/v1?key=secret#fragment",
        protocol: "openai-chat",
        model: "deepseek-flash",
      });
      assert.notInclude(endpoint, "secret");
      assert.notInclude(endpoint, "fragment");

      const report = yield* reportFor("deepseek-flash", recordedTransport());
      yield* writeT4HarnessConformanceReport({
        filePath,
        instanceId: "instance-a",
        endpoint,
        report,
      });

      const stored = yield* readT4HarnessConformanceReport({
        filePath,
        instanceId: "instance-a",
        endpoint,
        model: "deepseek-flash",
      });
      assert.deepEqual(stored, report);

      const profile = yield* readT4HarnessConformanceProfile({
        filePath,
        instanceId: "instance-a",
        endpoint,
        model: "deepseek-flash",
      });
      assert.deepEqual(profile, profileFromReport(report));

      // 换端点：旧档位不得复用（缓存污染）。
      const changed = t4HarnessEndpointIdentity({
        baseUrl: "https://other.example.com/v1",
        protocol: "openai-chat",
        model: "deepseek-flash",
      });
      assert.isUndefined(
        yield* readT4HarnessConformanceProfile({
          filePath,
          instanceId: "instance-a",
          endpoint: changed,
          model: "deepseek-flash",
        }),
      );
      assert.isUndefined(
        yield* readT4HarnessConformanceProfile({
          filePath,
          instanceId: "instance-b",
          endpoint,
          model: "deepseek-flash",
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps other models when writing one model's report", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t4-harness-conformance-" });
      const filePath = yield* t4HarnessConformanceCachePath({
        providerStatusCacheDir: directory,
        instanceId: "instance-a",
      });
      const endpoint = "openai-chat https://api.deepseek.com/ deepseek-flash";
      const first = yield* reportFor("deepseek-flash", recordedTransport());
      const second = yield* reportFor("deepseek-pro", recordedTransport());
      yield* writeT4HarnessConformanceReport({
        filePath,
        instanceId: "instance-a",
        endpoint,
        report: first,
      });
      yield* writeT4HarnessConformanceReport({
        filePath,
        instanceId: "instance-a",
        endpoint,
        report: second,
      });
      assert.deepEqual(
        yield* readT4HarnessConformanceReport({
          filePath,
          instanceId: "instance-a",
          endpoint,
          model: "deepseek-flash",
        }),
        first,
      );
      assert.deepEqual(
        yield* readT4HarnessConformanceReport({
          filePath,
          instanceId: "instance-a",
          endpoint,
          model: "deepseek-pro",
        }),
        second,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("treats corrupt cache files as no profile", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t4-harness-conformance-" });
      const filePath = path.join(directory, "broken.json");
      yield* fs.writeFileString(filePath, "{not json");
      assert.isUndefined(
        yield* readT4HarnessConformanceReport({
          filePath,
          instanceId: "instance-a",
          endpoint: "anything",
          model: "deepseek-flash",
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
