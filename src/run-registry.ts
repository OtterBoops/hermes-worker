import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** One definition of the on-disk run contract, shared by the dispatch path and the wait CLI. */
export const RUN_STATE_DIR = path.join(os.tmpdir(), "hermes-worker-runs");

export const RUN_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export type RunStatus = "running" | "completed";

export type RunStateClassification = "running" | "abandoned" | "completed" | "cancelled";

export interface ClassifiedRunState {
  state: RunState;
  status: RunStateClassification;
  abandoned: boolean;
}

export interface ListRunStatesOptions {
  /** Scope results to runs recorded for this repository root. */
  repoRoot?: string;
  /** Include completed and cancelled runs (default true). */
  includeCompleted?: boolean;
}

export interface RunState {
  status: RunStatus;
  runId: string;
  sessionName: string;
  startedAt: number;
  result?: unknown;
  /** The dispatcher's own pid: the only field that can tell a crashed run from a slow one. */
  workerPid?: number;
  /** The runner child's pid, for diagnostics only: the worker outlives it by design. */
  childPid?: number;
  sessionId?: string | null;
  /** The checkout the run executed in; every snapshot run has one and no worktree. */
  repoRoot?: string;
  /** The working tree the run started from, and the root of the conversation it belongs to. */
  baselineTreeSha?: string;
  initialTreeSha?: string;
  conversationId?: string;
  /** Blocked paths on disk before the run, fingerprinted so a cancel can tell created from caller-owned. */
  blockedBefore?: Record<string, string>;
}

export const runStatePath = (runId: string): string => path.join(RUN_STATE_DIR, `${runId}.json`);

/** The live tail the dispatch writes and the wait CLI streams to its own stdout. */
export const runLogPath = (runId: string): string => path.join(RUN_STATE_DIR, `${runId}.log`);

/**
 * Callers tail a background command's stdout, so a run that ends without one of these lines is
 * indistinguishable from a hang. The run id travels inside the sentinel so concurrent runs cannot
 * be mistaken for each other.
 */
export const HERMES_DISPATCH_SENTINEL_PREFIX = "<<<HERMES_DISPATCH_COMPLETE:";
export const HERMES_DISPATCH_FAILED_PREFIX = "<<<HERMES_DISPATCH_FAILED:";

export const formatDispatchSentinel = (runId: string): string =>
  `${HERMES_DISPATCH_SENTINEL_PREFIX}${runId}>>>`;

export const formatFailedSentinel = (runId: string): string =>
  `${HERMES_DISPATCH_FAILED_PREFIX}${runId}>>>`;

/** A crashed dispatch never reaches clearRunState, so its files would otherwise stay in tmpdir forever. */
const STALE_RUN_ENTRY = /\.(json|tmp|log|lock)$/;

/** The conversation map is a shared record, not a run: pruning it would forget every live thread. */
export const CONVERSATION_SESSIONS_FILE = "conversation-sessions.json";

/** The run id an entry belongs to: a record and its log share it, a per-write temp names none. */
const runEntryId = (entry: string): string | null => {
  if (entry.endsWith(".json")) return entry.slice(0, -".json".length);
  if (entry.endsWith(".log")) return entry.slice(0, -".log".length);
  if (entry.endsWith(".lock")) return entry.slice(0, -".lock".length);
  return null;
};

/** Age is not evidence of death: a record whose worker pid still answers must survive every prune. */
const holdsLiveWorker = (entry: string): boolean => {
  const runId = runEntryId(entry);
  if (runId === null) return false;
  const state = readRunState(runId);
  return state !== null && state.status === "running" && isPidAlive(state.workerPid);
};

export const pruneStaleRuns = async (maxAgeMs: number = 24 * 60 * 60 * 1000): Promise<number> => {
  let entries: string[];
  try {
    entries = await fsp.readdir(RUN_STATE_DIR);
  } catch {
    return 0;
  }

  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  for (const entry of entries) {
    if (entry.startsWith(REPO_RESERVATION_PREFIX) && entry.endsWith(REPO_RESERVATION_SUFFIX)) {
      const target = path.join(RUN_STATE_DIR, entry);
      try {
        const stat = await fsp.stat(target);
        if (!stat.isFile() || stat.mtimeMs > cutoff) continue;
        const raw = await fsp.readFile(target, "utf8");
        const holder = parseRepoReservation(raw);
        if (holder && isPidAlive(holder.workerPid)) continue;
        await fsp.unlink(target);
        removed += 1;
      } catch {
        // A vanished or already-reclaimed reservation is the desired end state.
      }
      continue;
    }
    if (!STALE_RUN_ENTRY.test(entry)) continue;
    // The conversation map and its lock outlive every run they describe: state, not litter.
    if (entry === CONVERSATION_SESSIONS_FILE || entry === CONVERSATION_LOCK_FILE) continue;
    const target = path.join(RUN_STATE_DIR, entry);
    try {
      const stat = await fsp.stat(target);
      if (!stat.isFile() || stat.mtimeMs > cutoff) continue;
      if (holdsLiveWorker(entry)) continue;
      await fsp.unlink(target);
      removed += 1;
    } catch {
      // A vanished or already-reclaimed entry is the desired end state, not an error.
    }
  }
  return removed;
};

/** A Windows replace can be refused while another writer holds the target: retry, never lose the record. */
const renameIntoPlace = async (temp: string, target: string): Promise<void> => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.rename(temp, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 5 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5 * (attempt + 1)));
    }
  }
};

/** A rename is atomic on NTFS and POSIX alike, so a poller never reads a half-written record. */
export const writeRunState = async (state: RunState): Promise<void> => {
  if (!RUN_ID_PATTERN.test(state.runId)) {
    throw new Error(`Invalid runId: ${state.runId}`);
  }
  await fsp.mkdir(RUN_STATE_DIR, { recursive: true });
  const target = runStatePath(state.runId);
  // A shared temp name lets two writers interleave their bytes into one unparseable record.
  const temp = `${target}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  await fsp.writeFile(temp, JSON.stringify(state), "utf8");
  try {
    await renameIntoPlace(temp, target);
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
};

const runStateLockPath = (runId: string): string => path.join(RUN_STATE_DIR, `${runId}.lock`);

/**
 * Serializes read-modify-write transitions on a single run state file across processes so a
 * concurrent `publishChildPid` or `running` update can never clobber a terminal `cancelled` or
 * `completed` record written by `cancel`.
 */
export const updateRunState = async (
  runId: string,
  mutator: (current: RunState | null) => RunState | null,
): Promise<RunState | null> => {
  if (!RUN_ID_PATTERN.test(runId)) return null;
  await fsp.mkdir(RUN_STATE_DIR, { recursive: true });
  const lockPath = runStateLockPath(runId);
  const token = `${process.pid}:${Math.random().toString(36).slice(2, 10)}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let owned = false;

  for (;;) {
    try {
      const handle = await fsp.open(lockPath, "wx");
      try {
        await handle.writeFile(token, "utf8");
      } catch (writeErr) {
        await handle.close().catch(() => undefined);
        await fsp.rm(lockPath, { force: true }).catch(() => undefined);
        throw writeErr;
      }
      await handle.close();
      owned = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const snapshot = await readLockFileSnapshot(lockPath);
      if (snapshot === null) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for run state lock for ${runId} after ${LOCK_WAIT_MS}ms`);
        }
        await sleep(LOCK_POLL_MS);
        continue;
      }
      const holderPid = Number.parseInt(snapshot.raw.split(":")[0]?.trim() ?? "", 10);
      const abandoned =
        (Number.isFinite(holderPid) && holderPid > 0 && !isPidAlive(holderPid)) ||
        Date.now() - snapshot.mtimeMs > LOCK_STALE_MS;
      if (abandoned && (await releaseLockFileIfMatches(lockPath, snapshot.raw))) continue;
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for run state lock for ${runId} after ${LOCK_WAIT_MS}ms`);
      }
      await sleep(LOCK_POLL_MS);
    }
  }

  try {
    const current = readRunState(runId);
    const next = mutator(current);
    if (next === null) return null;
    await writeRunState(next);
    return next;
  } finally {
    if (owned) await releaseLockFileIfMatches(lockPath, token);
  }
};

export const readRunState = (runId: string): RunState | null => {
  if (!RUN_ID_PATTERN.test(runId)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(runStatePath(runId), "utf8")) as Partial<RunState> | null;
    if (!parsed || typeof parsed !== "object") return null;
    // Only the shape this module writes is a record: anything else crashes or misleads its readers.
    if (parsed.status !== "running" && parsed.status !== "completed") return null;
    if (parsed.runId !== runId) return null;
    for (const field of [
      "sessionName",
      "repoRoot",
      "baselineTreeSha",
      "initialTreeSha",
      "conversationId",
    ] as const) {
      if (parsed[field] !== undefined && typeof parsed[field] !== "string") return null;
    }
    if (parsed.blockedBefore !== undefined) {
      const map = parsed.blockedBefore;
      if (!map || typeof map !== "object" || Array.isArray(map)) return null;
      if (Object.values(map).some((value) => typeof value !== "string")) return null;
    }
    return parsed as RunState;
  } catch {
    return null;
  }
};

/**
 * A pid is the only evidence a run is still being driven: signalling 0 probes for existence without
 * touching the process. EPERM means it exists but belongs to another user, so treating that as dead
 * would abandon a perfectly live run that merely runs under a different account.
 */
export const isPidAlive = (pid: number | null | undefined): boolean => {
  if (typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
};

/**
 * A record written before liveness existed carries no pid, so an absent pid must mean live: reading
 * a missing pid as dead would drop every in-flight run out of the status listing and reap its state record.
 */
export const isRunAbandoned = (state: RunState): boolean =>
  state.status === "running" && typeof state.workerPid === "number" && !isPidAlive(state.workerPid);

export const isRunCancelledState = (state: RunState): boolean => {
  const result = state.result;
  return Boolean(result && typeof result === "object" && (result as { cancelled?: unknown }).cancelled === true);
};

export const classifyRunState = (state: RunState): RunStateClassification => {
  if (isRunCancelledState(state)) return "cancelled";
  if (state.status === "completed") return "completed";
  return isRunAbandoned(state) ? "abandoned" : "running";
};

const runStartedAt = (state: RunState): number =>
  typeof state.startedAt === "number" && Number.isFinite(state.startedAt) ? state.startedAt : 0;

/** Case- and separator-insensitive, so one repository is one record on every platform. */
const windowsPaths = process.platform === "win32";

const repoPathKey = (value: string): string => {
  const resolved = path.resolve(value);
  const normal = (windowsPaths ? resolved.replace(/\//g, "\\").toLowerCase() : resolved).replace(/[\\/]+$/, "");
  return normal || resolved;
};

const readAllRunStates = (): RunState[] => {
  let entries: string[];
  try {
    entries = fs.readdirSync(RUN_STATE_DIR);
  } catch {
    // No record has ever been written, or tmpdir was reclaimed: no runs, not an error.
    return [];
  }

  const states: RunState[] = [];
  for (const entry of entries) {
    if (!entry.endsWith(".json")) continue;
    // The conversation map is not a run record: readRunState would reject it anyway, but naming it
    // here keeps a map of every thread out of the per-run loop.
    if (entry === CONVERSATION_SESSIONS_FILE) continue;
    const state = readRunState(entry.slice(0, -".json".length));
    if (state) states.push(state);
  }

  // Newest first, so a status listing is stable regardless of readdir order. startedAt is coerced
  // because readRunState only guarantees `status`, and a NaN comparator leaves the order arbitrary.
  return states.sort((a, b) => runStartedAt(b) - runStartedAt(a) || a.runId.localeCompare(b.runId));
};

/**
 * Synchronous because the caller is a status render, and an await between the listing and the
 * records would let a run finish midway and report itself as still active.
 */
export const listActiveRuns = (): RunState[] =>
  readAllRunStates().filter((state) => state.status === "running" && !isRunAbandoned(state));

/**
 * Lists every recorded run in `RUN_STATE_DIR`, classified as running, abandoned, completed, or
 * cancelled. Scoped to one repository when `repoRoot` is supplied.
 */
export const listRunStates = (options: ListRunStatesOptions = {}): ClassifiedRunState[] => {
  const repoKey = options.repoRoot ? repoPathKey(options.repoRoot) : null;
  const includeCompleted = options.includeCompleted ?? true;

  const listed: ClassifiedRunState[] = [];
  for (const state of readAllRunStates()) {
    if (repoKey !== null && (!state.repoRoot || repoPathKey(state.repoRoot) !== repoKey)) continue;
    const status = classifyRunState(state);
    if (!includeCompleted && (status === "completed" || status === "cancelled")) continue;
    listed.push({
      state,
      status,
      abandoned: status === "abandoned",
    });
  }
  return listed;
};

/** The log is part of the run's state: leaving it behind leaks a full transcript into tmpdir. */
export const clearRunState = async (runId: string): Promise<void> => {
  // Unvalidated, the id would resolve outside the state dir and delete a file this module never wrote.
  if (!RUN_ID_PATTERN.test(runId)) return;
  const statePath = runStatePath(runId);
  await fsp.rm(statePath, { force: true });
  await fsp.rm(`${statePath}.tmp`, { force: true });
  await fsp.rm(runLogPath(runId), { force: true });
  await fsp.rm(runStateLockPath(runId), { force: true });
  // Each write leaves its own temp name behind if its rename lost the race against this removal.
  const prefix = `${runId}.json.`;
  try {
    for (const entry of await fsp.readdir(RUN_STATE_DIR)) {
      if (entry.startsWith(prefix) && entry.endsWith(".tmp")) {
        await fsp.rm(path.join(RUN_STATE_DIR, entry), { force: true });
      }
    }
  } catch {
    // No state directory left to sweep.
  }
};

/**
 * The thread <-> repository <-> session binding a second dispatch on the same conversation
 * resumes from. It is a cache of what the last turn left behind, so losing it costs context and
 * never correctness: every field is re-derived from the checkout when it is missing.
 */
export interface ConversationSessionRecord {
  conversationId: string;
  repoRoot: string;
  sessionId: string;
  /** The tree the conversation started from: the origin for its cumulative file list. */
  initialTreeSha: string;
  /** The tree the last turn ended on: the baseline for the next turn's delta. */
  lastAfterTreeSha: string;
  updatedAt: number;
}

const conversationPathKey = (value: string): string => {
  const normal = (windowsPaths ? value.replace(/\//g, "\\").toLowerCase() : value).replace(/[\\/]+$/, "");
  return normal || value;
};

const conversationSessionsPath = (): string => path.join(RUN_STATE_DIR, CONVERSATION_SESSIONS_FILE);

const isConversationRecord = (value: unknown): value is ConversationSessionRecord => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  for (const field of ["conversationId", "repoRoot", "sessionId", "initialTreeSha", "lastAfterTreeSha"] as const) {
    if (typeof record[field] !== "string" || !record[field]) return false;
  }
  return true;
};

/** An unreadable map is an empty one: a corrupted cache must not fail the dispatch that reads it. */
const readConversationRecords = async (): Promise<ConversationSessionRecord[]> => {
  let raw: string;
  try {
    raw = await fsp.readFile(conversationSessionsPath(), "utf8");
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    const records = Array.isArray(parsed)
      ? parsed
      : (parsed as { records?: unknown } | null)?.records;
    return Array.isArray(records) ? records.filter(isConversationRecord) : [];
  } catch {
    return [];
  }
};

const writeConversationRecords = async (records: ConversationSessionRecord[]): Promise<void> => {
  await fsp.mkdir(RUN_STATE_DIR, { recursive: true });
  const target = conversationSessionsPath();
  // A shared temp name lets two dispatches interleave their bytes into one unparseable map.
  const temp = `${target}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  await fsp.writeFile(temp, JSON.stringify({ version: 1, records }, null, 2), "utf8");
  try {
    await renameIntoPlace(temp, target);
  } catch (error) {
    await fsp.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
};

/** Without a repoRoot the lookup is conversation-wide: callers that know the checkout pass it. */
export const readConversationSession = async (
  conversationId: string,
  repoRoot?: string,
): Promise<ConversationSessionRecord | null> => {
  if (!conversationId) return null;
  const key = repoRoot ? conversationPathKey(repoRoot) : null;
  const records = await readConversationRecords();
  const matches = records.filter((record) => record.conversationId === conversationId);
  if (key === null) return matches[0] ?? null;
  return matches.find((record) => conversationPathKey(record.repoRoot) === key) ?? null;
};

/** A lock left behind by a holder that died must not stop every later write. */
export const CONVERSATION_LOCK_FILE = "conversation-sessions.lock";
const LOCK_POLL_MS = 10;
const LOCK_WAIT_MS = 2_000;
/** A pid is the proof of a live holder; age only decides it when the file names none. */
const LOCK_STALE_MS = 30_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const conversationLockPath = (): string => path.join(RUN_STATE_DIR, CONVERSATION_LOCK_FILE);

interface LockSnapshot {
  raw: string;
  mtimeMs: number;
}

/** Releasing is compare-and-remove: delete only when the bytes still name the owner that judged them. */
export const releaseConversationLock = async (expectedOwner: string): Promise<boolean> => {
  let current: string;
  try {
    current = await fsp.readFile(conversationLockPath(), "utf8");
  } catch {
    // Gone already: nothing this owner owns is left to remove.
    return false;
  }
  if (current !== expectedOwner) return false;
  await fsp.rm(conversationLockPath(), { force: true }).catch(() => undefined);
  return true;
};

/** One read of the lock's bytes and mtime, so abandonment is judged from a single snapshot. */
const readLockSnapshot = async (): Promise<LockSnapshot | null> => {
  try {
    const raw = await fsp.readFile(conversationLockPath(), "utf8");
    const mtimeMs = (await fsp.stat(conversationLockPath())).mtimeMs;
    return { raw, mtimeMs };
  } catch {
    return null;
  }
};

/**
 * A holder that crashed leaves its lock behind. The pid it wrote is the proof: an id that no longer
 * answers means the section it was protecting died with it, and waiting would stall every write.
 */
const snapshotIsAbandoned = (snapshot: LockSnapshot): boolean => {
  const pid = Number.parseInt(snapshot.raw.trim(), 10);
  if (Number.isFinite(pid) && pid > 0 && !isPidAlive(pid)) return true;
  // A recycled pid answers for a holder that is long gone, and the protected section is a read plus
  // one rename, so age decides the rest: a lock this old is abandoned whichever process it names.
  return Date.now() - snapshot.mtimeMs > LOCK_STALE_MS;
};

/**
 * The map is one shared file, so two writers that read the same base each write back a file without
 * the other's record: the last rename wins and the peer record is silently gone. `wx` is an atomic
 * create on NTFS and POSIX alike, which is what makes a bare lock file safe without a lock daemon.
 */
const withConversationLock = async <T>(work: () => Promise<T>): Promise<T> => {
  await fsp.mkdir(RUN_STATE_DIR, { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let owned = false;

  for (;;) {
    try {
      const handle = await fsp.open(conversationLockPath(), "wx");
      try {
        await handle.writeFile(String(process.pid), "utf8");
      } catch (writeErr) {
        await handle.close().catch(() => undefined);
        await fsp.rm(conversationLockPath(), { force: true }).catch(() => undefined);
        throw writeErr;
      }
      await handle.close();
      owned = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const snapshot = await readLockSnapshot();
      // Gone between the failed create and this read, or unreadable: bound retries by the deadline.
      if (snapshot === null) {
        if (Date.now() > deadline) break;
        await sleep(LOCK_POLL_MS);
        continue;
      }
      if (snapshotIsAbandoned(snapshot) && (await releaseConversationLock(snapshot.raw))) continue;
      if (Date.now() > deadline) {
        // Refusing the write would lose the caller's binding outright, and the section being waited
        // on is a read plus one rename: a holder still inside it this long is stuck, not busy.
        break;
      }
      await sleep(LOCK_POLL_MS);
    }
  }

  try {
    return await work();
  } finally {
    // Only the process that took the lock releases it: a timed-out waiter owns nothing here.
    if (owned) await releaseConversationLock(String(process.pid));
  }
};

/**
 * Every mutation is a read-modify-write of that one file, so they queue here as well as on disk: the
 * two dispatches of a multi-turn conversation run in this process, and a queued write cannot read a
 * base its predecessor is about to replace.
 */
let conversationQueue: Promise<unknown> = Promise.resolve();

const mutateConversationMap = <T>(work: () => Promise<T>): Promise<T> => {
  const next = conversationQueue.then(() => withConversationLock(work));
  // A mutation that threw must not poison every write behind it.
  conversationQueue = next.catch(() => undefined);
  return next;
};

export const writeConversationSession = async (record: ConversationSessionRecord): Promise<void> => {
  const key = conversationPathKey(record.repoRoot);
  await mutateConversationMap(async () => {
    const records = await readConversationRecords();
    const kept = records.filter(
      (candidate) =>
        candidate.conversationId !== record.conversationId || conversationPathKey(candidate.repoRoot) !== key,
    );
    await writeConversationRecords([...kept, record]);
  });
};

/** A discarded or cancelled run leaves the checkout at its start tree: the binding no longer holds. */
export const clearConversationSession = async (conversationId: string, repoRoot?: string): Promise<void> => {
  if (!conversationId) return;
  const key = repoRoot ? conversationPathKey(repoRoot) : null;
  await mutateConversationMap(async () => {
    const records = await readConversationRecords();
    const kept = records.filter(
      (candidate) =>
        candidate.conversationId !== conversationId ||
        (key !== null && conversationPathKey(candidate.repoRoot) !== key),
    );
    // Nothing to drop is a no-op: a write here would rewrite a map that already says what it must.
    if (kept.length === records.length) return;
    await writeConversationRecords(kept).catch(() => undefined);
  });
};

/** Prefix for per-checkout reservation locks held while a dispatch prepares its initial running state. */
export const REPO_RESERVATION_PREFIX = "repo-";
const REPO_RESERVATION_SUFFIX = ".lock";
const REPO_RESERVATION_STALE_MS = 60_000;
const REPO_RESERVATION_READ_WAIT_MS = 500;

interface RepoReservationRecord {
  runId: string;
  repoRoot: string;
  workerPid: number;
  startedAt: number;
}

export type RepoReservationResult =
  | { acquired: true; release: () => Promise<void> }
  | { acquired: false; conflict: RunState };

export const repoReservationPath = (repoRoot: string): string => {
  const digest = createHash("sha256").update(repoPathKey(repoRoot)).digest("hex").slice(0, 16);
  return path.join(RUN_STATE_DIR, `${REPO_RESERVATION_PREFIX}${digest}${REPO_RESERVATION_SUFFIX}`);
};

const parseRepoReservation = (raw: string): RepoReservationRecord | null => {
  try {
    const parsed = JSON.parse(raw) as Partial<RepoReservationRecord> | null;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.runId !== "string" || !parsed.runId) return null;
    if (typeof parsed.repoRoot !== "string" || !parsed.repoRoot) return null;
    if (typeof parsed.workerPid !== "number" || !Number.isFinite(parsed.workerPid) || parsed.workerPid <= 0) {
      return null;
    }
    const startedAt =
      typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt) ? parsed.startedAt : 0;
    return { runId: parsed.runId, repoRoot: parsed.repoRoot, workerPid: parsed.workerPid, startedAt };
  } catch {
    return null;
  }
};

const releaseLockFileIfMatches = async (lockPath: string, expectedRaw: string): Promise<boolean> => {
  let current: string;
  try {
    current = await fsp.readFile(lockPath, "utf8");
  } catch {
    return false;
  }
  if (current !== expectedRaw) return false;
  await fsp.rm(lockPath, { force: true }).catch(() => undefined);
  return true;
};

const readLockFileSnapshot = async (lockPath: string): Promise<LockSnapshot | null> => {
  try {
    const raw = await fsp.readFile(lockPath, "utf8");
    const mtimeMs = (await fsp.stat(lockPath)).mtimeMs;
    return { raw, mtimeMs };
  } catch {
    return null;
  }
};

/**
 * Reserves a checkout across simultaneous dispatches until the caller publishes its initial
 * `running` state file. Uses `wx` atomic creation so two concurrent calls cannot both pass the
 * active-run check before either writes its run record.
 */
export const acquireRepoReservation = async (
  repoRoot: string,
  runId: string,
): Promise<RepoReservationResult> => {
  await fsp.mkdir(RUN_STATE_DIR, { recursive: true });
  const key = repoPathKey(repoRoot);
  const lockPath = repoReservationPath(repoRoot);
  const payload = JSON.stringify({
    runId,
    repoRoot,
    workerPid: process.pid,
    startedAt: Date.now(),
  } satisfies RepoReservationRecord);

  const findActiveConflict = (): RunState | undefined =>
    listActiveRuns().find(
      (state) => state.runId !== runId && typeof state.repoRoot === "string" && repoPathKey(state.repoRoot) === key,
    );

  const deadline = Date.now() + REPO_RESERVATION_READ_WAIT_MS;
  let owned = false;
  for (;;) {
    try {
      const handle = await fsp.open(lockPath, "wx");
      try {
        await handle.writeFile(payload, "utf8");
      } catch (writeErr) {
        await handle.close().catch(() => undefined);
        await fsp.rm(lockPath, { force: true }).catch(() => undefined);
        throw writeErr;
      }
      await handle.close();
      owned = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const snapshot = await readLockFileSnapshot(lockPath);
      if (snapshot === null) {
        if (Date.now() > deadline) {
          const active = findActiveConflict();
          if (active) return { acquired: false, conflict: active };
          throw new Error(
            `Timed out waiting for repository reservation lock for ${repoRoot} after ${REPO_RESERVATION_READ_WAIT_MS}ms`,
          );
        }
        await sleep(LOCK_POLL_MS);
        continue;
      }
      const holder = parseRepoReservation(snapshot.raw);
      if (holder) {
        const abandoned = !isPidAlive(holder.workerPid);
        if (abandoned) {
          await releaseLockFileIfMatches(lockPath, snapshot.raw);
          continue;
        }
        const published = readRunState(holder.runId);
        if (published?.status === "running" && !isRunAbandoned(published)) {
          return { acquired: false, conflict: published };
        }
        return {
          acquired: false,
          conflict: {
            status: "running",
            runId: holder.runId,
            sessionName: "",
            repoRoot: holder.repoRoot,
            startedAt: holder.startedAt,
            workerPid: holder.workerPid,
            sessionId: null,
          },
        };
      }
      if (Date.now() - snapshot.mtimeMs > REPO_RESERVATION_STALE_MS) {
        await releaseLockFileIfMatches(lockPath, snapshot.raw);
        continue;
      }
      if (Date.now() > deadline) {
        const active = findActiveConflict();
        if (active) return { acquired: false, conflict: active };
        await releaseLockFileIfMatches(lockPath, snapshot.raw);
        continue;
      }
      await sleep(LOCK_POLL_MS);
    }
  }

  if (!owned) {
    throw new Error(
      `Timed out waiting for repository reservation lock for ${repoRoot} after ${REPO_RESERVATION_READ_WAIT_MS}ms`,
    );
  }

  // Re-check active runs after taking the lock: a predecessor may have published its running
  // record and released its reservation right before our `wx` succeeded.
  const conflict = findActiveConflict();
  if (conflict) {
    await releaseLockFileIfMatches(lockPath, payload);
    return { acquired: false, conflict };
  }

  let released = false;
  return {
    acquired: true,
    release: async (): Promise<void> => {
      if (released) return;
      released = true;
      await releaseLockFileIfMatches(lockPath, payload);
    },
  };
};
