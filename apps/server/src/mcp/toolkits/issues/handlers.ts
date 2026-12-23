import {
  IssueOperationError,
  OrchestratorMcpFailure,
  threadIssueKeysEqual,
  type IssueDetail,
  type IssueRef,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ThreadId,
} from "@n9tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as IssueService from "../../../issue/IssueService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  checkRoomProjectAccess,
  checkRoomTargetThreadWrite,
  resolveLiveRoomPrincipal,
  tombstonedRoomMessage,
} from "../../roomAccessGate.ts";
import {
  IssueLinkFailedError,
  IssueProjectNotFoundError,
  IssueProjectRequiredError,
  IssuesToolkit,
  IssueTargetIncompleteError,
  type IssueTargetInput,
  IssueThreadNotFoundError,
  IssueThreadRequiredError,
  type ListThreadIssuesResult,
} from "./tools.ts";

/** A resolved reference, with the host the link stores and whether it may be written. */
interface ResolvedTarget extends IssueRef {
  readonly host: string;
  readonly url: string | null;
  readonly writable: boolean;
  /** Present when resolving the URL already read the issue. */
  readonly issue?: IssueDetail;
}

const PREFIX_KEYED_TRACKERS = new Set(["linear", "jira"]);

const isPrefixKeyedTracker = (tracker: string): boolean =>
  PREFIX_KEYED_TRACKERS.has(tracker.trim().toLowerCase());

const roomIssueScopeDenied = (): OrchestratorMcpFailure =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: "This room member is not authorized for that issue tracker scope.",
  });

/** What the tools report from a thread shell; exported so the shape is testable without a layer. */
function listThreadIssues(
  thread: Pick<OrchestrationV2ThreadShell, "issues">,
): ListThreadIssuesResult {
  return {
    issues: (thread.issues ?? []).map((link) => ({
      projectId: link.projectId,
      tracker: link.tracker,
      host: link.host,
      scope: link.scope,
      key: link.key,
      url: link.url,
      source: link.source,
      displayKey: link.displayKey,
      title: link.title,
    })),
  };
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const issues = yield* IssueService.IssueService;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;

  /** The caller's own thread, read when a tool defaults to it. */
  const callerThread = Effect.fn("IssuesToolkit.callerThread")(function* () {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    return scope.thread === undefined
      ? undefined
      : yield* engine.getThreadShell(scope.thread.threadId).pipe(
          Effect.orElseSucceed(() => null),
          Effect.map((shell) => shell ?? undefined),
        );
  });

  const requireThread = Effect.fn("IssuesToolkit.requireThread")(function* (
    requested: ThreadId | undefined,
  ) {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    const threadId = requested ?? scope.thread?.threadId;
    if (threadId === undefined) return yield* new IssueThreadRequiredError();
    const thread = yield* engine.getThreadShell(threadId).pipe(
      Effect.map(Option.fromNullishOr),
      Effect.mapError((cause) => new IssueLinkFailedError({ cause })),
    );
    if (Option.isNone(thread) || thread.value.deletedAt !== null) {
      return yield* new IssueThreadNotFoundError({ threadId });
    }
    return thread.value;
  });

  const requireRoomProject = Effect.fn("IssuesToolkit.requireRoomProject")(function* (
    projectId: ProjectId,
    options?: { readonly write?: boolean },
  ) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const principal = yield* resolveLiveRoomPrincipal(scope);
    const denial = yield* checkRoomProjectAccess(principal, projectId, options);
    if (denial !== undefined) return yield* denial;
  });

  const requireRoomThreadWrite = Effect.fn("IssuesToolkit.requireRoomThreadWrite")(function* (
    thread: Pick<OrchestrationV2ThreadShell, "id" | "projectId">,
  ) {
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const principal = yield* resolveLiveRoomPrincipal(scope);
    const denial = yield* checkRoomTargetThreadWrite(
      principal,
      { id: thread.id, projectId: thread.projectId },
      scope.thread?.threadId,
    );
    if (denial !== undefined) return yield* denial;
  });

  /** Where a key-only reference is read: the named project's tracker, or the caller's thread's. */
  const requireProjectScope = Effect.fn("IssuesToolkit.requireProjectScope")(function* (
    requested: ProjectId | undefined,
    select?: { readonly key?: string | undefined; readonly scope?: string | undefined },
    options?: { readonly write?: boolean },
  ) {
    // A named project skips the caller's thread, so the capability is checked here too.
    yield* McpInvocationContext.requireMcpCapability("issues");
    const projectId = requested ?? (yield* callerThread())?.projectId;
    if (projectId === undefined) return yield* new IssueProjectRequiredError();
    yield* requireRoomProject(projectId, options);
    return yield* issues.projectScope(projectId, select).pipe(
      Effect.catchTags({
        IssueUnavailableError: () => Effect.fail(new IssueProjectNotFoundError({ projectId })),
      }),
    );
  });

  /**
   * Turns whichever shape the agent passed into one reference. A URL resolves through whichever
   * project here is a checkout of its repository; a key is completed with the named project's
   * binding, or the caller's thread's project.
   */
  const resolveTarget = Effect.fn("IssuesToolkit.resolveTarget")(function* (
    input: IssueTargetInput,
    options?: { readonly write?: boolean },
  ) {
    yield* McpInvocationContext.requireMcpCapability("issues");
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const principal = yield* resolveLiveRoomPrincipal(scope);
    if (principal.kind === "tombstoned") {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: tombstonedRoomMessage(principal),
      });
    }
    const roomAccess = principal.kind === "active_room_member" ? principal.roomAccess : undefined;
    if (roomAccess !== undefined) {
      if (!roomAccess.allowMcp) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This room member is not allowed to use N9 MCP tools.",
        });
      }
      if (roomAccess.isScratchZeroFolder || roomAccess.allowedFolders.length === 0) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Zero-folder room members cannot access project-scoped resources.",
        });
      }
    }
    if (input.url !== undefined) {
      const preferred = input.projectId ?? (yield* callerThread())?.projectId;
      if (
        roomAccess !== undefined &&
        input.projectId !== undefined &&
        !roomAccess.allowedFolders.some((folder) => folder.projectId === input.projectId)
      ) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "This room member is not authorized for that project.",
        });
      }
      const resolved = yield* issues.resolveUrl(input.url, preferred, {
        requireBoundProject: roomAccess !== undefined,
        ...(roomAccess === undefined
          ? {}
          : { allowedProjectIds: roomAccess.allowedFolders.map((folder) => folder.projectId) }),
      });
      yield* requireRoomProject(resolved.projectId, options);
      if (roomAccess !== undefined) {
        if (!resolved.writable) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "This room member is not authorized for that issue's repository or tracker.",
          });
        }
        const bound =
          typeof issues.projectScope === "function"
            ? yield* issues.projectScope(resolved.projectId, { scope: resolved.scope }).pipe(
                Effect.asSome,
                Effect.catchCause(() => Effect.succeedNone),
              )
            : Option.none();
        if (
          Option.isNone(bound) ||
          bound.value.tracker !== resolved.tracker ||
          bound.value.host.toLowerCase() !== resolved.host.toLowerCase() ||
          bound.value.scope.toLowerCase() !== resolved.scope.toLowerCase()
        ) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "This room member is not authorized for that issue tracker.",
          });
        }
      }
      return { ...resolved, url: input.url } satisfies ResolvedTarget;
    }
    if (input.key === undefined) return yield* new IssueTargetIncompleteError();
    const scopeRef = yield* requireProjectScope(input.projectId, { key: input.key }, options);
    if (
      roomAccess !== undefined &&
      isPrefixKeyedTracker(scopeRef.tracker) &&
      !input.key.trim().toLowerCase().startsWith(`${scopeRef.scope.trim().toLowerCase()}-`)
    ) {
      return yield* roomIssueScopeDenied();
    }
    return {
      ...scopeRef,
      key: input.key,
      url: null,
      writable: true,
    } satisfies ResolvedTarget;
  });

  /** Re-proves a returned issue stays inside the caller's authorized scope. */
  const requireRoomIssueBelongs = Effect.fn("IssuesToolkit.requireRoomIssueBelongs")(function* (
    target: ResolvedTarget,
    returned: {
      readonly displayKey?: unknown;
      readonly scope?: unknown;
      readonly tracker?: unknown;
      readonly host?: unknown;
    },
  ) {
    const invocationScope = yield* McpInvocationContext.McpInvocationContext;
    const principal = yield* resolveLiveRoomPrincipal(invocationScope);
    if (principal.kind !== "active_room_member") return;
    if (
      returned.tracker !== undefined &&
      returned.tracker !== null &&
      (typeof returned.tracker !== "string" ||
        returned.tracker.trim().toLowerCase() !== target.tracker.trim().toLowerCase())
    ) {
      return yield* roomIssueScopeDenied();
    }
    if (
      returned.host !== undefined &&
      returned.host !== null &&
      (typeof returned.host !== "string" ||
        returned.host.trim().toLowerCase() !== target.host.trim().toLowerCase())
    ) {
      return yield* roomIssueScopeDenied();
    }
    if (
      returned.scope !== undefined &&
      returned.scope !== null &&
      (typeof returned.scope !== "string" ||
        returned.scope.trim().toLowerCase() !== target.scope.trim().toLowerCase())
    ) {
      return yield* roomIssueScopeDenied();
    }
    if (isPrefixKeyedTracker(target.tracker)) {
      const displayKey =
        typeof returned.displayKey === "string"
          ? returned.displayKey.trim().toLowerCase()
          : undefined;
      if (
        displayKey === undefined ||
        !displayKey.startsWith(`${target.scope.trim().toLowerCase()}-`)
      ) {
        return yield* roomIssueScopeDenied();
      }
    }
  });

  /** Without a URL when the issue was named by key and never read: an empty one is not reusable. */
  const identityOf = (target: ResolvedTarget) => ({
    projectId: target.projectId,
    tracker: target.tracker,
    host: target.host,
    scope: target.scope,
    key: target.key,
    ...(target.url === null ? {} : { url: target.url }),
  });

  const refOf = (target: ResolvedTarget): IssueRef & { readonly host: string } => ({
    projectId: target.projectId,
    tracker: target.tracker,
    host: target.host,
    scope: target.scope,
    key: target.key,
  });

  const readIssue = (target: ResolvedTarget) =>
    target.issue === undefined ? issues.detail(refOf(target)) : Effect.succeed(target.issue);

  /** A link needs the issue's URL, which a key-only reference does not carry; one read fills it. */
  const linkFailure = <E>(cause: Cause.Cause<E>) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.failCause(cause as Cause.Cause<never>)
      : Effect.fail(new IssueLinkFailedError({ cause }));

  /** A tool that changes `threadId`, or the caller's own thread when it is omitted. */
  const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
    handle: (params: P) => Effect.Effect<A, E, R>,
  ) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

  return {
    list_issues: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projectId } = yield* requireProjectScope(input.projectId);
        const result = yield* issues.list({
          projectId,
          state: input.state ?? "open",
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.cursors === undefined ? {} : { cursors: input.cursors }),
        });
        return {
          issues: result.entries.map((entry) => ({
            projectId: entry.projectId,
            tracker: entry.tracker,
            host: entry.host,
            scope: entry.scope,
            key: entry.key,
            url: entry.url,
            displayKey: entry.displayKey,
            title: entry.title,
            state: entry.state,
            author: entry.author?.login ?? null,
            assignees: entry.assignees.map((actor) => actor.login),
            labels: entry.labels.map((label) => label.name),
            updatedAt: entry.updatedAt,
            commentCount: entry.commentCount,
          })),
          nextCursors: result.nextCursors,
          errors: result.errors.map((error) => ({
            projectId: error.projectId,
            message: error.message,
          })),
        };
      }),
    ),
    read_issue: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input);
        const detail = yield* readIssue(target);
        yield* requireRoomIssueBelongs(target, {
          displayKey: detail.displayKey,
          scope: detail.scope,
          tracker: detail.tracker,
          host: detail.host,
        });
        return {
          ...identityOf(target),
          url: target.url ?? detail.url,
          displayKey: detail.displayKey,
          title: detail.title,
          state: detail.state,
          writable: detail.writable,
          capabilities: detail.capabilities,
          states: detail.states,
          author: detail.author?.login ?? null,
          assignees: detail.assignees.map((actor) => actor.login),
          labels: detail.labels.map((label) => label.name),
          createdAt: detail.createdAt,
          updatedAt: detail.updatedAt,
          closedAt: detail.closedAt,
          body: detail.body,
          comments: detail.comments.map((comment) => ({
            id: comment.id,
            author: comment.author?.login ?? null,
            body: comment.body,
            createdAt: comment.createdAt,
            ...(comment.internal === true ? { internal: true } : {}),
          })),
          commentsTruncated: detail.commentsCursor !== null || detail.commentsUnavailable === true,
          linkedPullRequests: detail.linkedPullRequests.map((pullRequest) => ({
            url: pullRequest.url,
            title: pullRequest.title,
            state: pullRequest.state,
            closesIssue: pullRequest.closesIssue,
          })),
        };
      }),
    ),
    create_issue: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const scope = yield* requireProjectScope(
          input.projectId,
          { scope: input.scope },
          { write: true },
        );
        const created = yield* issues.create({
          ...scope,
          title: input.title,
          body: input.body ?? "",
          labels: input.labels ?? [],
          assignees: input.assignees ?? [],
          ...(input.blockedBy === undefined ? {} : { blockedBy: input.blockedBy }),
        });
        return {
          ...scope,
          key: created.key,
          url: created.url,
          displayKey: created.displayKey,
        };
      }),
    ),
    comment_on_issue: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input, { write: true });
        yield* issues.comment({ ...refOf(target), body: input.body, audience: input.audience });
        return identityOf(target);
      }),
    ),
    set_issue_state: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input, { write: true });
        yield* issues.setState({
          ...refOf(target),
          state: input.state,
        });
        return identityOf(target);
      }),
    ),
    link_issue: writesThread((input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(input.threadId);
        yield* requireRoomThreadWrite(thread);
        const projectId = input.projectId ?? thread.projectId;
        const target: ResolvedTarget = yield* resolveTarget(
          { ...input, projectId },
          { write: true },
        );
        // A project that only lent its tracker to read the issue does not own the link: the
        // asked-for project's issues would never show it.
        if (!target.writable && target.projectId !== projectId) {
          return yield* new IssueOperationError({
            operation: "link",
            detail: `Project ${projectId} has no ${target.host} issue tracker for ${target.scope}.`,
          });
        }
        // Reading the issue proves it exists and names it for the thread's row.
        const issue = target.issue ?? (yield* issues.linkMetadata(refOf(target)));
        yield* requireRoomIssueBelongs(target, {
          displayKey: issue.displayKey,
          ...("scope" in issue && issue.scope !== undefined ? { scope: issue.scope } : {}),
          ...("tracker" in issue && issue.tracker !== undefined ? { tracker: issue.tracker } : {}),
          ...("host" in issue && issue.host !== undefined ? { host: issue.host } : {}),
        });
        const url = target.url ?? issue.url;
        const { alreadyLinked } = yield* threadIssues
          .link({
            threadId: thread.id,
            ref: refOf(target),
            url,
            displayKey: issue.displayKey,
            title: issue.title,
            source: "agent",
          })
          .pipe(Effect.catchCause(linkFailure));
        return { ...identityOf(target), url, alreadyLinked };
      }),
    ),
    unlink_issue: writesThread((input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(input.threadId);
        yield* requireRoomThreadWrite(thread);
        const target = yield* resolveTarget(
          {
            ...input,
            projectId: input.projectId ?? thread.projectId,
          },
          { write: true },
        );
        const existing = (thread.issues ?? []).find((link) => threadIssueKeysEqual(link, target));
        if (existing === undefined) return { ...identityOf(target), wasLinked: false };
        const { wasLinked } = yield* threadIssues
          .unlink({ threadId: thread.id, key: target })
          .pipe(Effect.catchCause(linkFailure));
        return { ...identityOf(target), url: existing.url, wasLinked };
      }),
    ),
    list_thread_issues: McpToolAccess.reads((input) =>
      requireThread(input.threadId).pipe(Effect.map(listThreadIssues)),
    ),
  } satisfies McpToolAccess.Handlers<typeof IssuesToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(IssuesToolkit, make);
