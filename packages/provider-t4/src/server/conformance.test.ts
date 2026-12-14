// 职责：T4 Harness 准入的缓存与运行测试：端点失效、按模型合并、假模型得 C（I25）、未观测探针不分档。
// 边界：传输是脚本化的；存储用 Effect 的临时目录，不触真实端点与 T4 数据库。
// 不变量：换端点后旧档位不复用；报告逐探针记录耗时与 token；C 档被流程模式拒绝；
// 线路层自报未观测的 C3/C8 不进 results，也不让档位超过 B。

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { profileFromReport, admitProcessMode } from "@t4tools/harness-core/conformance/tiering";
import {
  type ProbeId,
  PROBE_IDS,
  type ProbeObservations,
} from "@t4tools/harness-core/conformance/probes";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as fc from "fast-check";

import {
  ConformanceTransportError,
  type ConformanceProbeRequest,
  type ConformanceTransport,
  readT4HarnessAdmissionEntry,
  readT4HarnessAdmittedModels,
  readT4HarnessConformanceProfile,
  readT4HarnessConformanceReport,
  runT4HarnessConformance,
  t4HarnessAdmissionCachePath,
  t4HarnessConformanceCachePath,
  t4HarnessEndpointIdentity,
  writeT4HarnessAdmissionEntry,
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

/** 线路层可事实报告的三类结果；unobserved 不代表模型失败。 */
const PROBE_OUTCOMES = ["pass", "fail", "unobserved"] as const;
type ProbeOutcome = (typeof PROBE_OUTCOMES)[number];

const scriptedOutcomeTransport = (
  outcomes: Readonly<Record<ProbeId, ProbeOutcome>>,
): ConformanceTransport => ({
  observe: (request) => {
    const outcome = outcomes[request.probe];
    if (outcome === "unobserved") {
      return Effect.fail(
        new ConformanceTransportError({
          probe: request.probe,
          message: `${request.probe} was not observed at the wire level`,
          unobserved: true,
        }),
      );
    }
    if (outcome === "fail") {
      // 真实的网络/HTTP 错误没有 unobserved 标记，必须仍计为失败。
      return Effect.fail(
        new ConformanceTransportError({
          probe: request.probe,
          message: "endpoint returned HTTP 500",
        }),
      );
    }
    return Effect.succeed(passingObservations[request.probe]);
  },
});

const outcomeArbitrary = fc.record(
  Object.fromEntries(
    PROBE_IDS.map((probe) => [probe, fc.constantFrom(...PROBE_OUTCOMES)]),
  ) as Record<ProbeId, fc.Arbitrary<ProbeOutcome>>,
) as fc.Arbitrary<Readonly<Record<ProbeId, ProbeOutcome>>>;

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

  it.effect("keeps wire-unobservable C3/C8 out of results and lands tier B", () =>
    Effect.gen(function* () {
      const report = yield* reportFor(
        "honest-model",
        scriptedOutcomeTransport({
          C1: "pass",
          C2: "pass",
          C3: "unobserved",
          C4: "pass",
          C5: "pass",
          C6: "pass",
          C7: "pass",
          C8: "unobserved",
          C9: "pass",
          C10: "pass",
        }),
      );
      assert.equal(report.tier, "B");
      assert.deepEqual(report.unobservedProbes, ["C3", "C8"]);
      assert.deepEqual(
        report.results.map((result) => result.probe),
        PROBE_IDS.filter((probe) => probe !== "C3" && probe !== "C8"),
      );
      // 未观测不是失败：流程模式仍可进入。
      assert.isTrue(admitProcessMode(report.tier).admitted);
    }),
  );

  it.effect("never awards tier A while C3/C8 are unobserved, whatever the other probes do", () =>
    Effect.gen(function* () {
      const cases = fc.sample(outcomeArbitrary, { numRuns: 90, seed: 0x51ce_2a17 });
      for (const outcomes of cases) {
        const scripted: Record<ProbeId, ProbeOutcome> = {
          ...outcomes,
          C3: "unobserved",
          C8: "unobserved",
        };
        const report = yield* reportFor("probe-model", scriptedOutcomeTransport(scripted));
        const unobserved = PROBE_IDS.filter((probe) => scripted[probe] === "unobserved");
        // C3/C8 一定在内；其余探针未观测时同样只记入 unobservedProbes。
        assert.deepEqual(report.unobservedProbes, unobserved);
        assert.deepEqual(
          report.results.map((result) => result.probe),
          PROBE_IDS.filter((probe) => scripted[probe] !== "unobserved"),
        );
        // C3/C8 未观测，报告不完整，档位封顶 B；C1/C2 真实失败才降到 C。
        const blocking = scripted.C1 === "fail" || scripted.C2 === "fail";
        assert.equal(report.tier, blocking ? "C" : "B");
        // 真实传输错误仍记 fail；未观测探针只出现在 unobservedProbes。
        for (const result of report.results) {
          assert.equal(
            result.verdict,
            scripted[result.probe] === "fail" ? "fail" : "pass",
            result.probe,
          );
        }
      }
    }),
  );
});

describe("endpoint identity", () => {
  it("∀ trailing slashes: one endpoint keeps one cache key", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("openai-chat", "anthropic", "openai-responses"),
        fc.integer({ min: 1, max: 4 }),
        (protocol, slashes) => {
          const bare = t4HarnessEndpointIdentity({
            baseUrl: "https://api.openai.com/v1",
            protocol,
            model: "gpt-6",
          });
          assert.equal(
            t4HarnessEndpointIdentity({
              baseUrl: `https://api.openai.com/v1${"/".repeat(slashes)}`,
              protocol,
              model: "gpt-6",
            }),
            bare,
          );
        },
      ),
      { numRuns: 40 },
    );
    // Anthropic 客户端自己补 /v1：端点里的 /v1 与尾随 `/` 必须视为同一个端点。
    assert.equal(
      t4HarnessEndpointIdentity({
        baseUrl: "https://api.anthropic.com/v1/",
        protocol: "anthropic",
        model: "claude-sonnet",
      }),
      t4HarnessEndpointIdentity({
        baseUrl: "https://api.anthropic.com",
        protocol: "anthropic",
        model: "claude-sonnet",
      }),
    );
  });
});

describe("conformance cache", () => {
  it.effect("round-trips C11 verdicts and tolerates entries without reason or checkedAt", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t4-harness-admission-" });
      const filePath = yield* t4HarnessAdmissionCachePath({
        providerStatusCacheDir: directory,
        instanceId: "instance-a",
      });
      // 写入方用带尾随 `/` 的地址，读方用裸地址：两者必须算出同一个端点身份。
      const endpoint = t4HarnessEndpointIdentity({
        baseUrl: "https://api.openai.com/v1/",
        protocol: "openai-chat",
        model: "gpt-6",
      });
      yield* writeT4HarnessAdmissionEntry({
        filePath,
        instanceId: "instance-a",
        model: "gpt-6",
        entry: { endpoint, verdict: "pass" },
      });
      assert.deepEqual(
        yield* readT4HarnessAdmissionEntry({
          filePath,
          instanceId: "instance-a",
          endpoint,
          model: "gpt-6",
        }),
        { endpoint, verdict: "pass" },
      );

      const admitted = yield* readT4HarnessAdmittedModels({
        providerStatusCacheDir: directory,
        instanceId: "instance-a",
        baseUrl: "https://api.openai.com/v1",
        protocol: "openai-chat",
      });
      assert.deepEqual([...admitted], ["gpt-6"]);
      // 端点不同就不准入。
      assert.deepEqual(
        [
          ...(yield* readT4HarnessAdmittedModels({
            providerStatusCacheDir: directory,
            instanceId: "instance-a",
            baseUrl: "https://api.openai.com",
            protocol: "openai-chat",
          })),
        ],
        [],
      );

      // 历史条目带 reason/checkedAt：仍要可读，与只有端点与结论的条目共存。
      const raw = JSON.parse(yield* fs.readFileString(filePath)) as {
        models: Record<string, Record<string, unknown>>;
      };
      raw.models["gpt-6"] = {
        ...raw.models["gpt-6"],
        reason: "scripted",
        checkedAt: "2026-12-13T00:00:00.000Z",
      };
      yield* fs.writeFileString(filePath, JSON.stringify(raw));
      const withMeta = yield* readT4HarnessAdmissionEntry({
        filePath,
        instanceId: "instance-a",
        endpoint,
        model: "gpt-6",
      });
      assert.equal(withMeta?.reason, "scripted");
      assert.equal(withMeta?.checkedAt, "2026-12-13T00:00:00.000Z");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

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

  it.effect("round-trips unobserved probes through the cache", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t4-harness-conformance-" });
      const filePath = yield* t4HarnessConformanceCachePath({
        providerStatusCacheDir: directory,
        instanceId: "instance-a",
      });
      const endpoint = "anthropic https://api.anthropic.com deepseek-flash";
      const report = yield* reportFor(
        "deepseek-flash",
        scriptedOutcomeTransport({
          C1: "pass",
          C2: "pass",
          C3: "unobserved",
          C4: "pass",
          C5: "pass",
          C6: "pass",
          C7: "pass",
          C8: "unobserved",
          C9: "pass",
          C10: "pass",
        }),
      );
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
      // 缓存与返回对象逐字段一致：unobservedProbes 不能被序列化丢掉。
      assert.deepEqual(stored, report);
      assert.equal(stored?.tier, "B");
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

describe("conformance cache path safety", () => {
  it.effect(
    "∀ instance ids: report and admission caches stay separate, encoded and inside the cache root",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t4-harness-paths-" });
        const ids = fc.sample(
          fc.oneof(
            fc.string({ maxLength: 24 }),
            fc.constantFrom(
              "instance-a",
              "../escape",
              "a/b",
              "a%2Fb",
              "..",
              "/",
              "\\",
              "dynamic-workflow-x",
              "report-x",
            ),
          ),
          { numRuns: 250, seed: 0x3b8d_1c5e },
        );
        for (const instanceId of ids) {
          const reportPath = yield* t4HarnessConformanceCachePath({
            providerStatusCacheDir: directory,
            instanceId,
          });
          const admissionPath = yield* t4HarnessAdmissionCachePath({
            providerStatusCacheDir: directory,
            instanceId,
          });
          const encoded = encodeURIComponent(instanceId);
          assert.equal(path.basename(reportPath), `report-${encoded}.json`);
          assert.equal(path.basename(admissionPath), `dynamic-workflow-${encoded}.json`);
          assert.equal(path.dirname(reportPath), path.dirname(admissionPath));
          assert.isTrue(
            path.resolve(reportPath).startsWith(`${path.resolve(directory)}${path.sep}`),
          );
          assert.isTrue(
            path.resolve(admissionPath).startsWith(`${path.resolve(directory)}${path.sep}`),
          );
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("round-trips both caches for an instance id containing traversal characters", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t4-harness-paths-" });
      const instanceId = "../collision/a";
      const reportPath = yield* t4HarnessConformanceCachePath({
        providerStatusCacheDir: directory,
        instanceId,
      });
      const admissionPath = yield* t4HarnessAdmissionCachePath({
        providerStatusCacheDir: directory,
        instanceId,
      });
      const endpoint = t4HarnessEndpointIdentity({
        baseUrl: "https://api.openai.com/v1",
        protocol: "openai-chat",
        model: "gpt-6",
      });
      yield* writeT4HarnessAdmissionEntry({
        filePath: admissionPath,
        instanceId,
        model: "gpt-6",
        entry: { endpoint, verdict: "pass" },
      });
      const report = yield* reportFor("gpt-6", recordedTransport());
      yield* writeT4HarnessConformanceReport({
        filePath: reportPath,
        instanceId,
        endpoint,
        report,
      });
      assert.deepEqual(
        yield* readT4HarnessAdmissionEntry({
          filePath: admissionPath,
          instanceId,
          endpoint,
          model: "gpt-6",
        }),
        { endpoint, verdict: "pass" },
      );
      assert.deepEqual(
        yield* readT4HarnessConformanceReport({
          filePath: reportPath,
          instanceId,
          endpoint,
          model: "gpt-6",
        }),
        report,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
