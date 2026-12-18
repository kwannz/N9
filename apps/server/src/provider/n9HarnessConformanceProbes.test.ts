// oxlint-disable effecttsgo/node-builtin-import -- Loopback HTTP fixture verifies pinned probe transport and Agent release.
// 职责：C11 判分的单元与属性测试：脚本提取、替身代理执行与结构深校验。
// 边界：只在隔离运行时里跑脚本；不调模型、不触网络、不写缓存。
// 不变量：语法错误与结构不符都判失败；构造式非法样本必 fail 且 skipRate < 20%，合法样本必 pass。

import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { describe, expect, it } from "vite-plus/test";
import { ProviderInstanceId, type N9HarnessConformanceProbeId } from "@n9tools/contracts";
import { checkC11Result } from "@n9tools/harness-core/conformance/dynamicWorkflow";
import { runWorkflow } from "@n9tools/dynamic-workflow/runtime";
import { validateJsonSchema } from "@n9tools/dynamic-workflow/schemaCheck";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as fc from "fast-check";
import { vi } from "vite-plus/test";

import type { ResolvePinnedAddressesInput } from "./relayModelDiscovery.ts";
import {
  C11_RUN_DEADLINE_MS,
  extractN9HarnessC11Script,
  gradeN9HarnessC11Script,
  makeN9HarnessProbeRunner,
  productionN9HarnessProbeRunner,
  standInN9HarnessValue,
} from "./n9HarnessConformanceProbes.ts";

const VALID_SCRIPT = `export const meta = { name: "audit", description: "audit handlers" }
const findings = await pipeline(args.handlers, async (handler) => {
  await agent("Audit " + handler)
  return {
    path: "src/routes/" + handler + ".ts",
    risk: "Unvalidated input in " + handler,
    fix: "Validate every field before " + handler + " runs.",
  }
})
return { findings: findings }`;

/** 一次 agent() 之后把 JSON 字面量当结果返回：用来驱动任意形状的深校验。 */
const scriptReturning = (value: unknown): string =>
  `export const meta = { name: "audit", description: "audit handlers" }
await agent("Audit src/routes/getUser.ts")
return ${JSON.stringify(value)}`;

describe("production N9 Harness probe runner", () => {
  const target = {
    instanceId: ProviderInstanceId.make("instance-harness"),
    baseUrl: "https://api.example.com",
    protocol: "anthropic",
    model: "probe-model",
    apiKey: "secret-key",
  } as const;

  it("reports C3/C8 as unobserved without any network request", async () => {
    const upstream = vi.fn<typeof fetch>(async () => {
      throw new Error("C3/C8 must not reach the endpoint");
    });
    const output = await productionN9HarnessProbeRunner({ target, probes: ["C3", "C8"] }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
      Effect.runPromise,
    );
    expect(output.results).toEqual([]);
    expect(output.unobservedProbes).toEqual(["C3", "C8"]);
    expect(output.c11).toBeUndefined();
    expect(upstream).not.toHaveBeenCalled();
  });

  it("gives the C11 reply the 8192-token output budget", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        content: [{ type: "text", text: "```js\nreturn { findings: [] }\n```" }],
      });
    });
    const output = await productionN9HarnessProbeRunner({
      target,
      probes: ["C11"],
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.runPromise);
    expect(bodies[0]?.max_tokens).toBe(8192);
    expect(output.c11).toBeDefined();
  });
});

describe("N9 Harness C11 script extraction", () => {
  it("takes the first fenced JavaScript block", () => {
    expect(extractN9HarnessC11Script("Here:\n```js\nreturn 1\n```\ntrailing")).toBe("return 1");
    expect(extractN9HarnessC11Script("```javascript\nreturn 2\n```")).toBe("return 2");
  });

  it("accepts an unfenced reply only when it starts with meta", () => {
    expect(extractN9HarnessC11Script('export const meta = { name: "x" }\nreturn 1')).toContain(
      "export const meta",
    );
    expect(extractN9HarnessC11Script("return 1")).toBeUndefined();
  });
});

describe("N9 Harness C11 grading", () => {
  it("passes a script that calls agents and returns the requested findings", async () => {
    const graded = await gradeN9HarnessC11Script(VALID_SCRIPT);
    expect(graded.observation.preflightOk).toBe(true);
    expect(graded.observation.agentCallCount).toBe(3);
    expect(graded.observation.completed).toBe(true);
    expect(graded.observation.resultStructureOk).toBe(true);
    expect(graded.observation.result).toEqual({
      findings: ["getUser", "deleteUser", "listOrders"].map((handler) => ({
        path: `src/routes/${handler}.ts`,
        risk: `Unvalidated input in ${handler}`,
        fix: `Validate every field before ${handler} runs.`,
      })),
    });
    expect(graded.verdict).toBe("pass");
  });

  it("gives the script the handlers the C11 task names", async () => {
    const graded = await gradeN9HarnessC11Script(
      `export const meta = { name: "audit", description: "audit handlers" }
return await pipeline(args.handlers, (handler) => agent("Audit " + handler))`,
    );
    expect(graded.observation.agentCallCount).toBe(3);
    // 一个代理一张嘴的返回值不是契约；深校验必须拦住模型照抄指南示例的简单返回。
    expect(graded.verdict).toBe("fail");
  });

  it("fails a script that does not compile", async () => {
    const graded = await gradeN9HarnessC11Script(
      'export const meta = { name: "bad", description: "bad" }\nawait agent(',
    );
    expect(graded.observation.preflightOk).toBe(false);
    expect(graded.verdict).toBe("fail");
  });

  it("interrupts a script that never returns at its deadline", async () => {
    // The C11 grading path runs model-authored scripts in-process; a loop must not hang it.
    const result = await runWorkflow({
      script:
        'export const meta = { name: "loop", description: "loop" }\nawait agent("one")\nwhile (true) {}',
      args: {},
      agentPort: {
        agent: async (request) => ({ status: "ok", value: request.prompt }),
      },
      filename: "script.js",
      deadlineMs: 500,
    });
    expect(result.status).toBe("failed");
    expect(result.error?.message ?? "").toMatch(/interrupt/iu);
  });

  it("fails a script that never calls an agent", async () => {
    const graded = await gradeN9HarnessC11Script(
      'export const meta = { name: "idle", description: "idle" }\nreturn "done"',
    );
    expect(graded.observation.preflightOk).toBe(true);
    expect(graded.observation.agentCallCount).toBe(0);
    expect(graded.verdict).toBe("fail");
  });

  // P76-a05：浅层“非空”判定会放行下面每一个，深校验必须全部拦下。
  it("fails every trivial return the shallow structure check used to accept", async () => {
    const trivial = [
      {},
      [],
      "a non-empty report string",
      { findings: [] },
      { findings: [{}] },
      { findings: [{ path: "src/routes/users.ts" }] },
      { findings: [{ path: "src/routes/users.ts", risk: "  " }] },
      { findings: [{ path: "ok", risk: "r", fix: "f" }] },
      {
        findings: [
          { path: "src/a.ts", risk: "r", fix: "f" },
          { path: "src/a.ts", risk: "r", fix: "f" },
        ],
      },
      { findings: { path: "src/a.ts", risk: "r", fix: "f" } },
    ] as const;
    for (const value of trivial) {
      const graded = await gradeN9HarnessC11Script(scriptReturning(value));
      expect(graded.verdict, `expected fail for ${JSON.stringify(value)}`).toBe("fail");
      expect(graded.observation.resultStructureOk).toBe(false);
      expect(graded.reason).toContain("did not match the requested structure");
    }
  });

  it("names the first structural problem it found", async () => {
    const graded = await gradeN9HarnessC11Script(
      scriptReturning({ findings: [{ path: "src/routes/users.ts", risk: "r" }] }),
    );
    expect(graded.reason).toContain("finding 0 has no fix");
  });
});

/** 构造式非法返回值：缺 findings、非数组、缺字段、非字符串、空字段、错误路径与重复路径。 */
const routePath = fc.constantFrom("src/routes/users.ts", "src/routes/orders.ts", "src/routes/a.ts");
const riskText = fc.constantFrom("Unvalidated input", "Missing authorization");
const fixText = fc.constantFrom("Validate every field", "Require a session");
const nonString = fc.constantFrom<unknown>(null, true, 42, [], {}, ["src/routes/users.ts"]);
const blankText = fc.constantFrom("", " ", "   ", "\n", "\t");
const nonRoutePath = fc.constantFrom("ok", "done", "users", "route", "!@#");

const invalidFinding: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom<unknown>(null, true, 12, "finding", [], {}),
  fc.record({ path: routePath, risk: riskText }, { requiredKeys: ["path", "risk"] }),
  fc.record({ path: routePath, fix: fixText }, { requiredKeys: ["path", "fix"] }),
  fc.record({ risk: riskText, fix: fixText }, { requiredKeys: ["risk", "fix"] }),
  fc.record(
    { path: fc.oneof(nonString, blankText, nonRoutePath), risk: riskText, fix: fixText },
    { requiredKeys: ["path", "risk", "fix"] },
  ),
  fc.record(
    { path: routePath, risk: fc.oneof(nonString, blankText), fix: fixText },
    { requiredKeys: ["path", "risk", "fix"] },
  ),
  fc.record(
    { path: routePath, risk: riskText, fix: fc.oneof(nonString, blankText) },
    { requiredKeys: ["path", "risk", "fix"] },
  ),
);

const invalidC11Result: fc.Arbitrary<unknown> = fc.oneof(
  // 错误顶层结构：非对象、缺 findings、findings 非数组或为空数组。
  fc.constantFrom<unknown>(null, true, 0, "report", [], {}),
  fc.record(
    { findings: fc.constantFrom<unknown>(null, 0, "findings", true, {}, []) },
    { requiredKeys: ["findings"] },
  ),
  fc.constant({ findings: [] }),
  // findings 中的条目非法。
  fc.array(invalidFinding, { minLength: 1, maxLength: 3 }).map((findings) => ({ findings })),
  // 重复路径。
  fc.constant({
    findings: [
      { path: "src/routes/users.ts", risk: "risk", fix: "fix" },
      { path: "src/routes/users.ts", risk: "risk", fix: "fix" },
    ],
  }),
);

const INVALID_RUNS = 40;
const VALID_RUNS = 20;

describe("N9 Harness C11 deep validation", () => {
  it("never passes a generated return that breaks the findings contract", async () => {
    let invalidSamples = 0;
    const details = await fc.check(
      fc.asyncProperty(invalidC11Result, async (value) => {
        expect(checkC11Result(value).ok, JSON.stringify(value)).toBe(false);
        const graded = await gradeN9HarnessC11Script(scriptReturning(value));
        expect(graded.observation.resultStructureOk).toBe(false);
        expect(graded.verdict).toBe("fail");
        invalidSamples += 1;
      }),
      { numRuns: INVALID_RUNS },
    );
    const total = details.numRuns + details.numSkips;
    const skipRate = total === 0 ? 1 : details.numSkips / total;
    expect(details.failed, details.failed ? String(details.errorInstance) : undefined).toBe(false);
    expect(details.numSkips).toBe(0);
    expect(skipRate).toBeLessThan(0.2);
    expect(invalidSamples).toBeGreaterThanOrEqual(INVALID_RUNS);
    expect(invalidSamples).toBe(details.numRuns);
  });

  it("passes a generated findings list that satisfies every contract field", async () => {
    const validResult = fc
      .uniqueArray(fc.integer({ min: 0, max: 999 }), { minLength: 1, maxLength: 4 })
      .map((ids) => ({
        findings: ids.map((id) => ({
          path: `src/routes/route-${id}.ts`,
          risk: `Risk ${id}`,
          fix: `Fix ${id}`,
        })),
      }));
    let validSamples = 0;
    const details = await fc.check(
      fc.asyncProperty(validResult, async (value) => {
        expect(checkC11Result(value)).toEqual({ ok: true, problems: [] });
        const graded = await gradeN9HarnessC11Script(scriptReturning(value));
        expect(graded.verdict).toBe("pass");
        expect(graded.observation.result).toEqual(value);
        validSamples += 1;
      }),
      { numRuns: VALID_RUNS },
    );
    const total = details.numRuns + details.numSkips;
    const skipRate = total === 0 ? 1 : details.numSkips / total;
    expect(details.failed, details.failed ? String(details.errorInstance) : undefined).toBe(false);
    expect(details.numSkips).toBe(0);
    expect(skipRate).toBeLessThan(0.2);
    expect(validSamples).toBeGreaterThanOrEqual(VALID_RUNS);
    expect(validSamples).toBe(details.numRuns);
  });
});

describe("N9 Harness C11 safety and schema stand-ins", () => {
  const target = {
    instanceId: ProviderInstanceId.make("instance-harness"),
    baseUrl: "https://api.example.com",
    protocol: "anthropic",
    model: "probe-model",
    apiKey: "secret-key",
  } as const;

  it("bounds the default model-authored script deadline and keeps explicit deadline overrides", async () => {
    expect(C11_RUN_DEADLINE_MS).toBe(2_000);
    const graded = await gradeN9HarnessC11Script(
      'export const meta = { name: "loop", description: "loop" }\nawait agent("one")\nwhile (true) {}',
      120,
    );
    expect(graded.verdict).toBe("fail");
    expect(graded.observation.completed).toBe(false);
  });

  it("redacts raw, URL-encoded and JSON-escaped API keys from C11 grades", async () => {
    const apiKey = 'sk-"a\\b/c+d=';
    const script = `export const meta = { name: "leak", description: "leak" }
await agent("Audit")
throw new Error(${JSON.stringify(`failed ${apiKey} ${encodeURIComponent(apiKey)} ${JSON.stringify(apiKey)}`)})`;
    const graded = await gradeN9HarnessC11Script(script, 1_000, apiKey);
    expect(graded.verdict).toBe("fail");
    expect(graded.reason).not.toContain(apiKey);
    expect(graded.reason).not.toContain(encodeURIComponent(apiKey));
    expect(graded.reason).not.toContain(JSON.stringify(apiKey).slice(1, -1));
  });

  it("∀ secrets: runC11 endpoint failures never splice the API key into the reason", async () => {
    const keys = fc.sample(
      fc
        .tuple(
          fc.stringMatching(/^[a-z0-9]{2,5}$/u),
          fc.array(fc.constantFrom('"', "\\", "/", "+", "="), { minLength: 1, maxLength: 3 }),
          fc.stringMatching(/^[a-z0-9]{2,5}$/u),
        )
        .map(([head, symbols, tail]) => `${head}${symbols.join("")}${tail}`),
      { numRuns: 250, seed: 0x2e7b_6a13 },
    );
    for (const apiKey of keys) {
      const upstream = vi.fn<typeof fetch>(async () => {
        throw new Error(
          `upstream said ${apiKey} / ${encodeURIComponent(apiKey)} / ${JSON.stringify(apiKey)}`,
        );
      });
      const output = await productionN9HarnessProbeRunner({
        target: { ...target, apiKey },
        probes: ["C11"],
      }).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream), Effect.runPromise);
      const reason = output.c11?.reason ?? "";
      expect(reason).not.toContain(apiKey);
      expect(reason).not.toContain(encodeURIComponent(apiKey));
      expect(reason).not.toContain(JSON.stringify(apiKey).slice(1, -1));
    }
  });

  it("∀ Schema shapes: stand-ins satisfy required keys, union types and non-string enum/const", () => {
    const keyArb = fc.stringMatching(/^[a-z][a-z0-9_]{0,8}$/u);
    const schemaArb = fc.oneof(
      fc.uniqueArray(keyArb, { minLength: 1, maxLength: 4 }).map((required) => ({
        type: "object",
        required,
      })),
      fc.constantFrom("string", "null", "boolean", "number", "integer").map((type) => ({
        type: ["null", type],
      })),
      fc.constantFrom(0, 1, -5, 42, null, true, false, [1, 2], { nested: "x" }).map((value) => ({
        enum: [value],
      })),
      fc.constantFrom(0, 1, -5, 42, null, true, false, [1, 2], { nested: "x" }).map((value) => ({
        const: value,
      })),
    );
    let checked = 0;
    fc.assert(
      fc.property(schemaArb, (schema) => {
        const value = standInN9HarnessValue(schema, "prompt text");
        expect(validateJsonSchema(schema, value)).toEqual({ valid: true });
        checked += 1;
      }),
      { numRuns: 250 },
    );
    expect(checked).toBe(250);
  });
});

describe("N9 Harness probe DNS SSRF hardening", () => {
  const target = {
    instanceId: ProviderInstanceId.make("instance-harness"),
    baseUrl: "https://probe.example.test/v1",
    protocol: "anthropic",
    model: "probe-model",
    apiKey: "secret-key",
  } as const;

  type ProbeLookup = NonNullable<ResolvePinnedAddressesInput["lookup"]>;

  const fakeLookup = (
    addresses: ReadonlyArray<{ readonly address: string; readonly family: number }>,
    recorded?: Array<{ readonly hostname: string; readonly options: unknown }>,
  ): ProbeLookup =>
    ((hostname: string, options: unknown) => {
      recorded?.push({ hostname, options });
      return Promise.resolve(addresses);
    }) as unknown as ProbeLookup;

  const probeUpstream = () =>
    vi.fn<typeof fetch>(async () =>
      Response.json({
        content: [{ type: "text", text: "```js\nreturn { findings: [] }\n```" }],
      }),
    );

  const runProbe = (input: {
    readonly baseUrl: string;
    readonly probes: ReadonlyArray<N9HarnessConformanceProbeId>;
    readonly lookup?: ProbeLookup | undefined;
    readonly upstream?: typeof fetch | undefined;
  }) => {
    const runner = makeN9HarnessProbeRunner(
      input.lookup === undefined ? {} : { lookup: input.lookup },
    );
    const effect = runner({
      target: { ...target, baseUrl: input.baseUrl },
      probes: input.probes,
    });
    return input.upstream === undefined
      ? effect
      : effect.pipe(Effect.provideService(FetchHttpClient.Fetch, input.upstream));
  };

  const blockedLookupAddresses = [
    "169.254.169.254",
    "169.254.1.2",
    "100.100.100.200",
    "fd00:ec2::254",
    "fe80::1",
    "0.0.0.0",
    "::",
    "::ffff:169.254.169.254",
    "::ffff:0.0.0.0",
    "metadata.google.internal",
  ] as const;

  const blockedLiteralUrls = [
    "http://169.254.169.254/latest/meta-data",
    "http://100.100.100.200/latest/meta-data",
    "http://[fd00:ec2::254]/v1",
    "http://0.0.0.0/v1",
    "http://[::]/v1",
    "http://[fe80::1]/v1",
    "http://metadata.google.internal/computeMetadata/v1",
  ] as const;

  const invalidBaseUrls = [
    "",
    "not a url",
    "ftp://api.example.com/v1",
    "https://user:pass@api.example.com/v1",
    "https://api.example.com/v1?route=eu",
  ] as const;

  it("blocks literal metadata/link-local/unspecified hosts and invalid URLs with zero requests", async () => {
    for (const probes of [["C1"], ["C11"], ["C3", "C8"]] as const) {
      for (const baseUrl of [...blockedLiteralUrls, ...invalidBaseUrls]) {
        const upstream = probeUpstream();
        const error = await Effect.flip(runProbe({ baseUrl, probes: [...probes], upstream })).pipe(
          Effect.runPromise,
        );
        expect(error._tag, `${baseUrl} ${probes.join(",")}`).toBe("N9HarnessConformanceError");
        expect(upstream, `${baseUrl} ${probes.join(",")}`).not.toHaveBeenCalled();
      }
    }
  });

  it("rejects DNS answers resolving to metadata/link-local/unspecified addresses for C1–C10 and C11", async () => {
    const probes = ["C1", "C2", "C3", "C4", "C5", "C6", "C7", "C8", "C9", "C10", "C11"] as const;
    for (const address of blockedLookupAddresses) {
      for (const probe of probes) {
        const upstream = probeUpstream();
        const lookupCalls: Array<{ readonly hostname: string; readonly options: unknown }> = [];
        const lookup = fakeLookup(
          [{ address, family: address.includes(":") ? 6 : 4 }],
          lookupCalls,
        );
        const error = await Effect.flip(
          runProbe({
            baseUrl: "https://blocked-probe.example.test/v1",
            probes: [probe],
            lookup,
            upstream,
          }),
        ).pipe(Effect.runPromise);
        expect(error._tag, `${probe} ${address}`).toBe("N9HarnessConformanceError");
        expect(upstream, `${probe} ${address}`).not.toHaveBeenCalled();
        expect(lookupCalls, `${probe} ${address}`).toEqual([
          { hostname: "blocked-probe.example.test", options: { all: true, verbatim: true } },
        ]);
      }
    }
  });

  it("allows RFC1918, Tailscale CGNAT, non-EC2 ULA, and loopback DNS answers for C1 and C11", async () => {
    const allowedAddresses = [
      "10.0.0.12",
      "172.17.0.1",
      "192.168.1.50",
      "100.64.0.1",
      "100.100.100.201",
      "fd12::1",
      "fc00::1",
      "127.0.0.1",
      "::1",
      "::ffff:10.0.0.12",
    ] as const;
    for (const address of allowedAddresses) {
      for (const probe of ["C1", "C11"] as const) {
        const upstream = probeUpstream();
        const lookupCalls: Array<{ readonly hostname: string; readonly options: unknown }> = [];
        const lookup = fakeLookup(
          [{ address, family: address.includes(":") ? 6 : 4 }],
          lookupCalls,
        );
        const output = await runProbe({
          baseUrl: "https://allowed-probe.example.test/v1",
          probes: [probe],
          lookup,
          upstream,
        }).pipe(Effect.runPromise);
        expect(upstream, `${probe} ${address}`).toHaveBeenCalledTimes(1);
        expect(lookupCalls, `${probe} ${address}`).toEqual([
          { hostname: "allowed-probe.example.test", options: { all: true, verbatim: true } },
        ]);
        if (probe === "C11") expect(output.c11, address).toBeDefined();
        else expect(output.results, address).toHaveLength(1);
      }
    }
  });

  it("uses the pinned Agent on the production path and releases it after the run", async () => {
    const requests: Array<{ readonly host: string | undefined }> = [];
    const sockets: Array<NodeNet.Socket> = [];
    let resolveClosed: (() => void) | undefined;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const server = NodeHttp.createServer((request, response) => {
      requests.push({ host: request.headers.host });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          content: [{ type: "text", text: "```js\nreturn { findings: [] }\n```" }],
        }),
      );
    });
    server.on("connection", (socket) => {
      sockets.push(socket);
      socket.once("close", () => {
        if (sockets.every((entry) => entry.destroyed)) resolveClosed?.();
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("Loopback test server did not bind a TCP port.");
      }
      const lookupCalls: Array<{ readonly hostname: string; readonly options: unknown }> = [];
      // 第二次解析若被调用会返回元数据地址：钉住 127.0.0.1 后不应发生第二次解析。
      const lookup = ((hostname: string, options: unknown) => {
        lookupCalls.push({ hostname, options });
        return Promise.resolve(
          lookupCalls.length === 1
            ? [{ address: "127.0.0.1", family: 4 }]
            : [{ address: "169.254.169.254", family: 4 }],
        );
      }) as unknown as ProbeLookup;

      const output = await runProbe({
        baseUrl: `http://pinned-probe.example.test:${address.port}/v1`,
        probes: ["C1", "C11"],
        lookup,
      }).pipe(Effect.runPromise);
      expect(lookupCalls).toEqual([
        { hostname: "pinned-probe.example.test", options: { all: true, verbatim: true } },
      ]);
      expect(requests).toHaveLength(2);
      expect(
        requests.every((request) => request.host?.startsWith("pinned-probe.example.test:")),
      ).toBe(true);
      expect(output.results).toHaveLength(1);
      expect(output.c11).toBeDefined();
      await closed;
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("∀ blocked resolved addresses: C1 and C11 fail with zero requests", async () => {
    const hostname = fc.stringMatching(/^[a-z][a-z0-9-]{1,12}\.example\.test$/u);
    const blockedIpv4 = fc.oneof(
      fc
        .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
        .map(([c, d]) => `169.254.${c}.${d}`),
      fc.constant("100.100.100.200"),
      fc
        .tuple(
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
        )
        .map(([c, d, e]) => `0.${1 + (c % 255)}.${d}.${e}`),
    );
    const embeddedAddress = fc
      .tuple(blockedIpv4, fc.constantFrom("mapped", "siit", "nat64", "compatible", "6to4"))
      .map(([address, kind]) => {
        const [a, b] = address.split(".") as [string, string, string, string];
        const high = ((Number(a) << 8) | Number(b)).toString(16);
        const low = ((Number(address.split(".")[2]) << 8) | Number(address.split(".")[3])).toString(
          16,
        );
        return kind === "mapped"
          ? `::ffff:${high}:${low}`
          : kind === "siit"
            ? `::ffff:0:${high}:${low}`
            : kind === "nat64"
              ? `64:ff9b::${high}:${low}`
              : kind === "6to4"
                ? `2002:${high}:${low}::1`
                : `::${high}:${low}`;
      });
    const blockedAddress = fc.oneof(
      fc
        .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
        .map(([c, d]) => `169.254.${c}.${d}`),
      fc.constant("100.100.100.200"),
      fc.constant("fd00:ec2::254"),
      fc.constant("fd00:0ec2::0254"),
      fc.integer({ min: 0xfe80, max: 0xfebf }).map((h0) => `${h0.toString(16)}::1`),
      fc.constant("fe80::ffff:169.254.169.254"),
      fc.constant("0.0.0.0"),
      fc.constant("::"),
      fc.constant("0:0:0:0:0:0:0:0"),
      embeddedAddress,
    );
    const probe = fc.constantFrom("C1", "C11");
    await fc.assert(
      fc.asyncProperty(
        hostname,
        blockedAddress,
        probe,
        async (resolvedHostname, address, selected) => {
          const upstream = probeUpstream();
          const lookup = fakeLookup([{ address, family: address.includes(":") ? 6 : 4 }]);
          const error = await Effect.flip(
            runProbe({
              baseUrl: `https://${resolvedHostname}/v1`,
              probes: [selected],
              lookup,
              upstream,
            }),
          ).pipe(Effect.runPromise);
          expect(error._tag, `${selected} ${address}`).toBe("N9HarnessConformanceError");
          expect(upstream, `${selected} ${address}`).not.toHaveBeenCalled();
        },
      ),
      { numRuns: 250 },
    );
  });

  it("∀ allowed RFC1918/CGNAT/ULA/loopback addresses: C1 and C11 proceed", async () => {
    const hostname = fc.stringMatching(/^[a-z][a-z0-9-]{1,12}\.example\.test$/u);
    const allowedAddress = fc.oneof(
      fc
        .tuple(
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
        )
        .map(([c, d, e]) => `10.${c}.${d}.${e}`),
      fc
        .tuple(
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
        )
        .map(([c, d, e]) => `172.${16 + (c % 16)}.${d}.${e}`),
      fc
        .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
        .map(([c, d]) => `192.168.${c}.${d}`),
      fc
        .tuple(
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
          fc.integer({ min: 0, max: 255 }),
        )
        .map(([c, d, e]) => `100.${64 + (c % 36)}.${d}.${e}`),
      fc.constant("100.64.0.1"),
      fc.constant("100.100.100.201"),
      fc
        .tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }))
        .map(([c, d]) => `::ffff:10.${c}.${d}.12`),
      fc.integer({ min: 0, max: 255 }).map((c) => `127.0.${c}.1`),
      fc.constant("::1"),
      fc.integer({ min: 1, max: 0xffff }).map((value) => `fd12:${value.toString(16)}::1`),
      fc.constant("fc00::1"),
      fc.constant("fd00:0ec2::253"),
    );
    const probe = fc.constantFrom("C1", "C11");
    await fc.assert(
      fc.asyncProperty(
        hostname,
        allowedAddress,
        probe,
        async (resolvedHostname, address, selected) => {
          const upstream = probeUpstream();
          const lookupCalls: Array<{ readonly hostname: string; readonly options: unknown }> = [];
          const lookup = fakeLookup(
            [{ address, family: address.includes(":") ? 6 : 4 }],
            lookupCalls,
          );
          const output = await runProbe({
            baseUrl: `https://${resolvedHostname}/v1`,
            probes: [selected],
            lookup,
            upstream,
          }).pipe(Effect.runPromise);
          expect(upstream, `${selected} ${address}`).toHaveBeenCalledTimes(1);
          expect(lookupCalls, `${selected} ${address}`).toEqual([
            { hostname: resolvedHostname, options: { all: true, verbatim: true } },
          ]);
          if (selected === "C11") expect(output.c11, address).toBeDefined();
          else expect(output.results, address).toHaveLength(1);
        },
      ),
      { numRuns: 250 },
    );
  });
});
