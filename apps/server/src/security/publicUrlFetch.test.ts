// 职责：验证 `publicUrlFetch` 的 IP/域名 SSRF 拦截、逐跳重定向、凭证剥离、大小限制与属性不变量。
// 边界：通过注入的 `HttpClient` 与 `resolveAddresses` 执行，不发起真实网络请求或使用 mock。
// 不变量：所有阻断属性均配套非空合法公网 Witness 用例，防止因前提不触发导致空真假绿。
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as fc from "fast-check";
import { HttpClient, HttpClientResponse } from "effect/http";

import {
  type AddressResolver,
  PublicUrlFetchError,
  assertPublicUrl,
  buildImageRefererCandidates,
  fetchPublicWithHopValidation,
  isBlockedPublicIp,
} from "./publicUrlFetch.ts";

const PUBLIC_IP = "93.184.216.34";

const staticResolver =
  (map: Readonly<Record<string, ReadonlyArray<string>>>): AddressResolver =>
  (hostname) =>
    Effect.succeed(map[hostname] ?? [PUBLIC_IP]);

const makeClient = (
  handler: (request: {
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
  }) => Response,
) =>
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(request, handler({ url: request.url, headers: request.headers })),
    ),
  );

// oxlint-disable-next-line n9code/no-manual-effect-runtime-in-tests -- fast-check owns the async case loop; each sample executes against an injected HttpClient and resolver.
const runEffect = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const toIpv4HexPair = (octets: readonly [number, number, number, number]): string => {
  const high = ((octets[0] << 8) | octets[1]).toString(16);
  const low = ((octets[2] << 8) | octets[3]).toString(16);
  return `${high}:${low}`;
};

const isKnownBlockedIpv4 = (octets: readonly [number, number, number, number]): boolean => {
  const [a, b, c] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 0 && c === 2) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && b >= 18 && b <= 19) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
};

const blockedIpv4Arb = fc.oneof(
  fc.tuple(
    fc.constant(0),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  ),
  fc.tuple(
    fc.constant(10),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  ),
  fc.tuple(
    fc.constant(100),
    fc.integer({ min: 64, max: 127 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  ),
  fc.tuple(
    fc.constant(127),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  ),
  fc.tuple(
    fc.constant(169),
    fc.constant(254),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  ),
  fc.tuple(
    fc.constant(172),
    fc.integer({ min: 16, max: 31 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  ),
  fc.tuple(
    fc.constant(192),
    fc.constant(168),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  ),
  fc.tuple(fc.constant(192), fc.constant(0), fc.constant(2), fc.integer({ min: 0, max: 255 })),
  fc.tuple(
    fc.constant(198),
    fc.integer({ min: 18, max: 19 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  ),
  fc.tuple(fc.constant(198), fc.constant(51), fc.constant(100), fc.integer({ min: 0, max: 255 })),
  fc.tuple(fc.constant(203), fc.constant(0), fc.constant(113), fc.integer({ min: 0, max: 255 })),
  fc.tuple(
    fc.integer({ min: 224, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  ),
);

const publicIpv4Arb = fc
  .tuple(
    fc.integer({ min: 1, max: 223 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
    fc.integer({ min: 0, max: 255 }),
  )
  .filter((octets) => !isKnownBlockedIpv4(octets));

describe("isBlockedPublicIp", () => {
  it("blocks private, loopback, link-local, CGNAT, documentation, benchmark, multicast, and reserved IPs", () => {
    const blocked = [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "192.0.2.1",
      "198.51.100.1",
      "203.0.113.1",
      "198.18.0.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "0:0:0:0:0:ffff:7f00:1",
      "64:ff9b::127.0.0.1",
      "64:ff9b::7f00:1",
      "fc00::1",
      "fd7a:115c:a1e0::1",
      "fe80::1",
      "fe80::1%eth0",
      "ff02::1",
      "2001:db8::1",
      "3fff::1",
      "not-an-ip",
      "",
    ];
    for (const ip of blocked) {
      assert.isTrue(isBlockedPublicIp(ip), `expected blocked IP: ${ip}`);
    }
    assert.isFalse(isBlockedPublicIp(PUBLIC_IP));
    assert.isFalse(isBlockedPublicIp("1.1.1.1"));
    assert.isFalse(isBlockedPublicIp("2606:2800:220:1:248:1893:25c8:1946"));
  });

  it("satisfies IPv4 blocking and IPv4-mapped/NAT64 preservation properties", () => {
    fc.assert(
      fc.property(blockedIpv4Arb, (octets) => {
        const ip = octets.join(".");
        assert.isTrue(isBlockedPublicIp(ip));
        assert.isTrue(isBlockedPublicIp(`::ffff:${ip}`));
        assert.isTrue(isBlockedPublicIp(`::ffff:${toIpv4HexPair(octets)}`));
        assert.isTrue(isBlockedPublicIp(`64:ff9b::${ip}`));
      }),
    );
    fc.assert(
      fc.property(publicIpv4Arb, (octets) => {
        const ip = octets.join(".");
        assert.isFalse(isBlockedPublicIp(ip));
      }),
    );
  });
});

describe("assertPublicUrl", () => {
  it.effect("rejects non-http schemes, embedded credentials, internal hosts, and blocked IPs", () =>
    Effect.gen(function* () {
      const resolver = staticResolver({ "example.com": [PUBLIC_IP] });
      const cases = [
        ["file:///etc/passwd", "invalid_url"],
        ["ftp://example.com/resource", "invalid_url"],
        ["https://user:pass@example.com/resource", "invalid_url"],
        ["http://metadata.google.internal/computeMetadata/v1/", "blocked_host"],
        ["http://host.docker.internal/health", "blocked_host"],
        ["http://localhost/admin", "blocked_host"],
        ["http://app.localhost/admin", "blocked_host"],
        ["http://printer.local/", "blocked_host"],
        ["http://api.internal/", "blocked_host"],
        ["http://box.tailnet.ts.net/", "blocked_host"],
        ["http://intranet/", "blocked_host"],
        ["https://example.com../", "blocked_host"],
        ["http://127.0.0.1/admin", "blocked_ip"],
        ["http://[::ffff:7f00:1]/admin", "blocked_ip"],
        ["http://169.254.169.254/latest/meta-data/", "blocked_ip"],
        ["http://[fc00::1]/", "blocked_ip"],
        ["http://[fe80::1]/", "blocked_ip"],
      ] as const;

      for (const [url, expectedReason] of cases) {
        const error = yield* assertPublicUrl(url, resolver).pipe(Effect.flip);
        assert.instanceOf(error, PublicUrlFetchError);
        assert.strictEqual(error.reason, expectedReason, `unexpected reason for ${url}`);
      }

      const witness = yield* assertPublicUrl("https://example.com/image.png", resolver);
      assert.strictEqual(witness.href, "https://example.com/image.png");
    }),
  );

  it.effect("fails closed when DNS returns any non-public IP or no addresses", () =>
    Effect.gen(function* () {
      const mixedError = yield* assertPublicUrl(
        "https://dual.example.com/",
        staticResolver({ "dual.example.com": [PUBLIC_IP, "127.0.0.1"] }),
      ).pipe(Effect.flip);
      assert.strictEqual(mixedError.reason, "blocked_ip");

      const emptyError = yield* assertPublicUrl(
        "https://empty.example.com/",
        staticResolver({ "empty.example.com": [] }),
      ).pipe(Effect.flip);
      assert.strictEqual(emptyError.reason, "dns_failed");
    }),
  );
});

describe("buildImageRefererCandidates", () => {
  it("builds deduplicated origin, registrable domain, and empty referer candidates", () => {
    assert.deepStrictEqual(buildImageRefererCandidates("https://img.example.co.uk/pic.png"), [
      "https://img.example.co.uk/",
      "https://example.co.uk/",
      "",
    ]);
    assert.deepStrictEqual(buildImageRefererCandidates("https://example.com/pic.png"), [
      "https://example.com/",
      "",
    ]);
    assert.deepStrictEqual(buildImageRefererCandidates("https://my-app.vercel.app/pic.png"), [
      "https://my-app.vercel.app/",
      "",
    ]);
    assert.deepStrictEqual(buildImageRefererCandidates(`https://${PUBLIC_IP}/pic.png`), [
      `https://${PUBLIC_IP}/`,
      "",
    ]);
    assert.deepStrictEqual(buildImageRefererCandidates("file:///etc/passwd"), []);
  });

  it("produces unique candidates starting with origin and ending with empty string", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("http", "https"),
        fc.array(fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/u), { minLength: 1, maxLength: 3 }),
        fc.constantFrom("com", "co.uk", "io", "vercel.app"),
        (scheme, labels, suffix) => {
          const url = `${scheme}://${labels.join(".")}.${suffix}/asset.png`;
          const candidates = buildImageRefererCandidates(url);
          const origin = `${new URL(url).origin}/`;
          assert.strictEqual(candidates[0], origin);
          assert.strictEqual(candidates.at(-1), "");
          assert.strictEqual(new Set(candidates).size, candidates.length);
        },
      ),
    );
  });
});

describe("fetchPublicWithHopValidation", () => {
  it.effect("returns body and metadata for a valid public 200 witness", () =>
    Effect.gen(function* () {
      const payload = new Uint8Array([1, 2, 3, 4]);
      const client = makeClient(
        () =>
          new Response(payload, {
            status: 200,
            headers: { "content-type": "image/png; charset=binary" },
          }),
      );
      const result = yield* fetchPublicWithHopValidation({
        url: "https://cdn.example.com/photo.png",
        allowedContentTypePrefixes: ["image/"],
        resolveAddresses: staticResolver({ "cdn.example.com": [PUBLIC_IP] }),
      }).pipe(Effect.provideService(HttpClient.HttpClient, client));

      assert.strictEqual(result.url, "https://cdn.example.com/photo.png");
      assert.strictEqual(result.status, 200);
      assert.strictEqual(result.contentType, "image/png");
      assert.strictEqual(result.redirectCount, 0);
      assert.deepStrictEqual(result.body, payload);
    }),
  );

  it.effect("blocks DNS rebinding on redirect hop without contacting the private IP", () =>
    Effect.gen(function* () {
      let lookupCount = 0;
      const requested: Array<string> = [];
      const resolver: AddressResolver = () => {
        lookupCount += 1;
        return Effect.succeed(lookupCount === 1 ? [PUBLIC_IP] : ["127.0.0.1"]);
      };
      const client = makeClient((request) => {
        requested.push(request.url);
        return new Response(null, {
          status: 302,
          headers: { location: "https://rebind.example.com/final" },
        });
      });

      const error = yield* fetchPublicWithHopValidation({
        url: "https://rebind.example.com/start",
        resolveAddresses: resolver,
      }).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip);

      assert.strictEqual(error.reason, "blocked_ip");
      assert.deepStrictEqual(requested, ["https://rebind.example.com/start"]);
    }),
  );

  it.effect("blocks 302 redirects to 127.0.0.1 and https-to-http downgrades", () =>
    Effect.gen(function* () {
      const requested: Array<string> = [];
      const loopbackClient = makeClient((request) => {
        requested.push(request.url);
        return new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1/secret" },
        });
      });
      const loopbackError = yield* fetchPublicWithHopValidation({
        url: "http://public.example.com/go",
        resolveAddresses: staticResolver({ "public.example.com": [PUBLIC_IP] }),
      }).pipe(Effect.provideService(HttpClient.HttpClient, loopbackClient), Effect.flip);
      assert.strictEqual(loopbackError.reason, "blocked_ip");
      assert.deepStrictEqual(requested, ["http://public.example.com/go"]);

      const downgradeRequested: Array<string> = [];
      const downgradeClient = makeClient((request) => {
        downgradeRequested.push(request.url);
        return new Response(null, {
          status: 302,
          headers: { location: "http://public.example.com/plain" },
        });
      });
      const downgradeError = yield* fetchPublicWithHopValidation({
        url: "https://public.example.com/tls",
        resolveAddresses: staticResolver({ "public.example.com": [PUBLIC_IP] }),
      }).pipe(Effect.provideService(HttpClient.HttpClient, downgradeClient), Effect.flip);
      assert.strictEqual(downgradeError.reason, "protocol_downgrade");
      assert.deepStrictEqual(downgradeRequested, ["https://public.example.com/tls"]);
    }),
  );

  it.effect(
    "strips sensitive headers across origins and keeps them stripped if redirected back",
    () =>
      Effect.gen(function* () {
        const seen: Array<{
          readonly url: string;
          readonly headers: Readonly<Record<string, string>>;
        }> = [];
        const client = makeClient((request) => {
          seen.push(request);
          if (request.url === "https://a.example.com/start") {
            return new Response(null, {
              status: 302,
              headers: { location: "https://a.example.com/same" },
            });
          }
          if (request.url === "https://a.example.com/same") {
            return new Response(null, {
              status: 302,
              headers: { location: "https://b.example.net/bounce" },
            });
          }
          if (request.url === "https://b.example.net/bounce") {
            return new Response(null, {
              status: 302,
              headers: { location: "https://a.example.com/final" },
            });
          }
          return new Response("ok", { status: 200, headers: { "content-type": "image/webp" } });
        });

        const result = yield* fetchPublicWithHopValidation({
          url: "https://a.example.com/start",
          headers: {
            Authorization: "Bearer secret",
            Cookie: "sid=1",
            "Proxy-Authorization": "Basic xyz",
            Accept: "image/*",
          },
          resolveAddresses: staticResolver({
            "a.example.com": [PUBLIC_IP],
            "b.example.net": [PUBLIC_IP],
          }),
        }).pipe(Effect.provideService(HttpClient.HttpClient, client));

        assert.strictEqual(result.redirectCount, 3);
        assert.strictEqual(seen[0]?.headers.authorization, "Bearer secret");
        assert.strictEqual(seen[1]?.headers.authorization, "Bearer secret");
        assert.strictEqual(seen[1]?.headers.cookie, "sid=1");
        assert.strictEqual(seen[2]?.headers.authorization, undefined);
        assert.strictEqual(seen[2]?.headers.cookie, undefined);
        assert.strictEqual(seen[2]?.headers["proxy-authorization"], undefined);
        assert.strictEqual(seen[2]?.headers.accept, "image/*");
        assert.strictEqual(seen[3]?.headers.authorization, undefined);
        assert.strictEqual(seen[3]?.headers.cookie, undefined);
      }),
  );

  it.effect("enforces maxRedirects, content-type prefixes, and maxBytes", () =>
    Effect.gen(function* () {
      const resolver = staticResolver({ "public.example.com": [PUBLIC_IP] });

      const loopClient = makeClient(
        (request) => new Response(null, { status: 302, headers: { location: request.url } }),
      );
      const tooMany = yield* fetchPublicWithHopValidation({
        url: "https://public.example.com/loop",
        maxRedirects: 2,
        resolveAddresses: resolver,
      }).pipe(Effect.provideService(HttpClient.HttpClient, loopClient), Effect.flip);
      assert.strictEqual(tooMany.reason, "too_many_redirects");

      const htmlClient = makeClient(
        () => new Response("<html/>", { status: 200, headers: { "content-type": "text/html" } }),
      );
      const badType = yield* fetchPublicWithHopValidation({
        url: "https://public.example.com/page",
        allowedContentTypePrefixes: ["image/"],
        resolveAddresses: resolver,
      }).pipe(Effect.provideService(HttpClient.HttpClient, htmlClient), Effect.flip);
      assert.strictEqual(badType.reason, "content_type");

      const bigHeaderClient = makeClient(
        () =>
          new Response("123456", {
            status: 200,
            headers: { "content-type": "image/png", "content-length": "999" },
          }),
      );
      const headerTooLarge = yield* fetchPublicWithHopValidation({
        url: "https://public.example.com/big-header",
        maxBytes: 10,
        resolveAddresses: resolver,
      }).pipe(Effect.provideService(HttpClient.HttpClient, bigHeaderClient), Effect.flip);
      assert.strictEqual(headerTooLarge.reason, "body_too_large");

      const bigStreamClient = makeClient(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array(6));
                controller.enqueue(new Uint8Array(6));
                controller.close();
              },
            }),
            { status: 200, headers: { "content-type": "image/png" } },
          ),
      );
      const streamTooLarge = yield* fetchPublicWithHopValidation({
        url: "https://public.example.com/big-stream",
        maxBytes: 10,
        resolveAddresses: resolver,
      }).pipe(Effect.provideService(HttpClient.HttpClient, bigStreamClient), Effect.flip);
      assert.strictEqual(streamTooLarge.reason, "body_too_large");
    }),
  );

  it("never issues a request to a blocked redirect target across generated chains", () =>
    fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 2 }),
        fc.constantFrom(
          "http://127.0.0.1/blocked",
          "https://10.0.0.5/blocked",
          "https://[::ffff:7f00:1]/blocked",
          "http://metadata.google.internal/blocked",
          "http://hop-downgrade.example.com/blocked",
        ),
        async (safeHops, blockedTarget) => {
          const requested: Array<string> = [];
          const client = makeClient((request) => {
            requested.push(request.url);
            const hopIndex = Number(new URL(request.url).pathname.slice(1));
            const next =
              hopIndex < safeHops
                ? `https://hop-${hopIndex + 1}.example.com/${hopIndex + 1}`
                : blockedTarget;
            return new Response(null, { status: 302, headers: { location: next } });
          });

          const error = await runEffect(
            fetchPublicWithHopValidation({
              url: "https://hop-0.example.com/0",
              maxRedirects: 3,
              resolveAddresses: staticResolver({}),
            }).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip),
          );

          assert.strictEqual(requested.includes(blockedTarget), false);
          assert.isTrue(
            error.reason === "blocked_ip" ||
              error.reason === "blocked_host" ||
              error.reason === "protocol_downgrade",
          );
        },
      ),
    ));
});
