// oxlint-disable effecttsgo/node-builtin-import -- cross-process leases need atomic node:fs writes and PID liveness checks.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const DEFAULT_LEASE_TTL_MS = 30_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;
const LEASE_FILE_VERSION = 1;

// Lease files are shared across processes on wall-clock time; also record the
// Effect Clock value so tests using TestClock or hand-written leases agree.
// oxlint-disable-next-line effecttsgo/global-date -- cross-process lease expiry uses wall-clock timestamps.
const wallClockNow = (): number => Date.now();

class ManagedRuntimeLeaseError extends Schema.TaggedError<ManagedRuntimeLeaseError>()(
  "ManagedRuntimeLeaseError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

interface ManagedRuntimeLeaseRecord {
  readonly version: 1;
  readonly pid: number;
  readonly directory: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
  readonly effectExpiresAt: number;
}

interface ParsedLeaseRecord {
  readonly pid: number;
  readonly directory: string;
  readonly expiresAt: number;
  readonly effectExpiresAt: number | undefined;
}

export interface ManagedRuntimeLease {
  readonly filePath: string;
  readonly directory: string;
  readonly release: Effect.Effect<void>;
}

function isErrno(cause: unknown, code: string): boolean {
  return typeof cause === "object" && cause !== null && Reflect.get(cause, "code") === code;
}

function parseLeaseRecord(raw: string): ParsedLeaseRecord | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const pid = Reflect.get(parsed, "pid");
    const directory = Reflect.get(parsed, "directory");
    const expiresAt = Reflect.get(parsed, "expiresAt");
    const effectExpiresAt = Reflect.get(parsed, "effectExpiresAt");
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
    if (typeof directory !== "string" || directory.length === 0) return null;
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;
    if (typeof effectExpiresAt === "number" && !Number.isFinite(effectExpiresAt)) return null;
    return {
      pid,
      directory,
      expiresAt,
      effectExpiresAt: typeof effectExpiresAt === "number" ? effectExpiresAt : undefined,
    };
  } catch {
    return null;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return isErrno(cause, "EPERM");
  }
}

function isLeaseActive(record: ParsedLeaseRecord, wallNowMs: number, effectNowMs: number): boolean {
  if (!isProcessAlive(record.pid)) return false;
  if (record.effectExpiresAt !== undefined) {
    return record.expiresAt > wallNowMs && record.effectExpiresAt > effectNowMs;
  }
  // Hand-written lease files may use either wall time or the Effect/TestClock epoch.
  const referenceNowMs =
    Math.abs(record.expiresAt - effectNowMs) < Math.abs(record.expiresAt - wallNowMs)
      ? effectNowMs
      : wallNowMs;
  return record.expiresAt > referenceNowMs;
}

async function writeLeaseFile(filePath: string, record: ManagedRuntimeLeaseRecord): Promise<void> {
  const temporaryPath = `${filePath}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`;
  try {
    await NodeFSP.writeFile(temporaryPath, JSON.stringify(record), {
      mode: 0o600,
      flag: "wx",
    });
    await NodeFSP.rename(temporaryPath, filePath);
  } catch (cause) {
    await NodeFSP.unlink(temporaryPath).catch(() => undefined);
    throw cause;
  }
}

async function removeStaleLeaseFile(
  filePath: string,
  raw: string,
  wallNowMs: number,
  effectNowMs: number,
): Promise<void> {
  try {
    // A heartbeat replaces the file atomically; only unlink the exact stale content we observed.
    const current = await NodeFSP.readFile(filePath, "utf8");
    if (current !== raw) return;
    const parsed = parseLeaseRecord(current);
    if (parsed !== null && isLeaseActive(parsed, wallNowMs, effectNowMs)) return;
    await NodeFSP.unlink(filePath);
  } catch {
    // Another process may have released or refreshed it concurrently.
  }
}

async function scanLeaseDirectory(
  leasesDirectory: string,
  wallNowMs: number,
  effectNowMs: number,
): Promise<Set<string>> {
  let entries;
  try {
    entries = await NodeFSP.readdir(leasesDirectory, { withFileTypes: true });
  } catch (cause) {
    if (isErrno(cause, "ENOENT")) return new Set();
    throw cause;
  }
  const active = new Set<string>();
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.isFile() || entry.name.endsWith(".tmp")) return;
      const filePath = NodePath.join(leasesDirectory, entry.name);
      let raw: string;
      try {
        raw = await NodeFSP.readFile(filePath, "utf8");
      } catch (cause) {
        if (isErrno(cause, "ENOENT")) return;
        throw cause;
      }
      const record = parseLeaseRecord(raw);
      if (record === null || !isLeaseActive(record, wallNowMs, effectNowMs)) {
        await removeStaleLeaseFile(filePath, raw, wallNowMs, effectNowMs);
        return;
      }
      active.add(NodePath.resolve(record.directory));
    }),
  );
  return active;
}

export const acquireManagedRuntimeLease = Effect.fn("ManagedRuntimeLeases.acquire")(
  function* (input: {
    readonly leasesDirectory: string;
    readonly directory: string;
    readonly ttlMs?: number;
    readonly heartbeatIntervalMs?: number;
  }) {
    const ttlMs = input.ttlMs ?? DEFAULT_LEASE_TTL_MS;
    const heartbeatIntervalMs =
      input.heartbeatIntervalMs ??
      Math.min(DEFAULT_HEARTBEAT_INTERVAL_MS, Math.max(1, Math.floor(ttlMs / 3)));
    const leasesDirectory = NodePath.resolve(input.leasesDirectory);
    const directory = NodePath.resolve(input.directory);
    const wallCreatedAt = wallClockNow();
    const effectCreatedAt = yield* Clock.currentTimeMillis;
    const filePath = NodePath.join(
      leasesDirectory,
      `${NodeCrypto.createHash("sha256").update(directory).digest("hex").slice(0, 32)}-${process.pid}-${NodeCrypto.randomUUID()}.json`,
    );
    yield* Effect.tryPromise({
      try: async () => {
        await NodeFSP.mkdir(leasesDirectory, { recursive: true, mode: 0o700 });
        await writeLeaseFile(filePath, {
          version: LEASE_FILE_VERSION,
          pid: process.pid,
          directory,
          createdAt: wallCreatedAt,
          updatedAt: wallCreatedAt,
          expiresAt: wallCreatedAt + ttlMs,
          effectExpiresAt: effectCreatedAt + ttlMs,
        });
      },
      catch: (cause) =>
        new ManagedRuntimeLeaseError({
          operation: "acquire",
          detail: "Could not record the managed runtime lease.",
          cause,
        }),
    });
    const writeGate = yield* Semaphore.make(1);
    let released = false;
    const refreshLease = (updatedAt: number, effectUpdatedAt: number) =>
      writeGate.withPermit(
        Effect.gen(function* () {
          if (released) return;
          yield* Effect.tryPromise({
            try: () =>
              writeLeaseFile(filePath, {
                version: LEASE_FILE_VERSION,
                pid: process.pid,
                directory,
                createdAt: wallCreatedAt,
                updatedAt,
                expiresAt: updatedAt + ttlMs,
                effectExpiresAt: effectUpdatedAt + ttlMs,
              }),
            catch: (cause) =>
              new ManagedRuntimeLeaseError({
                operation: "refresh",
                detail: "Could not refresh the managed runtime lease.",
                cause,
              }),
          }).pipe(Effect.ignore);
        }),
      );
    const heartbeat = yield* Effect.forkDetach(
      Effect.gen(function* () {
        while (true) {
          yield* Effect.sleep(Duration.millis(heartbeatIntervalMs));
          const effectUpdatedAt = yield* Clock.currentTimeMillis;
          const updatedAt = wallClockNow();
          yield* refreshLease(updatedAt, effectUpdatedAt);
        }
      }),
    );
    const release = Effect.gen(function* () {
      released = true;
      yield* writeGate.withPermit(
        Effect.gen(function* () {
          yield* Fiber.interrupt(heartbeat);
          yield* Effect.promise(() => NodeFSP.unlink(filePath).catch(() => undefined));
        }),
      );
    }).pipe(Effect.uninterruptible);
    return { filePath, directory, release } satisfies ManagedRuntimeLease;
  },
);

export const readActiveManagedRuntimeLeases = Effect.fn("ManagedRuntimeLeases.readActive")(
  function* (input: { readonly leasesDirectory: string }) {
    const wallNowMs = wallClockNow();
    const effectNowMs = yield* Clock.currentTimeMillis;
    return yield* Effect.tryPromise({
      try: () =>
        scanLeaseDirectory(NodePath.resolve(input.leasesDirectory), wallNowMs, effectNowMs),
      catch: (cause) =>
        new ManagedRuntimeLeaseError({
          operation: "read",
          detail: "Could not read the managed runtime leases.",
          cause,
        }),
    });
  },
);

export function hasActiveManagedRuntimeLease(
  activeDirectories: ReadonlySet<string>,
  directory: string,
): boolean {
  return activeDirectories.has(NodePath.resolve(directory));
}

export function hasActiveManagedRuntimeLeaseWithin(
  activeDirectories: ReadonlySet<string>,
  rootDirectory: string,
): boolean {
  const root = NodePath.resolve(rootDirectory);
  return [...activeDirectories].some(
    (directory) => directory === root || directory.startsWith(`${root}${NodePath.sep}`),
  );
}
