// 职责：验证 GitHub Issue 自动采集脱敏、去重限流与上传回退逻辑（含 fast-check 属性测试）。
// 边界与依赖：仅测纯函数与注入式 runner/fetch，不向真实 GitHub 仓库发请求。
// 核心不变量：任何密钥或主目录名均被服务端脱敏；同指纹去重且失败释放配额；fallbackUrl 始终 <= 8192。
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  buildBoundedFallbackIssueUrl,
  composeGithubIssueDocument,
  createGithubIssuePreviewStore,
  createUploadRateLimitStore,
  extractGithubIssueUrl,
  parseGithubIssueConfirm,
  parseReportGithubIssueBody,
  redactIssueText,
  resolveIssueRepositoryFromReleasesUrl,
  storeGithubIssuePreview,
  takeGithubIssuePreview,
  uploadGithubIssue,
} from "./githubIssueUploader.ts";

describe("githubIssueUploader", () => {
  it("redacts tokens, GitHub PATs, credentials, and home directories", () => {
    const sample =
      'Bearer secret.jwt.token sk-1234567890abcdef ghp_1234567890abcdef token=mysecret {"access_token":"ya29opaquevalue1234567890"} refresh_token: 1zzopaquerefresh client_secret=GOCSPXzzopaque /Users/alice/proj /home/bob/app C:\\Users\\carol\\repo';
    const redacted = redactIssueText(sample);
    expect(redacted).not.toContain("secret.jwt.token");
    expect(redacted).not.toContain("sk-1234567890abcdef");
    expect(redacted).not.toContain("ghp_1234567890abcdef");
    expect(redacted).not.toContain("mysecret");
    // Compound snake_case credential keys must redact their value, not slip past a `\b` anchor.
    expect(redacted).not.toContain("ya29opaquevalue1234567890");
    expect(redacted).not.toContain("1zzopaquerefresh");
    expect(redacted).not.toContain("GOCSPXzzopaque");
    expect(redacted).not.toContain("alice");
    expect(redacted).not.toContain("bob");
    expect(redacted).not.toContain("carol");

    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9_]{12,24}$/),
        fc.stringMatching(/^[a-z]{3,12}$/),
        (secretBody, username) => {
          const ghToken = `ghp_${secretBody}`;
          const raw = `err ${ghToken} /Users/${username}/code`;
          const out = redactIssueText(raw);
          expect(out).not.toContain(ghToken);
          expect(out).not.toContain(`/Users/${username}`);
        },
      ),
    );
  });

  it("validates payload size and types and bounds fallbackUrl length", () => {
    expect(parseReportGithubIssueBody("")).toEqual({ ok: true, value: {} });
    expect(parseReportGithubIssueBody("[]")).toEqual({ ok: false, error: "invalid_request" });
    expect(parseReportGithubIssueBody('{"title":123}')).toEqual({
      ok: false,
      error: "invalid_request",
    });
    expect(parseReportGithubIssueBody("x".repeat(40_000))).toEqual({
      ok: false,
      error: "invalid_request",
    });

    fc.assert(
      fc.property(fc.string({ minLength: 0, maxLength: 5000 }), (body) => {
        const url = buildBoundedFallbackIssueUrl("bug: test", body);
        expect(url.startsWith("https://github.com/kwannz/N9/issues/new?")).toBe(true);
        expect(url.length).toBeLessThanOrEqual(8192);
      }),
    );
  });

  it("derives repository strictly from trusted GitHub releases URL", () => {
    expect(resolveIssueRepositoryFromReleasesUrl("https://github.com/kwannz/N9/releases")).toBe(
      "kwannz/N9",
    );
    expect(resolveIssueRepositoryFromReleasesUrl("https://evil.example/a/b/releases")).toBeNull();
  });

  it("deduplicates matching fingerprints, enforces rate limits, and releases failed slots", async () => {
    const store = createUploadRateLimitStore();
    const doc = composeGithubIssueDocument({
      client: { source: "sidebar-bot-card", error: "Boom sk-1234567890abcdef" },
      serverVersion: "0.3.5",
      serverPlatform: "darwin/arm64",
    });
    expect(doc.body).not.toContain("sk-1234567890abcdef");
    expect(extractGithubIssueUrl("https://github.com/kwannz/N9/issues/42\n")).toBe(
      "https://github.com/kwannz/N9/issues/42",
    );

    const failed = await uploadGithubIssue({
      title: doc.title,
      body: doc.body,
      fingerprint: doc.fingerprint,
      collectedServerFailures: 0,
      fallbackUrl: doc.fallbackUrl,
      rateLimitStore: store,
      nowMs: 1_000,
      runGh: async () => ({
        error: { code: "ENOENT", message: "gh not found" },
        stdout: "",
        stderr: "",
      }),
    });
    expect(failed.uploaded).toBe(false);
    expect(failed.reason).toBe("unauthenticated");

    const ok = await uploadGithubIssue({
      title: doc.title,
      body: doc.body,
      fingerprint: doc.fingerprint,
      collectedServerFailures: 0,
      fallbackUrl: doc.fallbackUrl,
      rateLimitStore: store,
      nowMs: 2_000,
      runGh: async () => ({
        error: null,
        stdout: "https://github.com/kwannz/N9/issues/99\n",
        stderr: "",
      }),
    });
    expect(ok).toMatchObject({
      uploaded: true,
      issueUrl: "https://github.com/kwannz/N9/issues/99",
    });

    const dup = await uploadGithubIssue({
      title: doc.title,
      body: doc.body,
      fingerprint: doc.fingerprint,
      collectedServerFailures: 0,
      fallbackUrl: doc.fallbackUrl,
      rateLimitStore: store,
      nowMs: 3_000,
      runGh: async () => ({
        error: null,
        stdout: "https://github.com/kwannz/N9/issues/100\n",
        stderr: "",
      }),
    });
    expect(dup).toMatchObject({
      uploaded: false,
      reason: "duplicate",
      issueUrl: "https://github.com/kwannz/N9/issues/99",
    });
  });

  it("uploads via GitHub REST API when token is configured", async () => {
    const store = createUploadRateLimitStore();
    const res = await uploadGithubIssue({
      title: "bug: api upload",
      body: "details",
      fingerprint: "fp-api",
      collectedServerFailures: 1,
      fallbackUrl: "https://github.com/kwannz/N9/issues/new?title=test",
      githubToken: "ghp_mocktokenvalue123456",
      rateLimitStore: store,
      nowMs: 5_000,
      fetchImpl: async () => ({
        ok: true,
        status: 201,
        json: async () => ({ html_url: "https://github.com/kwannz/N9/issues/101" }),
      }),
    });
    expect(res).toMatchObject({
      uploaded: true,
      issueUrl: "https://github.com/kwannz/N9/issues/101",
    });
  });

  it("uploads exactly the previewed body (what you see is what is sent)", async () => {
    const store = createGithubIssuePreviewStore();
    const document = composeGithubIssueDocument({
      client: { source: "sidebar-bot-card", error: "Boom access_token=ya29.secretvalue123456" },
      serverVersion: "0.3.5",
      serverPlatform: "darwin/arm64",
    });
    // The preview response returns this exact body; the confirm must upload it unchanged.
    const previewedBody = document.body;
    expect(previewedBody).not.toContain("ya29.secretvalue123456");
    const previewId = storeGithubIssuePreview(
      {
        title: document.title,
        body: previewedBody,
        fingerprint: document.fingerprint,
        collectedServerFailures: document.collectedServerFailures,
        fallbackUrl: document.fallbackUrl,
      },
      1_000,
      store,
    );

    const record = takeGithubIssuePreview(previewId, 2_000, store);
    expect(record).not.toBeNull();
    let sentBody: string | undefined;
    const result = await uploadGithubIssue({
      ...record!,
      nowMs: 2_000,
      runGh: async (input) => {
        sentBody = input.body;
        return { error: null, stdout: "https://github.com/kwannz/N9/issues/7\n", stderr: "" };
      },
    });
    expect(result.uploaded).toBe(true);
    expect(sentBody).toBe(previewedBody);

    // A preview id is single-use and cannot be replayed to send again.
    expect(takeGithubIssuePreview(previewId, 2_001, store)).toBeNull();
  });

  it("drops a preview once it expires and parses only a well-formed confirm", () => {
    const store = createGithubIssuePreviewStore();
    const id = storeGithubIssuePreview(
      { title: "t", body: "b", fingerprint: "f", collectedServerFailures: 0, fallbackUrl: "u" },
      1_000,
      store,
    );
    expect(takeGithubIssuePreview(id, 1_000 + 10 * 60_000 + 1, store)).toBeNull();

    expect(parseGithubIssueConfirm('{"action":"confirm","previewId":"abc"}')).toEqual({
      previewId: "abc",
    });
    expect(parseGithubIssueConfirm('{"action":"preview","title":"x"}')).toBeNull();
    expect(parseGithubIssueConfirm('{"action":"confirm"}')).toBeNull();
    expect(parseGithubIssueConfirm("not json")).toBeNull();
  });
});
