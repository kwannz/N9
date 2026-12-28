// 职责：发消息前问一次“是否信任这个文件夹”，把待回答的问题交给对话框，把回答交给服务端。
// 边界：只负责问；没问到、读不到或答不信任都照常发送，由服务端决定加载什么。
// 不变量：只有该 Agent 会加载的配置存在且从未回答过才问；同一文件夹的回答记在服务端，换设备也不再问；
// 读取有时间上限，超时等同没读到，不记成已回答。
import { runAtomCommand, squashAtomCommandFailure } from "@n9tools/client-runtime/state/runtime";
import {
  AuthFilesystemReadScope,
  AuthTerminalOperateScope,
  type EnvironmentId,
  type FolderTrust,
} from "@n9tools/contracts";
import { msg } from "gt-react";

import { m } from "./i18n/messages";
import { appAtomRegistry } from "./rpc/atomRegistry";
import { filesystemEnvironment } from "./state/filesystem";
import { readEnvironmentScope } from "./state/session";

/** `dismissed` closes the question without an answer: nothing is sent and nothing is recorded. */
export type FolderTrustAnswer = "trust" | "decline" | "dismissed";

export interface FolderTrustRequest {
  /** Names this request, so an answer reaches only the request that was on screen. */
  readonly id: number;
  readonly folders: ReadonlyArray<FolderTrust>;
}

/** `open` goes false on an answer while `request` stays, so the closing dialog keeps its text. */
export interface FolderTrustState {
  readonly request: FolderTrustRequest | null;
  readonly open: boolean;
}

/** A server that does not reply must not hold a send; it withholds untrusted settings by itself. */
const READ_LIMIT_MS = 3_000;

let state: FolderTrustState = { request: null, open: false };
let resolvePending: ((answer: FolderTrustAnswer) => void) | null = null;
let lastRequestId = 0;
const listeners = new Set<() => void>();
/** Folders somebody answered for, so later sends in them do not wait on the server. */
const settled = new Set<string>();

function publish(next: FolderTrustState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function readFolderTrustState(): FolderTrustState {
  return state;
}

/** Only the dialog host subscribes; when it unmounts, an open question goes unanswered. */
export function subscribeFolderTrustHost(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;
    if (state.request !== null) respondToFolderTrust(state.request.id, "dismissed");
  };
}

/** Answers the request `requestId` names. An answer to one that was since replaced is dropped. */
export function respondToFolderTrust(requestId: number, answer: FolderTrustAnswer): void {
  if (state.request?.id !== requestId) return;
  const resolve = resolvePending;
  resolvePending = null;
  if (state.open) publish({ ...state, open: false });
  resolve?.(answer);
}

function requestFolderTrust(folders: ReadonlyArray<FolderTrust>): Promise<FolderTrustAnswer> {
  resolvePending?.("dismissed");
  const request = { id: ++lastRequestId, folders };
  return new Promise((resolve) => {
    resolvePending = resolve;
    publish({ request, open: true });
  });
}

export type FolderTrustOutcome =
  /** Nothing is left to ask here; the server decides what the agent loads. */
  | { readonly status: "proceed" }
  | { readonly status: "cancelled" }
  | { readonly status: "blocked"; readonly message: string };

/** The server as this module needs it, for one environment. */
export interface FolderTrustServer {
  readonly canAnswer: boolean;
  /** Undefined when the folder's trust could not be read. */
  readonly read: (cwd: string) => Promise<FolderTrust | undefined>;
  /** The reason the answer was not saved, or undefined when it was. */
  readonly save: (cwd: string, trusted: boolean) => Promise<string | undefined>;
}

const liveServer = (environmentId: EnvironmentId): FolderTrustServer => ({
  canAnswer:
    readEnvironmentScope(environmentId, AuthFilesystemReadScope) &&
    readEnvironmentScope(environmentId, AuthTerminalOperateScope),
  read: async (cwd) => {
    const read = await runAtomCommand(
      appAtomRegistry,
      filesystemEnvironment.readFolderTrust,
      { environmentId, input: { cwd } },
      { reportFailure: false, reportDefect: false },
    );
    return read._tag === "Success" ? read.value : undefined;
  },
  save: async (cwd, trusted) => {
    const saved = await runAtomCommand(
      appAtomRegistry,
      filesystemEnvironment.setFolderTrust,
      { environmentId, input: { cwd, trusted } },
      { reportFailure: false },
    );
    if (saved._tag === "Success") return undefined;
    const error = squashAtomCommandFailure(saved);
    return error instanceof Error
      ? error.message
      : m(msg("Could not save the answer for this folder."));
  },
});

function withinReadLimit<T>(read: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), READ_LIMIT_MS);
  });
  return Promise.race([read, limit]).finally(() => clearTimeout(timer));
}

/** Asks once whether agents may load what `cwds` bring, when `drivers` would load any of it. */
export async function ensureFolderTrustAnswered(
  input: {
    readonly environmentId: EnvironmentId;
    readonly cwds: ReadonlyArray<string>;
    readonly drivers: ReadonlyArray<string>;
  },
  server: FolderTrustServer = liveServer(input.environmentId),
): Promise<FolderTrustOutcome> {
  const { environmentId, drivers } = input;
  // Without a dialog, or the right to answer, the turn runs untrusted and says so in the thread.
  if (listeners.size === 0 || !server.canAnswer) return { status: "proceed" };
  const keyOf = (cwd: string) => [environmentId, cwd, ...drivers.toSorted()].join("\n");
  const cwds = [...new Set(input.cwds)].filter((cwd) => !settled.has(keyOf(cwd)));
  const reads = await Promise.all(
    cwds.map(async (cwd) => ({ cwd, trust: await withinReadLimit(server.read(cwd)) })),
  );
  const undecided = reads.flatMap(({ cwd, trust }) =>
    trust?.state === "undecided" &&
    trust.files.some((file) => file.drivers.some((driver) => drivers.includes(driver)))
      ? [{ cwd, trust }]
      : [],
  );
  if (undecided.length > 0) {
    const answer = await requestFolderTrust(undecided.map(({ trust }) => trust));
    if (answer === "dismissed") return { status: "cancelled" };
    for (const { cwd } of undecided) {
      const message = await server.save(cwd, answer === "trust");
      if (message !== undefined) return { status: "blocked", message };
    }
  }
  // Any other state changes with the folder's files, so the next send asks the server again.
  for (const { cwd, trust } of reads)
    if (
      trust?.state === "trusted" ||
      trust?.state === "declined" ||
      undecided.some((asked) => asked.cwd === cwd)
    )
      settled.add(keyOf(cwd));
  return { status: "proceed" };
}
