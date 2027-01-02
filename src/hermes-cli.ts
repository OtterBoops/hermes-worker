import crossSpawn from "cross-spawn";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT_GRACE_MS, KILL_FALLBACK_MS, isWindows, killProcessTree, run, runGit } from "./exec.js";
import {
  hasAlternateDataStream,
  injectWorkerBoundary,
  isBlockedRelativePath,
  normalizeGuardrailPath,
  scanPromptForSecrets,
  validateAllowedPathPatterns,
  validateAllowedPaths,
  validateModifiedFiles,
} from "./guardrails.js";
import { hermesCommand, hermesExe, readHermesConfigProvider, stateDbPath } from "./hermes-paths.js";
import {
  collectNewPendingWrites,
  snapshotPendingIds,
  type PendingRecord,
} from "./memory-manager.js";
import {
  normalizeForCompare,
  resolveAntigravityProject,
  type ResolvedProject,
} from "./project-binding.js";
import { interruptHermesSession, runBridge, type SubagentActivity, type InterruptSessionResult } from "./python-bridge.js";
import { getQuotaProvider, type QuotaGateContext } from "./quota-probe.js";
import { createStreamFormatter, createSubagentFormatter, openRunLog, type RunLog } from "./run-log.js";
import {
  RUN_ID_PATTERN,
  acquireRepoReservation,
  clearConversationSession,
  clearRunState,
  isPidAlive,
  isRunAbandoned,
  listActiveRuns,
  listRunStates,
  pruneStaleRuns,
  readConversationSession,
  readRunState,
  runLogPath,
  updateRunState,
  writeConversationSession,
  writeRunState,
  type ConversationSessionRecord,
  type RunState,
  type RunStateClassification,
} from "./run-registry.js";

export interface DispatchOptions {
  prompt: string;
  cwd?: string;
  conversationId?: string;
  project?: string;
  sessionName?: string;
  /** Provider override for a new session; defaults to Hermes' config.yaml `model.provider` or opencode-go. */
  provider?: string;
  model?: string;
  reasoning?: string;
  skills?: string[];
  timeoutSeconds?: number;
  /** How long the tool call may block before it answers with a running descriptor. */
  fastWaitSeconds?: number;
  /** Return the diff body; a caller that only wants the file list turns it off. */
  includeDiff?: boolean;
  runId?: string;
  /** Continue this Hermes session instead of resolving or creating one. */
  resumeSessionId?: string;
  /** Ignore the session remembered for this conversation and start a fresh one. */
  newSession?: boolean;
  /** Compactions a session may accumulate before the dispatch rotates to a fresh one. */
  maxCompacts?: number;
  /** Shell command run in the checkout after every turn; a non-zero exit feeds the next turn. */
  verifyCommand?: string;
  /** Turn budget for the verify loop, clamped to 1..10. Ignored without verifyCommand. */
  maxTurns?: number;
  /** Opt in to running the active provider's pre-flight quota gate (default false; or HERMES_QUOTA_GATE=1). */
  enforceQuotaGate?: boolean;
  /** Bypass the active provider's pre-flight quota gate even when HERMES_QUOTA_GATE is enabled. */
  ignoreQuotaPace?: boolean;
  /** Forbid any working-tree modification; out-of-scope edits are reverted after the run. */
  readOnly?: boolean;
  /** Repo-relative path prefixes or globs the run is allowed to modify; other edits are reverted. */
  allowedPaths?: string[];
  /** Compaction probe, replaced in tests so rotation is driven without a live session store. */
  sessionProbe?: (sessionId: string, repoRoot: string) => Promise<SessionAfterRun>;
  /** Provider quota probe, replaced in tests so gating runs without hitting the network. */
  quotaProbe?: (options?: QuotaGateContext) => Promise<unknown>;
}

/** Pinned so a dispatch is reproducible when Hermes' config.yaml does not set model.provider. */
export const DEFAULT_PROVIDER = "opencode-go";
export const DEFAULT_MODEL = "deepseek-v4.1-flash";
export const DEFAULT_REASONING = "high";
export const DEFAULT_TIMEOUT_SECONDS = 900;
export const DEFAULT_FAST_WAIT_SECONDS = 1;

/**
 * The wait CLI sits beside this module: `wait.js` in a build, `wait.ts` under `pnpm run dev`. The
 * tsx loader URL is resolved from here, so the command works from the caller's cwd rather than
 * needing the worker's dependencies on their path.
 */
const waitCommandFor = (runId: string): string => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const built = path.join(dir, "wait.js");
  if (fs.existsSync(built)) return `node "${built}" "${runId}"`;
  const source = path.join(dir, "wait.ts");
  return `node --import "${import.meta.resolve("tsx")}" "${source}" "${runId}"`;
};

export interface ToolEvent {
  type: string;
  name?: string;
  detail?: string;
}

export interface FileDiffStat {
  path: string;
  status: string;
  added: number;
  removed: number;
  binary?: boolean;
}

export interface DiffStats {
  files: FileDiffStat[];
  totals: {
    files: number;
    added: number;
    removed: number;
  };
}

export interface VerificationReceipt {
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  passed: boolean;
  turns: number;
  summary?: string;
}

export interface DispatchResult {
  /** Present on every answer: `running` means the run outlived the fast-wait window. */
  status?: "completed" | "running";
  runId: string;
  success: boolean;
  sessionId: string | null;
  sessionName: string;
  project: ResolvedProject | null;
  /** The checkout the run executed in: there is no worktree, Hermes edits the real tree. */
  repoRoot: string;
  /** The run handle hermes_worktree_action takes: `agy-<runId>`. */
  runHandle: string;
  /** The tree the run started from and the tree it left behind: the review boundary. */
  baselineTreeSha: string;
  afterTreeSha: string | null;
  modifiedFiles: string[];
  diffStats?: DiffStats;
  diff: string;
  diffTruncated: boolean;
  /** True when the diff body was withheld on request. */
  diffOmitted?: boolean;
  summary: string;
  reasoning: string | null;
  /** What actually answered, which is not always what was requested: Hermes falls back on 429. */
  model: string | null;
  provider: string | null;
  /** True when the requested model was refused by its provider and a different model answered. Treated as a hard failure:
   * the dispatch never silently lands on a fallback model. */
  modelFallback: boolean;
  warning: string | null;
  toolEvents: ToolEvent[];
  tokens: Record<string, unknown> | null;
  /** Billed cost from the native ledger; null when the run reported none, never 0 for an unknown. */
  costUsd?: number | null;
  durationMs: number | null;
  exitCode: number | null;
  error: string | null;
  timedOut: boolean;
  securityViolation: boolean;
  violations: string[];
  pendingWrites: PendingRecord[];
  /** True when the run's changes are still in the checkout for review or for the next turn. */
  changesKept: boolean;
  /** Turns this dispatch ran: more than one only when a verifyCommand drove another turn. */
  turns: number;
  /** Exit status of the last verifyCommand run; null when no command was configured or it exited without a status. */
  verifyExitCode: number | null;
  /** True when the last verifyCommand was killed at its timeout instead of finishing. */
  verifyTimedOut: boolean;
  /** Structured receipt for the last verifyCommand run; null when none ran. */
  verification?: VerificationReceipt | null;
  /** True when the session hit maxCompacts and the dispatch continued in a fresh one. */
  sessionRotated: boolean;
  /** True when the fallback model answered turn 1 and the child was killed before it could finish. */
  abortedFallback: boolean;
  /** True when the CLI client exited without a final stream result while the gateway/subagents may still be running. */
  detached?: boolean;
  /** Count of child subagents still running (or unresolved delegate_task calls) when the CLI detached. */
  activeSubagents?: number;
  /** True when hermes_worktree_action cancelled the run while it was executing. */
  cancelled: boolean;
  message: string;
}

/** The answer to a call whose run is still going: nothing was killed and nothing was cleaned up. */
export interface RunningDispatchResult {
  status: "running";
  success: true;
  runId: string;
  sessionId: string | null;
  sessionName: string;
  project: ResolvedProject | null;
  repoRoot: string;
  runHandle: string;
  baselineTreeSha: string;
  waitCommand: string;
  message: string;
}

export type DispatchOutcome = DispatchResult | RunningDispatchResult;

const MAX_DIFF_CHARS = 400_000;

const truncateTitle = (prompt: string, limit: number): string => {
  const flat = prompt.replace(/\s+/g, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`;
};

/** Hermes rejects a session title longer than this (`sanitize_title`'s MAX_TITLE_LENGTH). */
const MAX_SESSION_TITLE_LENGTH = 100;

/**
 * `-c <title> --create-if-missing` resolves an existing session with that title before creating a
 * new one, so a fresh run must use a title no earlier run used. The runId suffix makes it unique,
 * which keeps `newSession` and two runs with the same name from attaching to (or hijacking) each
 * other's session.
 */
export const uniqueSessionTitle = (base: string, runId: string): string => {
  const flat = base.replace(/\s+/g, " ").trim();
  const suffix = flat ? ` #${runId}` : `#${runId}`;
  if (!flat) return suffix.slice(0, MAX_SESSION_TITLE_LENGTH);
  const room = MAX_SESSION_TITLE_LENGTH - suffix.length;
  if (room < 1) return suffix.trimStart().slice(0, MAX_SESSION_TITLE_LENGTH);
  return `${flat.slice(0, room).trimEnd()}${suffix}`;
};

const makeRunId = (): string => {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const suffix = Math.random().toString(36).slice(2, 6);
  return `${stamp}-${suffix}`;
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const tokenNumber = (record: Record<string, unknown>, keys: string[]): number => {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  }
  return 0;
};

/**
 * Total across the bare (Hermes stream-json), Anthropic- and OpenAI-shaped usage records the
 * stream can carry.
 */
const totalTokens = (tokens: Record<string, unknown> | null): number | null => {
  if (!tokens) return null;
  const reported = tokenNumber(tokens, ["total", "total_tokens"]);
  if (reported > 0) return reported;
  // reasoning is a subset of output and cache_write is billed input: summing either double-counts.
  const sum =
    tokenNumber(tokens, ["input", "input_tokens", "prompt_tokens"]) +
    tokenNumber(tokens, ["output", "output_tokens", "completion_tokens"]) +
    tokenNumber(tokens, [
      "cache_read",
      "cache_read_input_tokens",
      "cache_read_tokens",
      "cached_tokens",
      "prompt_cache_hit_tokens",
    ]);
  return sum > 0 ? sum : null;
};

/** Runtime metadata for a finished run; each segment is omitted rather than left empty. */
export const runMetadata = (
  result: Pick<DispatchResult, "durationMs" | "sessionId" | "tokens">,
): { duration: string; brackets: string } => {
  const duration =
    typeof result.durationMs === "number" && Number.isFinite(result.durationMs)
      ? ` in ${(result.durationMs / 1000).toFixed(1)}s`
      : "";
  const brackets = [
    result.sessionId ? `[session: ${result.sessionId}]` : "",
    totalTokens(result.tokens) !== null ? `[tokens: ${totalTokens(result.tokens)}]` : "",
  ]
    .filter((part) => part.length > 0)
    .join(" ");
  return { duration, brackets: brackets ? ` ${brackets}` : "" };
};

/**
 * Verdict of a fast-wait race: `done: false` means the run is still going and the caller gets a
 * running descriptor instead of a result. The timer is always cleared so no handle is left behind.
 */
export const raceFastWait = async <T>(
  completion: Promise<T>,
  fastWaitSeconds: number,
): Promise<{ done: true; value: T } | { done: false }> => {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race<{ done: true; value: T } | { done: false }>([
      completion.then((value) => ({ done: true as const, value })),
      new Promise<{ done: false }>((resolve) => {
        timer = setTimeout(() => resolve({ done: false }), Math.max(0, fastWaitSeconds) * 1000);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
};

const normalisePath = (value: string): string => {
  const resolved = path.resolve(value).replace(/[\\/]+$/, "");
  return isWindows ? resolved.toLowerCase() : resolved;
};

const samePath = (left: string, right: string): boolean =>
  normalisePath(left) === normalisePath(right);

const isInsidePath = (root: string, target: string): boolean => {
  const normalRoot = normalisePath(root);
  const normalTarget = normalisePath(target);
  return normalTarget === normalRoot || normalTarget.startsWith(normalRoot + path.sep);
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A cancellation is a terminal record written by another process, so it is read, not remembered. */
const isRunCancelled = (runId: string): boolean => {
  const state = readRunState(runId);
  const result = state?.result;
  return Boolean(result && typeof result === "object" && (result as { cancelled?: unknown }).cancelled === true);
};

const CHILD_EXIT_WAIT_ATTEMPTS = 20;
const CHILD_EXIT_WAIT_MS = 100;

/**
 * Killing is not enough on its own: a child can still hold the checkout or publish another pid for
 * a moment after the signal, so the caller waits for it to actually exit.
 */
const stopChildProcess = async (pid: number | null | undefined): Promise<boolean> => {
  if (typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0 || pid === process.pid) return false;
  if (!isPidAlive(pid)) return false;
  killProcessTree(pid);
  for (let attempt = 0; attempt < CHILD_EXIT_WAIT_ATTEMPTS && isPidAlive(pid); attempt += 1) await sleep(CHILD_EXIT_WAIT_MS);
  return !isPidAlive(pid);
};

const CANCEL_QUIESCE_MS = 5_000;
const CANCEL_POLL_MS = 50;

/**
 * Kills every child the run names until the record names none. A cancel can land between a turn's
 * exit and the verification spawn, so one kill is not proof the loop has stopped: a revert that
 * starts while the next process is still coming deletes a checkout that process then writes into.
 * Bounded, because a process that will not die has to be reported rather than waited on forever.
 */
const quiesceRunChildren = async (runId: string): Promise<{ quiet: boolean; killed: number }> => {
  const deadline = Date.now() + CANCEL_QUIESCE_MS;
  let quietReads = 0;
  let killed = 0;

  while (Date.now() < deadline) {
    const pid = readRunState(runId)?.childPid;
    if (typeof pid === "number" && Number.isFinite(pid) && pid > 0 && pid !== process.pid && isPidAlive(pid)) {
      quietReads = 0;
      killed += 1;
      await stopChildProcess(pid);
      // Re-read at once: the loop may already have published the next child's pid.
      continue;
    }
    quietReads += 1;
    // Two quiet reads one poll apart: nothing is about to name a process the revert would race.
    if (quietReads >= 2) return { quiet: true, killed };
    await sleep(CANCEL_POLL_MS);
  }

  return { quiet: false, killed };
};

const splitNul = (value: string): string[] => value.split("\0").filter((entry) => entry.length > 0);

interface StreamState {
  sessionId: string | null;
  text: string;
  toolEvents: ToolEvent[];
  tokens: Record<string, unknown> | null;
  exitCode: number | null;
  durationMs: number | null;
  isError: boolean;
  error: string | null;
  /** True once a terminal `result` stream frame arrived from the CLI. */
  resultSeen: boolean;
  /** `delegate_task` calls with no result yet: subagents can only be live inside that window. */
  delegations: Set<string>;
}

/**
 * Calls only, never results: a result's payload is the run log's job, and copying 200 characters of
 * every read into the returned result bills the caller for output nothing reads.
 */
const DELEGATE_TOOL = "delegate_task";

const collectToolEvents = (node: unknown, sink: ToolEvent[], delegations: Set<string>, depth = 0): void => {
  if (!node || typeof node !== "object" || depth > 6) return;
  if (Array.isArray(node)) {
    for (const item of node) collectToolEvents(item, sink, delegations, depth + 1);
    return;
  }
  const record = node as Record<string, unknown>;
  if (record.type === "tool_use") {
    const name = String(record.name ?? "tool");
    const toolId = record.tool_call_id ?? record.id;
    const idText = toolId !== undefined && toolId !== null ? String(toolId) : "";
    sink.push({ type: "tool_use", name, detail: idText });
    if (name === DELEGATE_TOOL) delegations.add(idText || "delegate");
  } else if (record.type === "tool_result") {
    const id = record.tool_use_id ?? record.tool_call_id;
    if (id !== undefined && id !== null) delegations.delete(String(id));
  }
  for (const value of Object.values(record)) {
    if (value && typeof value === "object") collectToolEvents(value, sink, delegations, depth + 1);
  }
};

const ingestStreamLine = (line: string, state: StreamState): void => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return;
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }
  const type = String(event.type ?? "");
  const sessionId = event.session_id ?? event.sessionId;
  if (typeof sessionId === "string" && sessionId) state.sessionId = sessionId;

  if (type === "result") {
    state.resultSeen = true;
    const text = event.result ?? event.text ?? event.response;
    if (typeof text === "string" && text) state.text = text;
    const usage = event.usage ?? event.tokens;
    if (usage && typeof usage === "object") state.tokens = usage as Record<string, unknown>;
    if (typeof event.exit_code === "number") state.exitCode = event.exit_code;
    if (typeof event.duration_ms === "number") state.durationMs = event.duration_ms;
    if (event.is_error === true) state.isError = true;
    if (typeof event.error === "string" && event.error) state.error = event.error;
  }
  collectToolEvents(event, state.toolEvents, state.delegations);
};

interface HermesRun {
  state: StreamState;
  timedOut: boolean;
  spawnError: string | null;
  stderr: string;
  code: number | null;
  childPid: number | null;
  /** Turn 1 was already answered by the fallback model, so the child was killed before it wrote more. */
  abortedFallback: boolean;
}

export interface ChatArgsOptions {
  promptFile: string;
  /** The checkout Hermes works in: `--in` places the session, so it only travels on create. */
  repoRoot: string;
  sessionName: string;
  provider?: string;
  model?: string;
  reasoning?: string;
  skills?: string[];
  /** The per-run usage ledger. A top-level flag, so it cannot travel with the chat arguments. */
  usageFile?: string;
  /** Resume this session instead of creating one. */
  resumeSessionId?: string;
}

export const buildChatArgs = (options: ChatArgsOptions): string[] => {
  // Before `chat`: argparse rejects --usage-file as an unknown chat argument after the subcommand.
  const usage = options.usageFile ? ["--usage-file", options.usageFile] : [];
  const stream = ["--query-file", options.promptFile, "--format", "stream-json"];
  // The gateway only admits its own SURFACES labels (cli, tui, gui, acp, tool, oneshot): an invented
  // label is refused. `oneshot` would hide the session from Desktop pickers; `gui` maps to the
  // `desktop` platform so dispatches sit under the same Web UI / Desktop umbrella.
  const surface = ["--yolo", "--source", "gui"];

  if (options.resumeSessionId) {
    // A resumed session already owns its model, provider, skills and cwd. Repeating them asks the
    // gateway to re-pin a session whose model it cannot change, and `--in` would re-anchor its cwd.
    return [
      ...usage,
      "chat",
      ...stream,
      "--resume",
      options.resumeSessionId,
      ...surface,
    ];
  }

  const args = [
    ...usage,
    "chat",
    ...stream,
    "--in",
    options.repoRoot,
    "-c",
    options.sessionName,
    "--create-if-missing",
    ...surface,
    "--provider",
    options.provider?.trim() || readHermesConfigProvider() || DEFAULT_PROVIDER,
    "--model",
    options.model?.trim() || DEFAULT_MODEL,
    "--reasoning",
    options.reasoning?.trim() || DEFAULT_REASONING,
  ];
  // No --run-budget: the gateway CLI refuses it outright (exit 2, "Unsupported gateway CLI
  // options") and points at agent.run_budget_seconds. The process timeout in execHermes
  // is the only budget a dispatch actually gets.
  if (options.skills?.length) args.push("--skills", options.skills.join(","));
  return args;
};

/**
 * GIT_CONFIG_* is the documented way to set git config for one process tree: the value applies to
 * every git the child spawns and dies with it. `git config core.hooksPath` instead mutates the
 * caller's repository, so a crash leaves their hooks silently disabled, and two concurrent
 * dispatches fight over the single setting.
 */
export const sandboxedGitEnv = (
  base: NodeJS.ProcessEnv,
  emptyHooksDir: string,
  repoRoot: string,
): NodeJS.ProcessEnv => {
  const pathKey = Object.keys(base).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  const binDir = path.join(repoRoot, "node_modules", ".bin");
  const currentPath = base[pathKey] ?? "";
  return {
    ...base,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: emptyHooksDir,
    // A repo-local binary (tsc, tsx) is only on PATH through here: a bare `pnpm run build` inside
    // the checkout would otherwise resolve nothing and report a spurious command-not-found.
    [pathKey]: currentPath ? `${binDir}${path.delimiter}${currentPath}` : binDir,
  };
};

const DEFAULT_SUBAGENT_POLL_MS = 3000;
const SUBAGENT_POLL_TIMEOUT_MS = 15_000;
/** A bridge that cannot answer three times running will not start answering on the fourth. */
const SUBAGENT_MAX_FAILURES = 3;

export type SubagentActivityReader = (
  parentSessionId: string,
  sinceMessageId: number | null,
  sinceStartedAt: number | null,
) => Promise<SubagentActivity>;

const readSubagentActivity: SubagentActivityReader = (parentSessionId, sinceMessageId, sinceStartedAt) =>
  runBridge<SubagentActivity>(
    {
      op: "subagent_activity",
      parentSessionId,
      sinceMessageId: sinceMessageId ?? undefined,
      sinceStartedAt: sinceStartedAt ?? undefined,
    },
    { timeoutMs: SUBAGENT_POLL_TIMEOUT_MS },
  );

export interface SubagentPollerOptions {
  /** The run's current session: null until the child has printed one. */
  parentSessionId: () => string | null;
  /** Formatted lines plus whether they carried news, which is what keeps a run's timer alive. */
  onActivity: (lines: string[], active: boolean) => void;
  pollMs?: number;
  /** Injected by tests; production reads the session store through the bridge. */
  read?: SubagentActivityReader;
}

export interface SubagentPoller {
  /** Arm or pause: paused is not ended, so re-arming later continues the same cursor. */
  setActive: (active: boolean) => void;
  stop: () => void;
  poll: () => Promise<void>;
}

/**
 * Polls the session store for the children of one parent while a `delegate_task` call is open.
 *
 * The store is only ever read through the Python bridge: workers hold no `node:sqlite` reader, so
 * there is one place where the schema is known. A poll in flight is never overlapped, and a poller
 * left armed after its run settles would leak both a timer and a Python process per tick.
 */
export const createSubagentPoller = (options: SubagentPollerOptions): SubagentPoller => {
  const pollMs = options.pollMs ?? DEFAULT_SUBAGENT_POLL_MS;
  const read = options.read ?? readSubagentActivity;
  const format = createSubagentFormatter();
  // The run began here, before its child exists: any earlier subagent belongs to an earlier turn.
  const beganAt = Date.now() / 1000;
  let cursor: number | null = null;
  let timer: NodeJS.Timeout | null = null;
  let active = false;
  let inFlight = false;
  let flushPending = false;
  let stopped = false;
  let failures = 0;

  const schedule = (): void => {
    if (stopped || timer !== null || !active || pollMs <= 0) return;
    if (failures >= SUBAGENT_MAX_FAILURES || !options.parentSessionId()) return;
    timer = setTimeout(() => {
      timer = null;
      void poll().finally(schedule);
    }, pollMs);
    // The poller must never be the reason the process outlives its run.
    if (typeof timer.unref === "function") timer.unref();
  };

  const poll = async (): Promise<void> => {
    if (stopped || inFlight) return;
    const parentSessionId = options.parentSessionId();
    if (!parentSessionId) return;
    inFlight = true;
    try {
      const activity = await read(parentSessionId, cursor, beganAt);
      // A settle raced this poll: its lines belong to a run that has already been reported.
      if (stopped) return;
      if (typeof activity?.cursor === "number" && Number.isFinite(activity.cursor)) cursor = activity.cursor;
      failures = 0;
      const batch = format(activity);
      if (batch.lines.length > 0 || batch.active) options.onActivity(batch.lines, batch.active);
    } catch {
      // A tail is a convenience: a bridge that cannot answer must never fail the dispatch.
      failures += 1;
    } finally {
      inFlight = false;
      // The flush a deactivation asked for while this poll held the lock.
      if (flushPending && !stopped) {
        flushPending = false;
        void poll();
      }
    }
  };

  return {
    setActive: (next: boolean): void => {
      if (stopped) return;
      const wasActive = active;
      active = next;
      if (next) {
        schedule();
        return;
      }
      if (timer !== null) clearTimeout(timer);
      timer = null;
      // One last read on the way out: the children finish as their parent's call returns.
      if (wasActive) {
        if (inFlight) flushPending = true;
        else void poll();
      }
    },
    stop: (): void => {
      stopped = true;
      active = false;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
    poll,
  };
};

interface ExecHermesOptions {
  args: string[];
  cwd: string;
  timeoutSeconds: number;
  /** The checkout's repository root, needed to read the session row for the turn-1 fallback check. */
  repoRoot: string;
  /** Layered child environment: hook sandboxing and the repo-local bin directory ride here. */
  env: NodeJS.ProcessEnv;
  onSessionId?: (sessionId: string) => void;
  onChildPid?: (pid: number) => void;
  /** `log` receives every formatted line as the child emits it, which is what makes the run tailable. */
  log?: RunLog;
  /** Subagent poll interval; the default only matters where a `delegate_task` call is open. */
  subagentPollMs?: number;
  /** Injected by tests; production reads the session store through the bridge. */
  subagentReadActivity?: SubagentActivityReader;
}

export const execHermes = (options: ExecHermesOptions): Promise<HermesRun> =>
  new Promise((resolve) => {
    const { args, cwd, timeoutSeconds, repoRoot, env, onSessionId, onChildPid, log } = options;
    // One formatter per run: correlating a result to its tool needs the ids this run has seen.
    const format = createStreamFormatter();
    const state: StreamState = {
      sessionId: null,
      text: "",
      toolEvents: [],
      tokens: null,
      exitCode: null,
      durationMs: null,
      isError: false,
      error: null,
      resultSeen: false,
      delegations: new Set<string>(),
    };

    const command = hermesCommand();
    const child = crossSpawn(command.file, [...command.prefixArgs, ...args], {
      cwd,
      windowsHide: true,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (child.pid) onChildPid?.(child.pid);

    let buffer = "";
    let stderr = "";
    let stderrBuffer = "";
    let timedOut = false;
    let spawnError: string | null = null;
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let graceTimer: NodeJS.Timeout | null = null;
    let graceImmediate: NodeJS.Immediate | null = null;
    // The gateway writes gateway_runtime as turn 1 gets under way, so a single probe can land
    // before the row exists. A few bounded probes cover that window without polling forever.
    let fallbackProbes = 0;
    let probeInFlight = false;
    let turnOneSeen = false;
    let abortedFallback = false;

    const clearGrace = (): void => {
      if (graceTimer !== null) clearTimeout(graceTimer);
      if (graceImmediate !== null) clearImmediate(graceImmediate);
      graceTimer = graceImmediate = null;
    };

    const armExitGrace = (): void => {
      if (settled || !exited) return;
      clearGrace();
      graceTimer = setTimeout(() => {
        graceTimer = null;
        // Defer settling past the I/O poll phase so buffered final result frames are read first.
        graceImmediate = setImmediate(() => {
          graceImmediate = null;
          settle(exitCode);
        });
      }, EXIT_GRACE_MS);
    };

    // Inactivity timer rather than a hard wall-clock cap: reset on every stdout/stderr chunk so
    // long active runs never get killed mid-flight, while silent subagent waits still get the full
    // timeoutSeconds window before a genuinely wedged process is reaped.
    let timer: NodeJS.Timeout | null = null;
    let killFallback: NodeJS.Timeout | null = null;
    const resetTimer = (): void => {
      if (settled) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        killProcessTree(child.pid);
        // A kill that cannot reach the child leaves both 'exit' and 'close' pending forever: the
        // timeout verdict is this run's answer, so it cannot wait on a process it has given up on.
        killFallback = setTimeout(() => settle(null), KILL_FALLBACK_MS);
      }, timeoutSeconds * 1000);
    };
    resetTimer();

    // Subagents are silent on this run's own stream, so a `delegate_task` window would otherwise
    // look like a wedged process and be killed mid-flight.
    const subagents = createSubagentPoller({
      parentSessionId: () => state.sessionId,
      onActivity: (lines, active) => {
        if (lines.length > 0) log?.write(lines);
        if (active) resetTimer();
      },
      pollMs: options.subagentPollMs,
      read: options.subagentReadActivity,
    });

    /**
     * The pinned model is a contract, not a preference: a turn already answered by the fallback
     * means the diff cannot be reviewed, so continuing spends quota on output that will be thrown
     * away. Probed only until turn 1 produces something, then never again.
     *
     * The probe reads the session store through the bridge, so it is asynchronous: the authoritative
     * check is the post-run attribution, and this only ever ends a run early when it wins the race.
     */
    const abortOnFallback = (): void => {
      if (abortedFallback || turnOneSeen || probeInFlight || settled || !state.sessionId || fallbackProbes >= 3) return;
      fallbackProbes += 1;
      probeInFlight = true;
      const sessionId = state.sessionId;
      void readSessionAfterRun(sessionId, repoRoot)
        .then((session) => {
          // A probe that resolves after the run settled has nothing left to abort: the pid it holds
          // may already belong to another process.
          if (settled || abortedFallback || !session.fallbackActive) return;
          abortedFallback = true;
          killProcessTree(child.pid);
        })
        .catch(() => undefined)
        .finally(() => {
          probeInFlight = false;
        });
    };

    const readSessionLine = (line: string): void => {
      const sessionId = parseSessionIdLine(line);
      if (!sessionId) return;
      // The stream's own id wins: a compaction can advance the row past the one printed at start.
      if (!state.sessionId) state.sessionId = sessionId;
      onSessionId?.(state.sessionId);
      // A delegation frame can arrive before the id on stderr, which left the poller unarmed: arm it
      // now that the parent is known, or a silent delegate window is killed as a wedged process.
      subagents.setActive(state.delegations.size > 0);
      abortOnFallback();
    };

    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      resetTimer();
      armExitGrace();
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const previous = state.sessionId;
        ingestStreamLine(line, state);
        log?.write(format(line));
        if (state.sessionId && state.sessionId !== previous) onSessionId?.(state.sessionId);
        abortOnFallback();
        // The turn has produced its first step: any fallback it was going to report is on disk.
        if (state.toolEvents.length > 0 || state.text) turnOneSeen = true;
        subagents.setActive(state.delegations.size > 0);
      }
    });
    // stderr carries session ids, retries and provider errors: the log gets the lines that are not
    // framing, clipped and deduplicated so a repeated retry does not flood the tail.
    let lastStderrLine: string | null = null;
    const forwardStderrLine = (line: string): void => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (parseSessionIdLine(trimmed)) return;
      if (/^session_id:\s*/i.test(trimmed)) return;
      const flat = trimmed.replace(/\s+/g, " ");
      if (flat === lastStderrLine) return;
      lastStderrLine = flat;
      log?.write([`[Hermes:Stderr] ${flat.length > 200 ? `${flat.slice(0, 199)}…` : flat}`]);
    };
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      resetTimer();
      armExitGrace();
      stderr += chunk;
      if (stderr.length > 40_000) stderr = stderr.slice(-40_000);
      stderrBuffer += chunk;
      const lines = stderrBuffer.split(/\r?\n/);
      stderrBuffer = lines.pop() ?? "";
      for (const line of lines) {
        readSessionLine(line);
        forwardStderrLine(line);
      }
    });

    child.on("error", (error: Error) => {
      spawnError = error.message;
      settle(null);
    });

    const settle = (code: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (killFallback !== null) clearTimeout(killFallback);
      killFallback = null;
      subagents.stop();
      clearGrace();
      // Same as run(): a grandchild holding the inherited pipes must not keep this process alive.
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (buffer.trim()) {
        const previous = state.sessionId;
        ingestStreamLine(buffer, state);
        log?.write(format(buffer));
        if (state.sessionId && state.sessionId !== previous) onSessionId?.(state.sessionId);
      }
      if (stderrBuffer.trim()) {
        readSessionLine(stderrBuffer);
        forwardStderrLine(stderrBuffer);
      }
      resolve({ state, timedOut, spawnError, stderr, code, childPid: child.pid ?? null, abortedFallback });
    };

    // A detached grandchild that inherited the pipes keeps 'close' from ever firing, so the run
    // would outlive its own timeout: exit is the proof the child itself is done, with a grace
    // window reset on incoming pipe data so buffered final frames drain before pipes are destroyed.
    child.on("exit", (code: number | null) => {
      exitCode = code;
      exited = true;
      armExitGrace();
    });

    child.on("close", (code: number | null) => settle(code ?? exitCode));
  });

export interface GatewayRuntime {
  provider: string | null;
  fallbackActive: boolean;
}

interface GatewayRuntimeDetail extends GatewayRuntime {
  /** True only when model_config is JSON carrying a gateway_runtime object. */
  parsed: boolean;
}

const parseGatewayRuntimeDetail = (modelConfig: string | null | undefined): GatewayRuntimeDetail => {
  try {
    const parsed = JSON.parse(modelConfig ?? "") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { provider: null, fallbackActive: false, parsed: false };
    }
    const runtime = (parsed as { gateway_runtime?: unknown }).gateway_runtime;
    if (!runtime || typeof runtime !== "object" || Array.isArray(runtime)) {
      return { provider: null, fallbackActive: false, parsed: false };
    }
    const record = runtime as Record<string, unknown>;
    return {
      provider: typeof record.provider === "string" ? record.provider : null,
      fallbackActive: record.fallback_active === true,
      parsed: true,
    };
  } catch {
    return { provider: null, fallbackActive: false, parsed: false };
  }
};

export const parseGatewayRuntime = (modelConfig: string | null | undefined): GatewayRuntime => {
  const detail = parseGatewayRuntimeDetail(modelConfig);
  return { provider: detail.provider, fallbackActive: detail.fallbackActive };
};

interface SessionAfterRun {
  reasoning: string | null;
  model: string | null;
  provider: string | null;
  fallbackActive: boolean;
  /** False when the row is missing or model_config carries no gateway_runtime record. */
  known: boolean;
  /** The session a reader must continue from: a compaction advances it past the requested id. */
  tipSessionId: string;
  /** How many times the session has been compacted; the rollover budget counts these. */
  compactionCount: number;
  /** The summary the last compaction wrote, which is the only memory of the pre-compaction turns. */
  compactionSummary: string | null;
  /** The last assistant message, used as the handoff when no compaction summary exists. */
  lastAssistantSummary: string | null;
  /** Count of child subagents still running (ended_at IS NULL) under this session. */
  activeSubagents?: number;
  /** The level the session was asked for, as the Gateway reports it. */
  reasoningEffort?: string | null;
  /** The level the route actually sends: differs from the request when the provider clamps it. */
  reasoningEffortWire?: string | null;
}

const sessionText = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

const normaliseSessionInfo = (sessionId: string, info: unknown): SessionAfterRun => {
  const record = (info && typeof info === "object" ? info : {}) as Record<string, unknown>;
  const compactions = record.compactionCount;
  const activeSubagents = record.activeSubagents;
  return {
    reasoning: sessionText(record.reasoning),
    model: sessionText(record.model),
    provider: sessionText(record.provider),
    fallbackActive: record.fallbackActive === true,
    known: record.known === true,
    tipSessionId: sessionText(record.tipSessionId) ?? sessionId,
    compactionCount:
      typeof compactions === "number" && Number.isFinite(compactions) && compactions > 0
        ? Math.floor(compactions)
        : 0,
    compactionSummary: sessionText(record.compactionSummary),
    lastAssistantSummary: sessionText(record.lastAssistantSummary),
    activeSubagents:
      typeof activeSubagents === "number" && Number.isFinite(activeSubagents) && activeSubagents > 0
        ? Math.floor(activeSubagents)
        : 0,
    reasoningEffort: sessionText(record.reasoningEffort),
    reasoningEffortWire: sessionText(record.reasoningEffortWire),
  };
};

/**
 * The session row, read through Hermes' own Python: `state.db` belongs to the gateway and a second
 * sqlite reader in this process is a schema coupling that breaks on every migration. An absent or
 * unreadable store degrades to an unknown attribution rather than failing the run.
 */
export const readSessionAfterRun = async (sessionId: string, repoRoot: string): Promise<SessionAfterRun> => {
  const unknown: SessionAfterRun = {
    reasoning: null,
    model: null,
    provider: null,
    fallbackActive: false,
    known: false,
    tipSessionId: sessionId,
    compactionCount: 0,
    compactionSummary: null,
    lastAssistantSummary: null,
    activeSubagents: 0,
  };
  // Never ask the bridge for a store that does not exist: its own fallback would open the gateway,
  // and a read-write sqlite handle would leave an empty `state.db` behind that every reader after
  // it has to treat as present.
  if (!sessionId || !fs.existsSync(stateDbPath())) return unknown;
  try {
    const info = await runBridge<unknown>({ op: "session_info", sessionId, repoRoot }, { timeoutMs: 30_000 });
    return normaliseSessionInfo(sessionId, info);
  } catch {
    return unknown;
  }
};

/**
 * The native usage ledger `hermes --usage-file` writes, which is the only source that names the
 * model actually billed for the turn: `state.db` is written by the gateway and can be missing or
 * stale for a run that is still settling. Every field is optional because a failed run writes a
 * partial report (costs null, tokens zero) rather than no file at all.
 */
export interface UsageReport {
  model: string | null;
  provider: string | null;
  sessionId: string | null;
  tokens: Record<string, number> | null;
  /** Null when the ledger named no cost: a coerced 0 would claim the run was free. */
  costUsd: number | null;
  /** How the ledger derived the cost (estimated/reported/unknown), null when it said nothing. */
  costSource: string | null;
  failed: boolean;
  failure: string | null;
}

const usageText = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
};

const usageNumber = (record: Record<string, unknown>, key: string): number => {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
};

/** Kept separate from usageNumber: a missing cost has to stay null, not become a free run. */
const usageCost = (record: Record<string, unknown>, key: string): number | null => {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
};

/**
 * The ledger echoes whatever the provider named itself, sometimes without the leading `provider/`
 * prefix the dispatch was configured with. Compare full trimmed/lowercased ids, and strip a
 * leading prefix only when one side is unprefixed so two distinct namespaces with the same final
 * segment (for example `openrouter/free` vs `other-vendor/free`) are still flagged as a fallback.
 */
const sameModelId = (left: string, right: string): boolean => {
  const a = left.trim().toLowerCase();
  const b = right.trim().toLowerCase();
  if (a === b) return true;
  const aSlash = a.indexOf("/");
  const bSlash = b.indexOf("/");
  if (aSlash !== -1 && bSlash === -1) return b.length > 0 && a.slice(aSlash + 1) === b;
  if (bSlash !== -1 && aSlash === -1) return a.length > 0 && b.slice(bSlash + 1) === a;
  return false;
};

/** Null when the run wrote no ledger: an absent report is not an attribution of "unknown model". */
export const readUsageReport = (usageFile: string | null | undefined): UsageReport | null => {
  if (!usageFile) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(usageFile, "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const record = parsed as Record<string, unknown>;
  // Hermes reports bare underscore keys; the camelCase and Anthropic spellings are accepted so a
  // provider-side report shape still lands in the same buckets.
  // Spelled the way the telemetry readers already read a stream usage record: a camelCase key here
  // would merge into the result and then vanish from every total that counts cache tokens.
  const tokens = {
    input: usageNumber(record, "input_tokens") || usageNumber(record, "input"),
    output: usageNumber(record, "output_tokens") || usageNumber(record, "output"),
    cache_read:
      usageNumber(record, "cache_read_tokens") ||
      usageNumber(record, "cache_read") ||
      usageNumber(record, "cache_read_input_tokens") ||
      usageNumber(record, "cached_tokens") ||
      usageNumber(record, "prompt_cache_hit_tokens"),
    // Reasoning is billed inside output, so it is reported beside it and never added to the total.
    reasoning: usageNumber(record, "reasoning_tokens") || usageNumber(record, "reasoning"),
    // Cache writes are billed as input; the Anthropic spelling is what a provider-side report uses.
    cache_write:
      usageNumber(record, "cache_write_tokens") ||
      usageNumber(record, "cache_write") ||
      usageNumber(record, "cache_creation_input_tokens"),
    total: usageNumber(record, "total_tokens") || usageNumber(record, "total"),
  };
  // Every bucket counts here: a run that reports only reasoning or cache-write tokens was not free.
  const anyTokens = Object.values(tokens).some((count) => count > 0);

  return {
    model: usageText(record.model),
    provider: usageText(record.provider),
    sessionId: usageText(record.session_id),
    tokens: anyTokens ? tokens : null,
    costUsd: usageCost(record, "estimated_cost_usd"),
    costSource: usageText(record.cost_source),
    failed: record.failed === true,
    failure: usageText(record.failure),
  };
};

/**
 * `hermes chat` prints its durable session id on stderr at session.create, long before the stream
 * emits its first event. Reading it here gives the run an id to report while it is still running;
 * the stream's own id wins later because a compaction can advance it.
 */
export const SESSION_LINE_PATTERN = /^Session: ([^\s]+)$/;

export const parseSessionIdLine = (line: string): string | null => {
  const match = SESSION_LINE_PATTERN.exec(line.trim());
  return match ? match[1] : null;
};

interface HookFile {
  /** mtime, size and the content digest: a rewrite that puts the mtime back still changes the bytes. */
  signature: string;
  /** The bytes to put back. A hook is executable code, so a revert restores it rather than drops it. */
  content: Buffer | null;
  mode: number;
}

type HooksSnapshot = Map<string, HookFile>;

/**
 * mtime alone misses a rewrite inside one tick and a rewrite that puts the mtime back, and this
 * guard has to fail closed: the bytes are part of the key alongside the stat a hook cannot fake.
 * A link is recorded by its target and never read through: restoring bytes through a link the run
 * planted would write them wherever it points.
 */
const readHookFile = (absolute: string): HookFile => {
  try {
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) {
      let target = "unreadable";
      try {
        target = fs.readlinkSync(absolute);
      } catch {
        // The link is still a change whatever it names.
      }
      return { signature: `link:${target}`, content: null, mode: 0o777 };
    }
    if (!stat.isFile()) return { signature: `other:${stat.mode}`, content: null, mode: stat.mode & 0o777 };
    const content = fs.readFileSync(absolute);
    return {
      signature: `${stat.mtimeMs}:${stat.size}:${createHash("sha1").update(content).digest("hex")}`,
      content,
      mode: stat.mode & 0o777,
    };
  } catch {
    // Unreadable is not unchanged, and there are no bytes to put back: it can only be compared.
    return { signature: "0", content: null, mode: 0o644 };
  }
};

const snapshotHooks = (hooksDir: string): HooksSnapshot => {
  const snapshot: HooksSnapshot = new Map();
  const walk = (dir: string, prefix: string, depth: number): void => {
    if (depth > 2) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolute = path.join(dir, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(absolute);
      } catch {
        continue;
      }
      // A linked entry is recorded as itself, never descended into or read through.
      if (!stat.isSymbolicLink() && stat.isDirectory()) {
        walk(absolute, relative, depth + 1);
        continue;
      }
      snapshot.set(relative, readHookFile(absolute));
    }
  };
  walk(hooksDir, "", 0);
  return snapshot;
};

const changedHooks = (before: HooksSnapshot, after: HooksSnapshot): string[] => {
  const changes = new Set<string>();
  for (const [name, entry] of after) {
    if (before.get(name)?.signature !== entry.signature) changes.add(name);
  }
  for (const name of before.keys()) {
    if (!after.has(name)) changes.add(name);
  }
  return [...changes];
};

/**
 * `.git` is in neither snapshot, so a hook the run rewrote is a change no tree restore can reach:
 * the baseline bytes are written back and a hook the run added is deleted. A rewrite left in place
 * executes on the caller's next git command, which is why this is not best-effort.
 */
const restoreHooks = (hooksDir: string, before: HooksSnapshot, after: HooksSnapshot): string[] => {
  const failures: string[] = [];

  for (const relative of after.keys()) {
    if (before.has(relative)) continue;
    try {
      fs.rmSync(path.join(hooksDir, relative), { force: true, recursive: true });
    } catch (error) {
      failures.push(`${relative} (${errorMessage(error)})`);
    }
  }

  for (const [relative, entry] of before) {
    if (after.get(relative)?.signature === entry.signature) continue;
    const failure = restoreFile(prepareHookTarget(hooksDir, relative), entry, relative);
    if (failure) failures.push(failure);
  }

  return failures;
};

/** Resolves a hook entry path inside a verified hooks dir, clearing any link in a parent component. */
const prepareHookTarget = (hooksDir: string, relative: string): string => {
  const segments = relative.split("/").filter(Boolean);
  let current = hooksDir;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(current);
    } catch {
      stat = null;
    }
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
      fs.rmSync(current, { force: true, recursive: true });
      stat = null;
    }
    if (stat === null) fs.mkdirSync(current, { recursive: true });
  }
  return path.join(current, segments[segments.length - 1] ?? "");
};

/**
 * Rebuilds a hooks directory the run replaced. Walking the replacement would follow the run's link,
 * so the directory is removed by lstat (a link goes, its target stays) and the baseline is written
 * into a freshly created real directory.
 */
const restoreHooksRoot = (
  hooksDir: string,
  before: HooksSnapshot,
  existed: boolean,
): string[] => {
  if (!existed) {
    try {
      fs.rmSync(hooksDir, { force: true, recursive: true });
      return [];
    } catch (error) {
      return [`hooks directory (${errorMessage(error)})`];
    }
  }
  const failures: string[] = [];
  try {
    fs.rmSync(hooksDir, { force: true, recursive: true });
    fs.mkdirSync(hooksDir, { recursive: true });
  } catch (error) {
    return [`hooks directory (${errorMessage(error)})`];
  }
  for (const [relative, entry] of before) {
    const failure = restoreFile(prepareHookTarget(hooksDir, relative), entry, relative);
    if (failure) failures.push(failure);
  }
  return failures;
};

/** Writes the baseline bytes back; a path with no readable baseline cannot be restored. */
const restoreFile = (target: string, entry: HookFile, label: string): string | null => {
  if (entry.content === null) return `${label} (no baseline bytes were readable)`;
  try {
    let existing: fs.Stats | null = null;
    try {
      existing = fs.lstatSync(target);
    } catch {
      existing = null;
    }
    // A link or directory sitting at the target is removed by lstat before the bytes are written.
    if (existing && !existing.isFile()) fs.rmSync(target, { force: true, recursive: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.content);
    fs.chmodSync(target, entry.mode);
    return null;
  } catch (error) {
    return `${label} (${errorMessage(error)})`;
  }
};

/** What a guarded path is right now: a link is named as a link so a swap cannot pass for a rename. */
const pathIdentity = (target: string): string | null => {
  try {
    const stat = fs.lstatSync(target);
    const kind = stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "dir" : "file";
    let real = target;
    try {
      real = fs.realpathSync(target);
    } catch {
      real = target;
    }
    return `${kind}:${real}`;
  } catch {
    return null;
  }
};

/**
 * A `core.hooksPath` in the caller's own environment answers with the sandbox directory this worker
 * points its children at, so the guard would watch an empty dir while the repository's hooks were
 * rewritten. The repository's own config still decides the path; only the environment override goes.
 */
const withoutGitConfigEnv = (base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const env = { ...base };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/i.test(key)) delete env[key];
  }
  return env;
};

const gitPath = async (repoRoot: string, name: string): Promise<string | null> => {
  const result = await runGit(repoRoot, ["rev-parse", "--git-path", name], {
    env: withoutGitConfigEnv(process.env),
  });
  if (!result.ok) return null;
  const raw = result.stdout.trim();
  if (!raw) return null;
  return path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
};

export const resolveHooksDir = (repoRoot: string): Promise<string | null> => gitPath(repoRoot, "hooks");

/** The repository's own config: a value written there (alias, fsmonitor, hooksPath) runs on the caller's next git command. */
export const resolveGitConfigPath = (repoRoot: string): Promise<string | null> => gitPath(repoRoot, "config");

/**
 * A diff cannot see an ignored file at all, so the porcelain listing is the only place an
 * excluded .env can be caught. Renames are disabled so a move into or out of a blocked name
 * shows up as a delete plus an add.
 */
const secretViolations = (porcelain: string, alreadyBlocked: Set<string>): string[] => {
  const violations = new Set<string>(alreadyBlocked);
  for (const entry of splitNul(porcelain)) {
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const file = entry.slice(3);
    if (!file) continue;
    if (!isBlockedRelativePath(file.replace(/\\/g, "/"))) continue;
    // `!!` is ignored: an excluded .env never reaches the diff, so it has to be named here.
    violations.add(code === "!!" ? `ignored secret file: ${file}` : file);
  }
  return [...violations];
};

/** One spelling for every repo-relative path this file compares, whichever listing produced it. */
const posixPaths = (paths: Iterable<string>): string[] => [...paths].map((path) => path.replace(/\\/g, "/"));

/** The paths of a `-z` porcelain listing, which rows carry as `XY<space>path`. */
const statusPaths = (entries: Iterable<string>): string[] =>
  posixPaths([...entries].filter((entry) => entry.length > 3).map((entry) => entry.slice(3)));

/**
 * The blocked paths a run wrote, split by what a revert can still do about them. Both snapshots
 * refuse these paths, so no tree diff names them and the revert works from the listings instead: one
 * the run created is deleted, and one that was already in the checkout is named because its bytes
 * are in neither tree and a revert cannot bring them back.
 */
const splitBlockedChanges = (
  repoRoot: string,
  entries: string[],
  existing: Set<string>,
): { created: string[]; unrestorable: string[] } => {
  const created: string[] = [];
  const unrestorable: string[] = [];
  for (const posix of statusPaths(entries)) {
    if (!isBlockedRelativePath(posix)) continue;
    if (existing.has(posix)) {
      unrestorable.push(posix);
      continue;
    }
    const absolute = path.resolve(repoRoot, posix);
    // A status entry is repository-relative, but a delete driven by one must still not escape it.
    if (isInsidePath(repoRoot, absolute)) created.push(absolute);
  }
  return { created, unrestorable };
};

/**
 * Content digest of a path, recursing into a directory: a blocked file that was already there keeps
 * the same status line when the run rewrites or deletes it, and an ignored secret dir hides what the
 * run wrote inside it, so the listing cannot be the evidence. A path that is not there is null.
 */
const pathFingerprint = (absolute: string): string | null => {
  let top: fs.Stats;
  try {
    top = fs.lstatSync(absolute);
  } catch {
    return null;
  }
  const digest = createHash("sha1");
  const visit = (target: string, stat: fs.Stats): void => {
    if (stat.isSymbolicLink()) {
      digest.update("link:");
      try {
        digest.update(fs.readlinkSync(target));
      } catch {
        digest.update("unreadable");
      }
      digest.update("\0");
      return;
    }
    if (stat.isDirectory()) {
      digest.update(`dir:${stat.mode}\0`);
      let names: string[] = [];
      try {
        names = fs.readdirSync(target).sort();
      } catch {
        // An unreadable directory has no listing to compare, which is already a difference.
      }
      for (const name of names) {
        const child = path.join(target, name);
        let childStat: fs.Stats;
        try {
          childStat = fs.lstatSync(child);
        } catch {
          digest.update(`gone:${name}\0`);
          continue;
        }
        digest.update(`name:${name}\0`);
        visit(child, childStat);
      }
      return;
    }
    digest.update(`file:${stat.mode}:${stat.size}:`);
    try {
      digest.update(fs.readFileSync(target));
    } catch {
      digest.update("unreadable");
    }
    digest.update("\0");
  };
  visit(absolute, top);
  return digest.digest("hex");
};

const fingerprintBlockedPaths = (repoRoot: string, paths: Iterable<string>): Map<string, string> => {
  const fingerprints = new Map<string, string>();
  for (const posix of paths) {
    if (!isBlockedRelativePath(posix)) continue;
    const absolute = path.resolve(repoRoot, posix);
    if (!isInsidePath(repoRoot, absolute)) continue;
    const fingerprint = pathFingerprint(absolute);
    if (fingerprint !== null) fingerprints.set(posix, fingerprint);
  }
  return fingerprints;
};

const matchesScopedPaths = (posix: string, scopedPaths: readonly string[] | undefined): boolean => {
  if (scopedPaths === undefined) return true;
  const candidate = isWindows ? posix.toLowerCase() : posix;
  return scopedPaths.some((scopePath) => {
    const target = isWindows ? scopePath.toLowerCase() : scopePath;
    return candidate === target || candidate.startsWith(`${target}/`);
  });
};

/**
 * Removes blocked paths the run created: its pre-run fingerprint map tells a path that was absent
 * then (the run's to delete) from one the caller already had (bytes in no snapshot, so reported).
 */
const sweepCreatedBlockedPaths = async (
  repoRoot: string,
  blockedBefore: Record<string, string> | undefined,
  scopedPaths?: readonly string[],
): Promise<{ deleted: string[]; unrestorable: string[] }> => {
  const deleted: string[] = [];
  const unrestorable: string[] = [];
  if (!blockedBefore) return { deleted, unrestorable };
  const listed = statusPaths(await statusEntries(repoRoot));
  const candidates = new Set([...Object.keys(blockedBefore), ...listed]);
  for (const posix of candidates) {
    if (!isBlockedRelativePath(posix)) continue;
    if (!matchesScopedPaths(posix, scopedPaths)) continue;
    const absolute = path.resolve(repoRoot, posix);
    if (!isInsidePath(repoRoot, absolute)) continue;
    const now = pathFingerprint(absolute);
    const before = blockedBefore[posix];
    if (before === undefined) {
      if (now === null) continue;
      try {
        await fsp.rm(absolute, { recursive: true, force: true });
        deleted.push(posix);
      } catch {
        unrestorable.push(posix);
      }
      continue;
    }
    if (now !== before) unrestorable.push(posix);
  }
  return { deleted, unrestorable };
};

/**
 * Files a baseline never carries: `.git` is repository machinery and `node_modules` is regenerable
 * bulk that only slows the snapshot down.
 */
const BASELINE_SKIP_SEGMENTS = new Set([".git", "node_modules"]);

const isBlockedBaselinePath = (relative: string): boolean => {
  const rawPosix = relative.replace(/\\/g, "/");
  if (hasAlternateDataStream(rawPosix)) return true;
  const posix = normalizeGuardrailPath(rawPosix);
  const segments = posix.split("/").filter(Boolean);
  if (segments.some((segment) => BASELINE_SKIP_SEGMENTS.has(isWindows ? segment.toLowerCase() : segment))) return true;
  return isBlockedRelativePath(posix);
};

/** A throwaway index keeps every snapshot off the caller's own `.git/index`. */
const tempIndexPath = (kind: string): string =>
  path.join(
    os.tmpdir(),
    `hermes-worker-${kind}-${process.pid}-${Math.random().toString(36).slice(2, 10)}.index`,
  );

const tempIndexEnv = (indexFile: string): NodeJS.ProcessEnv => ({ ...process.env, GIT_INDEX_FILE: indexFile });

/** git takes pathspecs on argv, and Windows caps a command line: a big revert travels in batches. */
const MAX_PATHSPEC_ARGS = 100;

const chunked = <T>(items: T[], size: number): T[][] => {
  const batches: T[][] = [];
  for (let index = 0; index < items.length; index += size) batches.push(items.slice(index, index + size));
  return batches;
};

/** `:(literal)` so a path holding `*`, `?` or `[` is a name and never a pattern. */
const literalPaths = (files: string[]): string[] => files.map((file) => `:(literal)${file}`);

/**
 * Normalizes optional caller-supplied pathspecs to deduplicated repo-relative POSIX paths,
 * rejecting empty/root entries and any path that escapes `repoRoot`.
 */
const normalizeScopePaths = (
  repoRoot: string,
  paths: readonly string[] | undefined,
): { scoped: false } | { scoped: true; paths: string[]; invalid?: string } => {
  if (paths === undefined) return { scoped: false };
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    if (typeof raw !== "string" || raw.trim() === "") {
      return { scoped: true, paths: [], invalid: String(raw) };
    }
    const slashNormalized = raw.replace(/\\/g, "/");
    const resolved = path.resolve(repoRoot, slashNormalized);
    if (!isInsidePath(repoRoot, resolved) || samePath(repoRoot, resolved)) {
      return { scoped: true, paths: [], invalid: raw };
    }
    const relative = path.relative(repoRoot, resolved).replace(/\\/g, "/");
    if (!relative || relative === "." || relative.startsWith("../")) {
      return { scoped: true, paths: [], invalid: raw };
    }
    if (!seen.has(relative)) {
      seen.add(relative);
      normalized.push(relative);
    }
  }
  return { scoped: true, paths: normalized };
};

export interface TreeSnapshot {
  treeSha: string;
  /** Paths the snapshot refused to carry. They are blocked, not absent. */
  skipped: string[];
}

/**
 * The checkout's working tree as a git tree object, built in a throwaway index: the caller's own
 * `.git/index` is never touched, and a staged addition, an unstaged edit, a deletion and an
 * untracked file all appear in the tree. That is what makes `<baseline> <after>` the review
 * boundary: no worktree, no commit, nothing written to the repository.
 */
export const captureWorkingTreeSnapshot = async (repoRoot: string): Promise<TreeSnapshot> => {
  const indexFile = tempIndexPath("snapshot");
  const env = tempIndexEnv(indexFile);
  try {
    // Over an absent index this stages the whole working tree, not a delta against HEAD.
    const staged = await runGit(repoRoot, ["-c", "core.quotePath=false", "add", "-A", "--", "."], { env });
    if (!staged.ok) {
      throw new Error(`git add -A failed in ${repoRoot}: ${(staged.stderr || staged.stdout).trim()}`);
    }

    const listed = await runGit(repoRoot, ["-c", "core.quotePath=false", "ls-files", "-z", "--cached"], { env });
    if (!listed.ok) {
      throw new Error(`git ls-files failed in ${repoRoot}: ${(listed.stderr || listed.stdout).trim()}`);
    }
    const skipped = splitNul(listed.stdout).filter(isBlockedBaselinePath);
    for (const batch of chunked(skipped, MAX_PATHSPEC_ARGS)) {
      // Dropped from the snapshot's index, never from disk: the run still sees the file, the tree
      // that travels back to Antigravity never does.
      const excluded = await runGit(
        repoRoot,
        ["rm", "--cached", "-q", "--ignore-unmatch", "--", ...literalPaths(batch)],
        { env },
      );
      if (!excluded.ok) {
        throw new Error(`excluding blocked paths failed: ${(excluded.stderr || excluded.stdout).trim()}`);
      }
    }

    const tree = await runGit(repoRoot, ["write-tree"], { env });
    if (!tree.ok) {
      throw new Error(`git write-tree failed in ${repoRoot}: ${(tree.stderr || tree.stdout).trim()}`);
    }
    return { treeSha: tree.stdout.trim(), skipped };
  } finally {
    await fsp.rm(indexFile, { force: true }).catch(() => undefined);
  }
};

/** Names only, NUL-separated: a path may hold any byte git does not quote away. */
const gitDiffNames = async (
  repoRoot: string,
  filter: string[],
  from: string,
  to: string,
  paths?: readonly string[],
): Promise<string[]> => {
  if (!from || !to || from === to) return [];
  if (paths !== undefined) {
    if (paths.length === 0) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const batch of chunked([...paths], MAX_PATHSPEC_ARGS)) {
      const result = await runGit(repoRoot, [
        "-c",
        "core.quotePath=false",
        "diff",
        ...filter,
        "--name-only",
        "--no-renames",
        "-z",
        from,
        to,
        "--",
        ...literalPaths(batch),
      ]);
      if (!result.ok) {
        throw new Error(`git diff --name-only ${from} ${to} failed: ${(result.stderr || result.stdout).trim()}`);
      }
      for (const name of splitNul(result.stdout)) {
        if (!seen.has(name)) {
          seen.add(name);
          out.push(name);
        }
      }
    }
    return out;
  }
  const result = await runGit(repoRoot, [
    "-c",
    "core.quotePath=false",
    "diff",
    ...filter,
    "--name-only",
    "--no-renames",
    "-z",
    from,
    to,
  ]);
  if (!result.ok) {
    throw new Error(`git diff --name-only ${from} ${to} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return splitNul(result.stdout);
};

const emptyDiffStats = (): DiffStats => ({
  files: [],
  totals: { files: 0, added: 0, removed: 0 },
});

const parseNumstatCount = (value: string): number => {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
};

/**
 * Per-file status and line counts between two tree snapshots using NUL-delimited plumbing so
 * paths with spaces, quotes, or Unicode never break parsing. Binary entries report 0/0 with
 * `binary: true` instead of NaN.
 */
export const diffTreeStats = async (
  repoRoot: string,
  baselineTreeSha: string,
  afterTreeSha: string,
): Promise<DiffStats> => {
  if (!baselineTreeSha || !afterTreeSha || baselineTreeSha === afterTreeSha) {
    return emptyDiffStats();
  }

  const [nameStatusResult, numstatResult] = await Promise.all([
    runGit(repoRoot, [
      "-c",
      "core.quotePath=false",
      "diff",
      "--name-status",
      "--no-renames",
      "-z",
      baselineTreeSha,
      afterTreeSha,
    ]),
    runGit(repoRoot, [
      "-c",
      "core.quotePath=false",
      "diff",
      "--numstat",
      "--no-renames",
      "-z",
      baselineTreeSha,
      afterTreeSha,
    ]),
  ]);

  if (!nameStatusResult.ok) {
    throw new Error(
      `git diff --name-status ${baselineTreeSha} ${afterTreeSha} failed: ${(nameStatusResult.stderr || nameStatusResult.stdout).trim()}`,
    );
  }
  if (!numstatResult.ok) {
    throw new Error(
      `git diff --numstat ${baselineTreeSha} ${afterTreeSha} failed: ${(numstatResult.stderr || numstatResult.stdout).trim()}`,
    );
  }

  const statusTokens = splitNul(nameStatusResult.stdout);
  const statuses = new Map<string, string>();
  const orderedPaths: string[] = [];
  for (let i = 0; i + 1 < statusTokens.length; i += 2) {
    const status = statusTokens[i];
    const filePath = statusTokens[i + 1];
    if (!statuses.has(filePath)) orderedPaths.push(filePath);
    statuses.set(filePath, status);
  }

  const numstats = new Map<string, { added: number; removed: number; binary: boolean }>();
  for (const entry of splitNul(numstatResult.stdout)) {
    const firstTab = entry.indexOf("\t");
    if (firstTab === -1) continue;
    const secondTab = entry.indexOf("\t", firstTab + 1);
    if (secondTab === -1) continue;
    const addedRaw = entry.slice(0, firstTab);
    const removedRaw = entry.slice(firstTab + 1, secondTab);
    const filePath = entry.slice(secondTab + 1);
    if (!filePath) continue;
    if (!statuses.has(filePath)) orderedPaths.push(filePath);
    const binary = addedRaw === "-" || removedRaw === "-";
    numstats.set(filePath, {
      added: binary ? 0 : parseNumstatCount(addedRaw),
      removed: binary ? 0 : parseNumstatCount(removedRaw),
      binary,
    });
  }

  const files: FileDiffStat[] = [];
  let totalAdded = 0;
  let totalRemoved = 0;
  for (const filePath of orderedPaths) {
    const stat = numstats.get(filePath);
    const added = stat?.added ?? 0;
    const removed = stat?.removed ?? 0;
    const entry: FileDiffStat = {
      path: filePath,
      status: statuses.get(filePath) ?? "M",
      added,
      removed,
    };
    if (stat?.binary) entry.binary = true;
    files.push(entry);
    totalAdded += added;
    totalRemoved += removed;
  }

  return {
    files,
    totals: {
      files: files.length,
      added: totalAdded,
      removed: totalRemoved,
    },
  };
};

/** The binary patch between two trees: the review artifact, and the only thing `git apply` can read. */
export const diffTreeSnapshots = async (
  repoRoot: string,
  baselineTreeSha: string,
  afterTreeSha: string,
  paths?: readonly string[],
): Promise<string> => {
  if (!baselineTreeSha || !afterTreeSha || baselineTreeSha === afterTreeSha) return "";
  const scope = normalizeScopePaths(repoRoot, paths);
  if (scope.scoped) {
    if (scope.invalid !== undefined) {
      throw new Error(`Invalid path outside repository: '${scope.invalid}'`);
    }
    if (scope.paths.length === 0) return "";
    const chunks: string[] = [];
    for (const batch of chunked(scope.paths, MAX_PATHSPEC_ARGS)) {
      const result = await runGit(repoRoot, [
        "-c",
        "core.quotePath=false",
        "diff",
        "--binary",
        "--no-renames",
        baselineTreeSha,
        afterTreeSha,
        "--",
        ...literalPaths(batch),
      ]);
      if (!result.ok) {
        throw new Error(`git diff ${baselineTreeSha} ${afterTreeSha} failed: ${(result.stderr || result.stdout).trim()}`);
      }
      if (result.stdout) chunks.push(result.stdout);
    }
    return chunks.join("");
  }
  const result = await runGit(repoRoot, [
    "-c",
    "core.quotePath=false",
    "diff",
    "--binary",
    "--no-renames",
    baselineTreeSha,
    afterTreeSha,
  ]);
  if (!result.ok) {
    throw new Error(`git diff ${baselineTreeSha} ${afterTreeSha} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return result.stdout;
};

/**
 * Rebuilds a tree snapshot by resetting only `paths` back to `baselineTreeSha` inside a throwaway
 * index, leaving every other path in `afterTreeSha` untouched and never pulling post-run user edits
 * from the working tree into the snapshot.
 */
const resetTreeSnapshotPaths = async (
  repoRoot: string,
  afterTreeSha: string,
  baselineTreeSha: string,
  paths: readonly string[],
): Promise<string> => {
  if (paths.length === 0 || afterTreeSha === baselineTreeSha) return afterTreeSha;
  const indexFile = tempIndexPath("partial-reset");
  const env = tempIndexEnv(indexFile);
  try {
    const loaded = await runGit(repoRoot, ["read-tree", afterTreeSha], { env });
    if (!loaded.ok) {
      throw new Error(`git read-tree ${afterTreeSha} failed: ${(loaded.stderr || loaded.stdout).trim()}`);
    }
    for (const batch of chunked([...paths], MAX_PATHSPEC_ARGS)) {
      const reset = await runGit(repoRoot, ["reset", "-q", baselineTreeSha, "--", ...literalPaths(batch)], { env });
      if (!reset.ok) {
        throw new Error(
          `resetting ${batch.length} path(s) to ${baselineTreeSha} failed: ${(reset.stderr || reset.stdout).trim()}`,
        );
      }
    }
    const written = await runGit(repoRoot, ["write-tree"], { env });
    if (!written.ok) {
      throw new Error(`git write-tree failed after partial discard: ${(written.stderr || written.stdout).trim()}`);
    }
    return written.stdout.trim();
  } finally {
    await fsp.rm(indexFile, { force: true }).catch(() => undefined);
  }
};

/**
 * Puts the checkout back to `baselineTreeSha` for everything `afterTreeSha` changed (or only the
 * subset matching `paths` when provided): files the run added are deleted, files it modified or
 * deleted are restored from the baseline tree. Scoped to the run's own change set, so an edit the
 * user makes while the run is going survives a rollback. Writing the restore through a throwaway
 * index also means the caller's staged work is untouched.
 */
export const restoreWorkingTreeSnapshot = async (
  repoRoot: string,
  baselineTreeSha: string,
  afterTreeSha: string,
  paths?: readonly string[],
): Promise<{ restored: string[]; deleted: string[] }> => {
  if (!baselineTreeSha || !afterTreeSha || baselineTreeSha === afterTreeSha) {
    return { restored: [], deleted: [] };
  }
  const scope = normalizeScopePaths(repoRoot, paths);
  if (scope.scoped) {
    if (scope.invalid !== undefined) {
      throw new Error(`Invalid path outside repository: '${scope.invalid}'`);
    }
    if (scope.paths.length === 0) return { restored: [], deleted: [] };
  }
  const scopedPaths = scope.scoped ? scope.paths : undefined;
  const added = await gitDiffNames(repoRoot, ["--diff-filter=A"], baselineTreeSha, afterTreeSha, scopedPaths);
  // T is a kind change (file <-> link): nothing in MD names it, and the revert would drop it.
  const changed = await gitDiffNames(repoRoot, ["--diff-filter=MDT"], baselineTreeSha, afterTreeSha, scopedPaths);

  const deleted: string[] = [];
  // Deepest first: a file created inside a directory the baseline holds as a file would otherwise
  // leave a non-empty directory where git expects to write a blob.
  for (const relative of added.sort((left, right) => right.length - left.length)) {
    const target = path.resolve(repoRoot, relative);
    // A tree entry cannot escape the repository; a delete driven by one must not try.
    if (!isInsidePath(repoRoot, target)) continue;
    await fsp.rm(target, { recursive: true, force: true }).catch(() => undefined);
    deleted.push(relative);
    // A directory the run created is part of its work too: rmdir refuses the moment it is not empty.
    let parent = path.dirname(target);
    while (isInsidePath(repoRoot, parent) && !samePath(parent, repoRoot)) {
      try {
        await fsp.rmdir(parent);
      } catch {
        break;
      }
      parent = path.dirname(parent);
    }
  }

  if (changed.length === 0) return { restored: [], deleted };

  const indexFile = tempIndexPath("restore");
  const env = tempIndexEnv(indexFile);
  try {
    for (const batch of chunked(changed, MAX_PATHSPEC_ARGS)) {
      const restored = await runGit(repoRoot, ["checkout", baselineTreeSha, "--", ...literalPaths(batch)], { env });
      if (!restored.ok) {
        throw new Error(
          `restoring ${batch.length} path(s) from ${baselineTreeSha} failed: ${(restored.stderr || restored.stdout).trim()}`,
        );
      }
    }
  } finally {
    await fsp.rm(indexFile, { force: true }).catch(() => undefined);
  }
  return { restored: changed, deleted };
};

/**
 * The porcelain listing, ignored entries included: a diff cannot see an excluded file at all, so
 * this is the only place a `.env` Hermes wrote can be caught. Callers compare two listings and keep
 * what appeared during the run, because the checkout's own ignored files are not the run's work.
 */
const statusEntries = async (repoRoot: string): Promise<string[]> => {
  const result = await runGit(repoRoot, [
    "-c",
    "core.quotePath=false",
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "-z",
    "--ignored",
    "--no-renames",
  ]);
  if (!result.ok) {
    throw new Error(`git status failed in ${repoRoot}: ${(result.stderr || result.stdout).trim()}`);
  }
  return splitNul(result.stdout);
};

/** A compacted session is still resumable, so the rollover budget bounds context, not failures. */
export const DEFAULT_MAX_COMPACTS = 2;

/** One turn unless a verifyCommand needs help; the ceiling stops a broken command looping forever. */
const DEFAULT_VERIFY_TURNS = 3;
const MAX_VERIFY_TURNS = 10;

/** Long enough for a real build and test pass, short enough that a hung command is not the run. */
const VERIFY_TIMEOUT_MS = 15 * 60 * 1000;

/** The environment's value, then the built-in: a malformed or absent setting is never a refusal. */
const resolveMaxCompacts = (requested: number | undefined): number => {
  const raw = requested ?? process.env.HERMES_MAX_COMPACTS?.trim();
  if (raw === undefined || raw === "") return DEFAULT_MAX_COMPACTS;
  const candidate = Number(raw);
  if (!Number.isFinite(candidate) || candidate < 0) return DEFAULT_MAX_COMPACTS;
  return Math.floor(candidate);
};

const resolveMaxTurns = (options: DispatchOptions): number => {
  if (!options.verifyCommand) return 1;
  const requested = options.maxTurns ?? DEFAULT_VERIFY_TURNS;
  if (!Number.isFinite(requested)) return DEFAULT_VERIFY_TURNS;
  return Math.min(Math.max(Math.floor(requested), 1), MAX_VERIFY_TURNS);
};

const truncateText = (value: string, limit: number): string =>
  value.length <= limit ? value : `${value.slice(0, limit)}\n…[truncated at ${limit} chars]`;

/** A rotated session needs a name no earlier turn used, or `-c` would resume the one it replaces. */
const rotatedSessionName = (base: string, turn: number): string => {
  const suffix = ` (cont. ${turn})`;
  const flat = base.replace(/\s+/g, " ").trim();
  const room = Math.max(12, 60 - suffix.length);
  return `${flat.length > room ? `${flat.slice(0, room - 1)}…` : flat}${suffix}`;
};

/** A delta prompt is a pointer, not a listing: past this many paths the shape of the change is lost. */
const MAX_DELTA_FILES = 200;

/**
 * Turn 2+ of one conversation: the checkout already carries the previous turn's work, so the new
 * prompt names what moved under the agent since it last looked. Without it a resumed session keeps
 * reasoning about files as they were and re-reads or reverts them.
 */
export const workspaceDeltaPrompt = (
  files: string[],
  limit: number = MAX_DELTA_FILES,
): string => {
  if (files.length === 0) return "";
  const listed = files.slice(0, limit).map((file) => `- ${file}`);
  if (files.length > limit) listed.push(`- …and ${files.length - limit} more`);
  return [
    "[WORKSPACE DELTA SINCE LAST TURN]",
    "Files that changed in the checkout since your previous turn:",
    ...listed,
  ].join("\n");
};

/** What a rotated session needs to pick the task back up: the summary and the files touched. */
export const priorSessionHandoffPrompt = (input: {
  previousSessionId: string;
  compactionCount: number;
  summary: string | null;
  modifiedFiles: string[];
}): string => {
  const files = input.modifiedFiles.slice(0, 100);
  return [
    "[PRIOR SESSION HANDOFF]",
    `- previous session: ${input.previousSessionId}`,
    `- that session was compacted ${input.compactionCount} time(s); this is a fresh session continuing the same task, so its transcript is not available to you.`,
    input.summary
      ? `- where it left off: ${truncateText(input.summary, 1_500)}`
      : "- no summary of the previous session was written, so recover context from the checkout.",
    files.length > 0
      ? `- files already changed in the checkout: ${files.join(", ")}${input.modifiedFiles.length > files.length ? " …" : ""}`
      : "- no files have been changed in the checkout yet.",
  ].join("\n");
};

/** A failed verification is the next turn's brief, verbatim: the output is the reproduction. */
export const verificationRetryPrompt = (input: {
  command: string;
  exitCode: number | null;
  output: string;
  turn: number;
  maxTurns: number;
}): string =>
  [
    "[VERIFICATION FAILED]",
    `\`${input.command}\` exited ${input.exitCode ?? "unknown"} after turn ${input.turn} of ${input.maxTurns}.`,
    "The checkout is yours to fix: make the command pass, then stop.",
    "Output:",
    truncateText(input.output.trim() || "(no output)", 8_000),
  ].join("\n");

const runFailure = (execution: HermesRun): { exitCode: number | null; failed: boolean } => {
  // A missing exit status is not success, and a stream code of 0 must not mask a non-zero process
  // code (or the other way round). The reported code is the worst one either channel gave: a run
  // called a failure may never hand back exit code 0.
  const codes = [execution.state.exitCode, execution.code].filter(
    (code): code is number => typeof code === "number",
  );
  return {
    exitCode: codes.find((code) => code !== 0) ?? codes[0] ?? null,
    failed: Boolean(execution.spawnError) || execution.timedOut || execution.state.isError ||
      codes.length === 0 || codes.some((code) => code !== 0),
  };
};

/**
 * The verify command runs in the checkout, through the platform shell, with the same sandbox as the
 * run: a verification that trips a hook must not run the caller's hooks either.
 */
export const runVerifyCommand = async (
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  /** The verify shell's pid: it holds the checkout for minutes, so a cancel has to be able to kill it. */
  onChildPid?: (pid: number) => void,
): Promise<{ code: number | null; timedOut: boolean; output: string }> => {
  const shell = isWindows
    ? { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/c", command] }
    : { file: "/bin/sh", args: ["-c", command] };
  const result = await run(shell.file, shell.args, {
    cwd,
    env,
    timeoutMs: VERIFY_TIMEOUT_MS,
    onSpawn: onChildPid,
  });
  const output = [result.stdout, result.stderr].filter((part) => part.trim()).join("\n");
  return {
    code: result.timedOut ? null : result.code,
    timedOut: result.timedOut,
    output: result.timedOut ? `${output}\n[verification timed out after ${VERIFY_TIMEOUT_MS}ms]`.trim() : output,
  };
};

/**
 * One dispatch: guard the prompt, bind the project, run Hermes in the checkout itself, then firewall
 * whatever it produced before Antigravity ever sees it. The run answers with a running descriptor
 * when it outlives the fast-wait window; the pipeline keeps going and publishes its result through
 * the run registry.
 *
 * Nothing is copied and nothing is committed: the review boundary is the pair of tree objects
 * (before the run, after the run), so a rejected run is reverted by restoring those paths rather
 * than by throwing a worktree away.
 */
/**
 * A requested reasoning level the provider clamped is a silent downgrade unless it is named: the
 * Gateway's session info reports both the requested and the wire level. Null when they agree.
 */
export const clampedReasoningWarning = (
  requested: string,
  info: { model?: string | null; provider?: string | null; reasoningEffortWire?: string | null } | null,
): string | null => {
  const requestedLevel = requested.trim().toLowerCase();
  const wire = info?.reasoningEffortWire?.trim().toLowerCase();
  if (!requestedLevel || !wire || wire === requestedLevel) return null;
  const model = info?.model ?? "the model";
  const provider = info?.provider;
  return (
    `reasoning '${requested.trim()}' is sent as '${wire}' on ${model}` +
    `${provider ? ` (${provider})` : ""}: the provider clamps the requested level.`
  );
};

const resolveQuotaGateEnabled = (options: {
  enforceQuotaGate?: boolean;
  ignoreQuotaPace?: boolean;
}): boolean => {
  if (options.ignoreQuotaPace === true) return false;
  if (options.enforceQuotaGate !== undefined) return options.enforceQuotaGate;
  const raw = process.env.HERMES_QUOTA_GATE?.trim().toLowerCase() ?? "";
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
};

const enforceProviderQuotaGate = async (
  provider: string,
  options: {
    model?: string;
    quotaProbe?: (context?: QuotaGateContext) => Promise<unknown>;
  },
): Promise<void> => {
  const gate = getQuotaProvider(provider);
  if (!gate) return;
  const verdict = await gate.checkGate({
    model: options.model,
    quotaProbe: options.quotaProbe,
    timeoutMs: 2_000,
  });
  if (verdict && !verdict.allowed) {
    throw new Error(
      verdict.reason ??
        `Refused to dispatch: quota gate blocked provider '${provider}'. Override with ignoreQuotaPace: true.`,
    );
  }
};

const formatActiveRunConflictError = (conflict: RunState, repoRoot: string): string => {
  const conflictHandle = `agy-${conflict.runId}`;
  const conflictWaitCommand = waitCommandFor(conflict.runId);
  const sessionDetail = conflict.sessionId ? `sessionId=${conflict.sessionId}` : "sessionId=pending";
  return (
    `Refused to dispatch: checkout '${repoRoot}' already has an active run ` +
    `(runId=${conflict.runId}, runHandle=${conflictHandle}, ${sessionDetail}). ` +
    `Wait for it with: ${conflictWaitCommand} - or cancel it with: ` +
    `hermes_worktree_action action=cancel runHandle=${conflictHandle} cwd=${JSON.stringify(repoRoot)}.`
  );
};

const mergeTurnTokens = (
  accumulated: Record<string, unknown> | null,
  next: Record<string, unknown> | null,
): Record<string, unknown> | null => {
  if (!next) return accumulated;
  if (!accumulated) return { ...next };
  const merged: Record<string, unknown> = { ...accumulated };
  for (const [key, value] of Object.entries(next)) {
    const existing = merged[key];
    if (
      typeof value === "number" &&
      Number.isFinite(value) &&
      typeof existing === "number" &&
      Number.isFinite(existing)
    ) {
      merged[key] = existing + value;
    } else {
      merged[key] = value;
    }
  }
  return merged;
};

export const dispatchHermesTask = async (options: DispatchOptions): Promise<DispatchOutcome> => {
  const scan = scanPromptForSecrets(options.prompt);
  if (!scan.safe) {
    throw new Error(`Refused to dispatch: ${scan.reason}. Remove the credential and retry.`);
  }
  const allowedCheck = validateAllowedPathPatterns(options.allowedPaths);
  if (!allowedCheck.valid) {
    throw new Error(
      `Refused to dispatch: invalid allowedPaths pattern(s): ${allowedCheck.invalid.join(", ")}.`,
    );
  }

  const quotaGateEnabled = resolveQuotaGateEnabled(options);
  const configuredProvider = options.provider?.trim() || readHermesConfigProvider() || DEFAULT_PROVIDER;
  const mayResumeSession = Boolean(
    options.resumeSessionId?.trim() || (options.conversationId?.trim() && options.newSession !== true),
  );
  if (quotaGateEnabled && !mayResumeSession) {
    await enforceProviderQuotaGate(configuredProvider, options);
  }

  const project = await resolveAntigravityProject({
    cwd: options.cwd,
    conversationId: options.conversationId,
    project: options.project,
  });

  // A subdirectory is still one repository: the tree objects that define the review boundary are
  // per checkout, so every git call below runs from the toplevel.
  const topLevel = await runGit(project.repoRoot, ["rev-parse", "--show-toplevel"]);
  if (!topLevel.ok) {
    throw new Error(
      `${project.repoRoot} is not a git repository: ${(topLevel.stderr || topLevel.stdout).trim()}`,
    );
  }
  const repoRoot = path.resolve(topLevel.stdout.trim());

  const runId = options.runId ?? makeRunId();
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new Error(`Refused to dispatch: '${runId}' is not a valid run id ([A-Za-z0-9_-]).`);
  }
  // A crashed dispatch never reaches clearRunState, so every dispatch is what reaps the ones before
  // it: reaping from the record writer instead would delete files under a caller that never asked.
  await pruneStaleRuns().catch(() => undefined);

  // Two overlapping dispatches against the same checkout corrupt each other's baselineTreeSha..afterTreeSha
  // snapshots and break discard/cancel rollbacks. Fail fast if a live run already owns this repoRoot.
  const activeConflict = listActiveRuns().find(
    (state) => state.runId !== runId && typeof state.repoRoot === "string" && samePath(state.repoRoot, repoRoot),
  );
  if (activeConflict) {
    throw new Error(formatActiveRunConflictError(activeConflict, repoRoot));
  }

  const reservation = await acquireRepoReservation(repoRoot, runId);
  if (!reservation.acquired) {
    throw new Error(formatActiveRunConflictError(reservation.conflict, repoRoot));
  }

  try {
    return await dispatchReservedTask(
      options,
      { project, repoRoot, runId, configuredProvider, quotaGateEnabled, mayResumeSession },
      reservation.release,
    );
  } finally {
    await reservation.release();
  }
};

interface ReservedDispatchContext {
  project: ResolvedProject;
  repoRoot: string;
  runId: string;
  configuredProvider: string;
  quotaGateEnabled: boolean;
  mayResumeSession: boolean;
}

const dispatchReservedTask = async (
  options: DispatchOptions,
  context: ReservedDispatchContext,
  releaseReservation: () => Promise<void>,
): Promise<DispatchOutcome> => {
  const { project, repoRoot, runId, configuredProvider, quotaGateEnabled, mayResumeSession } = context;
  const sessionName = options.sessionName ?? `[AGY] ${truncateTitle(options.prompt, 48)}`;
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const fastWaitSeconds = options.fastWaitSeconds ?? DEFAULT_FAST_WAIT_SECONDS;
  const startedAt = Date.now();
  const conversationId = options.conversationId?.trim() || null;
  const maxCompacts = resolveMaxCompacts(options.maxCompacts);
  const maxTurns = resolveMaxTurns(options);
  const sessionProbe = options.sessionProbe ?? readSessionAfterRun;
  const runHandle = `agy-${runId}`;

  // Turn 2+ of one conversation continues the session the last turn left behind, and the delta
  // prompt is built from the tree that turn ended on.
  const remembered =
    conversationId && options.newSession !== true
      ? await readConversationSession(conversationId, repoRoot)
      : null;
  const resumeTarget = options.resumeSessionId?.trim() || remembered?.sessionId || null;

  if (quotaGateEnabled && mayResumeSession) {
    const resumedInfo = resumeTarget
      ? await sessionProbe(resumeTarget, repoRoot).catch(() => null)
      : null;
    const effectiveProvider = resumedInfo?.provider?.trim() || configuredProvider;
    const effectiveModel =
      (resumeTarget ? resumedInfo?.model : undefined) ?? (options.model?.trim() || undefined);
    await enforceProviderQuotaGate(effectiveProvider, {
      model: effectiveModel,
      quotaProbe: options.quotaProbe,
    });
  }

  // Hooks are executable code inside the review boundary: a hook left behind by the worker would
  // run on the caller's next git call. The sandbox travels in the child's environment and diffing
  // the real hooks dir afterwards catches anything a hook wrote despite it.
  const hooksDir = await resolveHooksDir(repoRoot);
  const hooksBefore = hooksDir ? snapshotHooks(hooksDir) : null;
  const hooksRootBefore = hooksDir ? pathIdentity(hooksDir) : null;
  const gitConfigPath = await resolveGitConfigPath(repoRoot);
  const gitConfigBefore = gitConfigPath ? readHookFile(gitConfigPath) : null;
  // Private per-run mkdtemp dir so prompt text, usage ledger and empty hooks dir are never placed
  // at predictable shared paths inside os.tmpdir().
  const runTempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "hermes-worker-dispatch-"));
  const emptyHooksDir = path.join(runTempDir, "empty-hooks");
  const usageFile = path.join(runTempDir, "usage.json");
  const promptFile = path.join(runTempDir, "prompt.txt");
  const runEnv = sandboxedGitEnv(process.env, emptyHooksDir, repoRoot);
  let baseline: TreeSnapshot;
  let statusBefore: Set<string>;
  let blockedBefore: Map<string, string>;
  try {
    await fsp.mkdir(emptyHooksDir, { recursive: true });
    // The baseline is the checkout as it stands now, as a tree object: the run edits these very files,
    // so this is the only record of what Antigravity's tree looked like before Hermes touched it.
    baseline = await captureWorkingTreeSnapshot(repoRoot);
    // Ignored entries are invisible to a diff, so the guard compares listings instead of trees.
    statusBefore = new Set(await statusEntries(repoRoot));
    // A blocked path that was already in the checkout may show the same status line afterwards, so its
    // bytes are fingerprinted before the run and compared once it ends.
    blockedBefore = fingerprintBlockedPaths(
      repoRoot,
      new Set([...posixPaths(baseline.skipped), ...statusPaths(statusBefore)]),
    );
  } catch (setupError) {
    await fsp.rm(runTempDir, { recursive: true, force: true }).catch(() => undefined);
    throw setupError;
  }
  const baselineTreeSha = baseline.treeSha;

  const initialTreeSha = remembered?.initialTreeSha ?? baselineTreeSha;
  const previousAfterTreeSha = remembered?.lastAfterTreeSha ?? null;

  const live: { sessionId: string | null; childPid: number | null } = {
    sessionId: resumeTarget,
    childPid: null,
  };

  const result: DispatchResult = {
    runId,
    success: false,
    sessionId: resumeTarget,
    sessionName,
    project,
    repoRoot,
    runHandle,
    baselineTreeSha,
    afterTreeSha: null,
    modifiedFiles: [],
    diffStats: emptyDiffStats(),
    diff: "",
    diffTruncated: false,
    summary: "",
    reasoning: null,
    model: null,
    provider: null,
    modelFallback: false,
    warning: null,
    toolEvents: [],
    tokens: null,
    durationMs: null,
    exitCode: null,
    error: null,
    timedOut: false,
    securityViolation: false,
    violations: [],
    pendingWrites: [],
    changesKept: false,
    turns: 0,
    verifyExitCode: null,
    verifyTimedOut: false,
    verification: null,
    sessionRotated: false,
    abortedFallback: false,
    cancelled: false,
    message: "",
  };

  let runLog: RunLog | null = null;
  let reasoningWarned = false;
  let startLogged = false;
  let clampProbeStarted = false;
  const warnOnClampedReasoning = (info: SessionAfterRun | null): void => {
    if (reasoningWarned) return;
    // A resumed session reports the level it was created with: comparing the caller's default
    // against its wire level warns about a clamp nobody asked for.
    const requested = info?.reasoningEffort ?? options.reasoning ?? DEFAULT_REASONING;
    const line = clampedReasoningWarning(requested, {
      model: info?.model ?? options.model ?? DEFAULT_MODEL,
      provider: info?.provider,
      reasoningEffortWire: info?.reasoningEffortWire,
    });
    if (!line) return;
    reasoningWarned = true;
    result.warning = result.warning ? `${result.warning} ${line}` : line;
    runLog?.write([`[Hermes:Warn] ${line}`]);
  };
  const runPipeline = async (): Promise<DispatchResult> => {
    const before = snapshotPendingIds();
    // Turn 1's prompt: the caller's task plus the boundary, and the workspace delta when a previous
    // turn of the same conversation left changes behind.
    let promptText = injectWorkerBoundary(options.prompt, {
      readOnly: options.readOnly,
      allowedPaths: options.allowedPaths,
    });
    let turnSessionName = sessionName;
    let sessionId = resumeTarget;
    let afterTreeSha = baselineTreeSha;

    try {
      if (sessionId && previousAfterTreeSha && previousAfterTreeSha !== baselineTreeSha) {
        const delta = workspaceDeltaPrompt(
          await gitDiffNames(repoRoot, [], previousAfterTreeSha, baselineTreeSha).catch(() => []),
        );
        if (delta) promptText = `${delta}\n\n${promptText}`;
      }

      runLog = openRunLog(runLogPath(runId));

      // The last turn's verdict: a verification retry only helps when the turn itself ran.
      let turnFailed = false;
      /** True once a verifyCommand actually spawned; a null exit code with this set did not pass. */
      let verificationRan = false;
      /** A process that never started has no exit code, so its failure is named separately. */
      let spawnFailure: string | null = null;
      const trimmedRequestedModel = options.model?.trim() || null;
      const allToolEvents: ToolEvent[] = [];
      let accumulatedTokens: Record<string, unknown> | null = null;
      let totalDurationMs = 0;
      let hasDuration = false;
      let totalCostUsd: number | null = null;
      let sawUsageReport = false;
      let lastUsageReport: UsageReport | null = null;
      let fallbackUsageReport: UsageReport | null = null;
      let anyTurnFallback = false;
      /** One verdict at every point a cancel is noticed: the canceller owns the revert, not this loop. */
      const cancelled = (): DispatchResult => {
        result.cancelled = true;
        result.success = false;
        result.changesKept = false;
        result.message = "Cancelled while executing: the child was killed and the checkout was reverted.";
        return result;
      };

      for (;;) {
        // Checked before every spawn: a turn started after a cancel writes into a checkout the
        // canceller is reverting, and its pid never reaches a record that is already terminal.
        if (isRunCancelled(runId)) return cancelled();
        result.turns += 1;
        if (sessionId) {
          const info = await sessionProbe(sessionId, repoRoot).catch(() => null);
          warnOnClampedReasoning(info);
          if (info && info.compactionCount >= maxCompacts) {
            // The session's own context is the budget: rotate before it is spent entirely, and hand
            // the fresh session what the old one cannot carry across.
            const handoff = priorSessionHandoffPrompt({
              previousSessionId: sessionId,
              compactionCount: info.compactionCount,
              summary: info.compactionSummary ?? info.lastAssistantSummary,
              modifiedFiles: await gitDiffNames(repoRoot, [], initialTreeSha, afterTreeSha).catch(() => []),
            });
            promptText = `${handoff}\n\n${promptText}`;
            turnSessionName = rotatedSessionName(sessionName, result.turns);
            sessionId = null;
            result.sessionRotated = true;
          } else if (info?.tipSessionId) {
            // A compaction advances the session the next turn must continue from.
            sessionId = info.tipSessionId;
          }
        }

        await fsp.writeFile(promptFile, promptText, { encoding: "utf8", mode: 0o600 });
        // Each turn writes its own ledger: one left from the previous turn would be read as this
        // turn's attribution and as proof it finished rather than detached.
        await fsp.rm(usageFile, { force: true }).catch(() => undefined);
        // The session probe above awaited the store: a cancel that arrived during it has already
        // reverted the checkout, so the turn must not spawn into it.
        if (isRunCancelled(runId)) return cancelled();
        const turnIsResumed = Boolean(sessionId);
        const args = buildChatArgs({
          promptFile,
          repoRoot,
          // A create must never resolve to an existing session by title; a resume ignores the name.
          sessionName: sessionId ? turnSessionName : uniqueSessionTitle(turnSessionName, runId),
          provider: configuredProvider,
          model: options.model,
          reasoning: options.reasoning,
          skills: options.skills,
          usageFile,
          resumeSessionId: sessionId ?? undefined,
        });

        const execution = await execHermes({
          args,
          cwd: repoRoot,
          timeoutSeconds,
          repoRoot,
          env: runEnv,
          onSessionId: (reported) => {
            live.sessionId = reported;
            result.sessionId = reported;
            // Published mid-run so a waiter can name the session while it is still going.
            void publish({ ...runningState(), sessionId: reported });
            if (!startLogged) {
              startLogged = true;
              runLog?.write([
                `[Hermes:Start] model=${trimmedRequestedModel ?? DEFAULT_MODEL} ` +
                  `reasoning=${options.reasoning?.trim() || DEFAULT_REASONING} session=${reported}`,
              ]);
            }
            if (!clampProbeStarted) {
              clampProbeStarted = true;
              void sessionProbe(reported, repoRoot)
                .then((info) => warnOnClampedReasoning(info))
                .catch(() => undefined);
            }
          },
          onChildPid: (pid) => void publishChildPid(pid),
          log: runLog,
        });

        // Turn 1 is the only turn whose fallback verdict is a hard failure, so it is never lost.
        result.abortedFallback = result.abortedFallback || execution.abortedFallback;
        sessionId = execution.state.sessionId ?? sessionId;
        // The child is gone, so the handle must not outlive it: a cancel reading a dead pid after the
        // OS recycled it would kill a process this run never started.
        await publishChildPid(null);
        if (isRunCancelled(runId)) return cancelled();

        const turnUsage = readUsageReport(usageFile);
        if (turnUsage) {
          sawUsageReport = true;
          lastUsageReport = turnUsage;
          if (turnUsage.costUsd !== null) {
            totalCostUsd = (totalCostUsd ?? 0) + turnUsage.costUsd;
          }
        }
        allToolEvents.push(...execution.state.toolEvents);
        const turnTokens = turnUsage?.tokens
          ? { ...(execution.state.tokens ?? {}), ...turnUsage.tokens }
          : execution.state.tokens;
        accumulatedTokens = mergeTurnTokens(accumulatedTokens, turnTokens);
        if (typeof execution.state.durationMs === "number" && Number.isFinite(execution.state.durationMs)) {
          totalDurationMs += execution.state.durationMs;
          hasDuration = true;
        }

        turnFailed = runFailure(execution).failed;
        result.timedOut = execution.timedOut;
        result.exitCode = runFailure(execution).exitCode;
        result.summary = execution.state.text;
        result.toolEvents = allToolEvents;
        result.tokens = accumulatedTokens;
        result.durationMs = hasDuration ? totalDurationMs : null;
        result.error = execution.state.error ?? execution.spawnError;
        spawnFailure = execution.spawnError;

        // Captured for every turn: a rollback after a failed verification must undo that turn too.
        afterTreeSha = (await captureWorkingTreeSnapshot(repoRoot)).treeSha;
        result.afterTreeSha = afterTreeSha;

        // If a fresh turn's ledger already proves a fallback model answered, stop the verify loop
        // immediately rather than deleting its ledger on the next turn.
        if (
          !turnIsResumed &&
          turnUsage !== null &&
          turnUsage.model !== null &&
          !sameModelId(turnUsage.model, trimmedRequestedModel ?? DEFAULT_MODEL)
        ) {
          anyTurnFallback = true;
          fallbackUsageReport = turnUsage;
          break;
        }

        // Detect early CLI client detach: `hermes.exe` exited without emitting a terminal `result`
        // frame while the Gateway session or delegated subagents may still be running. Skip
        // verifyCommand so we never run builds/tests mid-write or mask the detach behind a verify error.
        if (!execution.timedOut && !execution.abortedFallback && !execution.spawnError && !execution.state.resultSeen) {
          const probeNow = sessionId ? await sessionProbe(sessionId, repoRoot).catch(() => null) : null;
          const liveSubagents = Math.max(probeNow?.activeSubagents ?? 0, execution.state.delegations.size);
          if (liveSubagents > 0 || (turnUsage === null && execution.state.toolEvents.length > 0 && !execution.state.isError)) {
            result.detached = true;
            result.activeSubagents = liveSubagents;
            turnFailed = true;
            const label = sessionId ?? "unknown";
            const notice =
              liveSubagents > 0
                ? `CLI client detached early without a final result while ${liveSubagents} subagent(s) are still active in Gateway session ${label}. Do NOT re-dispatch until the session finishes in Hermes.`
                : `CLI client detached early without a final result or usage ledger (Gateway session ${label} may still be running). Do NOT re-dispatch until you confirm the session is idle.`;
            result.warning = result.warning ?? notice;
            result.message = notice;
            break;
          }
        }

        // A turn that was killed has nothing to verify, and a 15-minute build after a 30-minute
        // timeout is not the caller's time to spend.
        if (!options.verifyCommand || result.timedOut || result.abortedFallback) break;
        if (isRunCancelled(runId)) return cancelled();
        // The verification holds the checkout for minutes and is spawned here, so it is published
        // like a turn: otherwise a cancel has no handle on the one process that is still writing.
        const verification = await runVerifyCommand(
          options.verifyCommand,
          repoRoot,
          runEnv,
          (pid) => void publishChildPid(pid),
        );
        await publishChildPid(null);
        if (isRunCancelled(runId)) return cancelled();
        result.verifyExitCode = verification.code;
        result.verifyTimedOut = verification.timedOut;
        const verifySummaryRaw = verification.output.trim();
        const verifySummary =
          verifySummaryRaw.length > 1_000 ? verifySummaryRaw.slice(-1_000) : verifySummaryRaw;
        result.verification = {
          command: options.verifyCommand,
          exitCode: verification.code,
          timedOut: verification.timedOut,
          passed: verification.code === 0 && !verification.timedOut,
          turns: result.turns,
          ...(verifySummary ? { summary: verifySummary } : {}),
        };
        verificationRan = true;
        if (verification.code === 0) break;
        // A verification the clock killed is terminal: another turn would spend the same timeout
        // again, and its output is the timeout notice rather than a reproduction.
        if (verification.timedOut) {
          result.message = `Verification \`${options.verifyCommand}\` timed out after ${result.turns} turn(s).`;
          break;
        }
        // Resuming a session that just failed to produce anything would only repeat the failure.
        if (result.turns >= maxTurns || !sessionId || turnFailed) {
          result.message = `Verification \`${options.verifyCommand}\` exited ${verification.code ?? "unknown"} after ${result.turns} turn(s).`;
          break;
        }
        promptText = verificationRetryPrompt({
          command: options.verifyCommand,
          exitCode: verification.code,
          output: verification.output,
          turn: result.turns,
          maxTurns,
        });
      }

      // A verification that ran and never exited 0 fails the dispatch even when every turn exited 0:
      // the caller asked for the command to hold, and a signal kill or spawn error reports no code.
      const verificationFailed =
        verificationRan && (result.verifyTimedOut || result.verifyExitCode !== 0);
      const failed = turnFailed || verificationFailed;

      result.sessionId = sessionId;
      if (!result.message) {
        if (result.timedOut) result.message = `Hermes produced no output for ${timeoutSeconds}s and was killed.`;
        else if (spawnFailure) result.message = `Hermes could not be started: ${spawnFailure}.`;
        else if (failed) result.message = `Hermes exited ${result.exitCode ?? "unknown"}${result.error ? `: ${result.error}` : ""}.`;
      }

      // Read before the hook check: either violation ends the run, and the secrets the run created
      // are part of what the revert has to undo whatever stopped it.
      const statusAfter = await statusEntries(repoRoot);
      const writtenDuringRun = statusAfter.filter((entry) => !statusBefore.has(entry));
      // A blocked path is absent from both trees: only a file that was actually on disk before the
      // run is the caller's. A tracked blocked path deleted in the checkout beforehand is therefore
      // not "existing", so a copy the run writes is deleted by the revert instead of kept.
      const existedBefore = new Set(blockedBefore.keys());
      // A blocked path the run rewrote or deleted kept its old listing line (or lost it): the byte
      // comparison is the only evidence, so a difference is reported as a written path by name.
      const listedAsWritten = new Set(statusPaths(writtenDuringRun));
      for (const [posix, before] of blockedBefore) {
        if (listedAsWritten.has(posix)) continue;
        if (pathFingerprint(path.resolve(repoRoot, posix)) !== before) writtenDuringRun.push(` M ${posix}`);
      }
      const blocked = splitBlockedChanges(repoRoot, writtenDuringRun, existedBefore);
      const unrestorable = blocked.unrestorable.length > 0
        ? ` Blocked paths the revert cannot restore: ${blocked.unrestorable.join(", ")}.`
        : "";

      const adminViolations: string[] = [];
      const adminUnrestored: string[] = [];
      let hooksChanged = false;
      if (hooksDir && hooksBefore) {
        if (pathIdentity(hooksDir) !== hooksRootBefore) {
          // The hooks dir was replaced (or created): walking it now would follow the run's link.
          hooksChanged = true;
          adminViolations.push("git hook changed: hooks directory");
          adminUnrestored.push(...restoreHooksRoot(hooksDir, hooksBefore, hooksRootBefore !== null));
        } else {
          // One read of the directory: the same listing decides the violation and what to put back.
          const hooksAfter = snapshotHooks(hooksDir);
          const touched = changedHooks(hooksBefore, hooksAfter);
          if (touched.length > 0) {
            hooksChanged = true;
            adminViolations.push(...touched.map((hook) => `git hook changed: ${hook}`));
            // Restored by hand: `.git` is in neither snapshot, so the tree restore cannot reach it.
            adminUnrestored.push(...restoreHooks(hooksDir, hooksBefore, hooksAfter));
          }
        }
      }
      let configChanged = false;
      if (gitConfigPath && gitConfigBefore) {
        const configAfter = readHookFile(gitConfigPath);
        if (configAfter.signature !== gitConfigBefore.signature) {
          configChanged = true;
          adminViolations.push("git config changed");
          const failure = restoreFile(gitConfigPath, gitConfigBefore, "config");
          if (failure) adminUnrestored.push(failure);
        }
      }
      if (adminViolations.length > 0) {
        result.securityViolation = true;
        result.success = false;
        result.violations = adminViolations;
        const reverted = await revertRun(blocked.created);
        // The checkout no longer holds this session's work, so the binding must go with it.
        await forgetConversation();
        const changed = [
          hooksChanged ? "git hooks changed during the run" : "",
          configChanged ? "git config changed during the run" : "",
        ]
          .filter(Boolean)
          .join(" and ");
        result.message =
          `Security violation: ${changed} - changes reverted${reverted}.` +
          (adminUnrestored.length > 0 ? ` Files that could not be restored: ${adminUnrestored.join(", ")}.` : "") +
          unrestorable;
        return result;
      }

      result.modifiedFiles = await gitDiffNames(repoRoot, [], baselineTreeSha, afterTreeSha);
      result.diffStats = await diffTreeStats(repoRoot, baselineTreeSha, afterTreeSha);
      const violations = secretViolations(
        writtenDuringRun.join("\0"),
        new Set(validateModifiedFiles(result.modifiedFiles, repoRoot).violations),
      );
      const scopeVerdict = validateAllowedPaths(result.modifiedFiles, {
        readOnly: options.readOnly,
        allowedPaths: options.allowedPaths,
      });

      result.diff = await diffTreeSnapshots(repoRoot, baselineTreeSha, afterTreeSha);
      if (result.diff.length > MAX_DIFF_CHARS) {
        result.diff = `${result.diff.slice(0, MAX_DIFF_CHARS)}\n\n[diff truncated at ${MAX_DIFF_CHARS} chars]`;
        result.diffTruncated = true;
      }
      result.violations = violations;

      // The native usage ledger is authoritative for the turn that was billed; the session row is
      // only a fallback because the gateway writes it asynchronously and a settling run can be
      // missing. Both travel through Hermes' own code, never through a second sqlite reader.
      const usage = fallbackUsageReport ?? lastUsageReport ?? readUsageReport(usageFile);
      const sessionRow = result.sessionId ? await readSessionAfterRun(result.sessionId, repoRoot) : null;
      if (sessionRow) result.reasoning = sessionRow.reasoning;
      // A present ledger carries a verdict on cost even when that verdict is "unknown" (null).
      if (sawUsageReport || usage) result.costUsd = totalCostUsd ?? usage?.costUsd ?? null;

      let attributionUnknown = false;
      const attributedModel = usage?.model ?? sessionRow?.model ?? null;
      const attributedProvider = usage?.provider ?? sessionRow?.provider ?? null;
      result.model = attributedModel;
      result.provider = attributedProvider;
      warnOnClampedReasoning(sessionRow);

      const isResumed = Boolean(resumeTarget) && !result.sessionRotated;
      // A resumed session ignores options.model (buildChatArgs omits --model on resume), so compare
      // against the session's own pinned model instead of a caller-supplied override.
      const requestedModel = isResumed
        ? (sessionRow?.model ?? usage?.model ?? DEFAULT_MODEL)
        : (trimmedRequestedModel ?? DEFAULT_MODEL);
      // A fallback is either explicit in the session's routing record, or proven by the ledger
      // naming a model nobody asked for. An absent ledger proves nothing in either direction.
      const fallbackProven =
        anyTurnFallback ||
        sessionRow?.fallbackActive === true ||
        (usage !== null && usage.model !== null && !sameModelId(usage.model, requestedModel));
      result.modelFallback = result.abortedFallback || fallbackProven;

      if (result.modelFallback) {
        const fallbackWarning =
          `Ran on ${attributedModel ?? "unknown"} (${attributedProvider ?? "unknown"}) instead of ${requestedModel}: ` +
          "the requested model was refused by its provider.";
        result.warning = result.warning ? `${fallbackWarning} ${result.warning}` : fallbackWarning;
        result.message = `Dispatch refused: Go allowance exhausted, ran on fallback ${attributedModel ?? "unknown"}. No changes are reviewable.`;
      } else if (usage === null && !sessionRow?.known) {
        attributionUnknown = true;
      }

      if (usage?.failed && usage.failure) result.error = result.error ?? usage.failure;

      if (isRunCancelled(runId)) return cancelled();

      if (result.modelFallback) {
        const reverted = await revertRun(blocked.created);
        result.success = false;
        await forgetConversation();
        result.message = `${result.message} The checkout was reverted${reverted}.`;
        return result;
      }

      // An unprovable attribution is a failure, not a pass: success would claim the pinned model
      // answered when nothing on disk says so.
      const attributionFailed = attributionUnknown && !failed;
      if (attributionFailed) {
        const attributionWarning = result.sessionId
          ? `Could not verify which model answered session ${result.sessionId}: the session row is missing or names no model.`
          : "Could not verify which model answered: Hermes never reported a session id.";
        result.warning = result.warning ? `${attributionWarning} ${result.warning}` : attributionWarning;
        result.message = `Dispatch unverified: ${attributionWarning} No fallback is reported because none can be proven.`;
      }

      if (violations.length > 0) {
        result.securityViolation = true;
        result.success = false;
        const reverted = await revertRun(blocked.created);
        await forgetConversation();
        result.message = `Security violation: ${violations.join(", ")} - changes reverted${reverted}.${unrestorable}`;
        return result;
      }

      if (!scopeVerdict.valid) {
        result.success = false;
        result.violations = scopeVerdict.violations;
        const reverted = await revertRun(blocked.created);
        await forgetConversation();
        result.message = options.readOnly
          ? `Read-only violation: modified ${scopeVerdict.violations.join(", ")} - changes reverted${reverted}.`
          : `Scope violation (outside allowedPaths): ${scopeVerdict.violations.join(", ")} - changes reverted${reverted}.`;
        return result;
      }

      if (isRunCancelled(runId)) return cancelled();

      // The checkout is the only copy of the work: it stays where it is, whatever the verification
      // said, and the caller decides what to do with it.
      await rememberSession(sessionId, afterTreeSha);

      if (result.modifiedFiles.length === 0) {
        result.success = !failed && !attributionFailed;
        result.message = result.message || "No files were modified; the checkout was left as it was.";
        return result;
      }

      result.changesKept = true;
      result.success = !failed && !attributionFailed;
      const metadata = runMetadata(result);
      result.message =
        result.message ||
        `${result.modifiedFiles.length} file(s) changed in ${repoRoot}${metadata.duration}. Revert with ` +
          `hermes_worktree_action action=discard runHandle=${runHandle}.` +
          (baseline.skipped.length > 0 ? ` Skipped from the snapshot: ${baseline.skipped.join(", ")}.` : "") +
          metadata.brackets;
      return result;
    } catch (error) {
      result.success = false;
      result.error = errorMessage(error);
      result.message = `Dispatch failed: ${result.error}`;
      return result;
    } finally {
      // Closed before the state file is published: the wait CLI flushes what is on disk when it
      // sees `completed`, so an unclosed stream would truncate the tail.
      await runLog?.close().catch(() => undefined);
      await fsp.rm(runTempDir, { recursive: true, force: true }).catch(() => undefined);
      try {
        result.pendingWrites = await collectNewPendingWrites(before);
      } catch {
        result.pendingWrites = [];
      }
    }
  };

  /**
   * Nothing is deleted until the run is refused: the checkout is the only copy of its work. A blocked
   * path is in neither snapshot, so the tree cannot take back the secret the run wrote: those paths
   * are deleted by name here, or the "reverted" verdict is a claim the checkout does not support.
   */
  const revertRun = async (secretPaths: string[] = []): Promise<string> => {
    const failures: string[] = [];
    for (const target of secretPaths) {
      try {
        await fsp.rm(target, { recursive: true, force: true });
      } catch (error) {
        failures.push(`${target} could not be deleted (${errorMessage(error)})`);
      }
    }

    const after = result.afterTreeSha;
    if (after) {
      try {
        await restoreWorkingTreeSnapshot(repoRoot, baselineTreeSha, after);
        result.modifiedFiles = [];
        result.diffStats = emptyDiffStats();
        result.diff = "";
        result.diffTruncated = false;
        result.changesKept = false;
        // The checkout is back at the baseline: a later discard must not try to revert an after-tree
        // that no longer describes anything.
        result.afterTreeSha = baselineTreeSha;
      } catch (error) {
        failures.push(`reverting the checkout failed (${errorMessage(error)})`);
      }
    }

    return failures.length > 0 ? ` (and ${failures.join("; ")})` : "";
  };

  /**
   * The binding is what a second dispatch on the same conversation resumes from, so it is written
   * only when the run left its changes in place: a reverted run has no session worth continuing.
   */
  const rememberSession = async (sessionId: string | null, afterTreeSha: string): Promise<void> => {
    if (!conversationId || !sessionId) return;
    const record: ConversationSessionRecord = {
      conversationId,
      repoRoot,
      sessionId,
      initialTreeSha,
      lastAfterTreeSha: afterTreeSha,
      updatedAt: Date.now(),
    };
    await writeConversationSession(record).catch(() => undefined);
  };

  const forgetConversation = async (): Promise<void> => {
    if (!conversationId) return;
    await clearConversationSession(conversationId, repoRoot).catch(() => undefined);
  };

  // State writes go through one queue AND a per-run file lock: a `running` or `childPid` write
  // can never land after a concurrent `cancel` settled the record and resurrect a finished run.
  let stateQueue: Promise<void> = Promise.resolve();
  const publish = (state: RunState): Promise<void> => {
    stateQueue = stateQueue.then(async () => {
      await updateRunState(runId, (current) => {
        // One-way: a cancel settles the record from another process, and a queued `running` write
        // landing afterwards would restore a run a cancel has already reverted.
        if (state.status === "running" && current?.status === "completed") return null;
        return state;
      }).catch(() => undefined);
    });
    return stateQueue;
  };

  /**
   * Every `running` record carries the dispatcher's pid: without it a waiter cannot tell a crashed
   * run from a slow one and hangs until its own deadline. The child pid and session id are added by
   * the callbacks below as soon as the spawn and the first stderr line report them.
   */
  const runningState = (): RunState => ({
    status: "running",
    runId,
    sessionName,
    repoRoot,
    baselineTreeSha,
    initialTreeSha,
    conversationId: conversationId ?? undefined,
    blockedBefore: Object.fromEntries(blockedBefore),
    startedAt,
    workerPid: process.pid,
    childPid: live.childPid ?? undefined,
    sessionId: live.sessionId,
  });

  /**
   * The live child handle: published at every spawn, cleared the moment that child exits. It is
   * written even into a record another process has already settled, because a cancel can only kill a
   * process it can find; the status and the result of that record are never touched here.
   */
  const publishChildPid = (pid: number | null): Promise<void> => {
    live.childPid = pid;
    // A cancel can land between the pipeline's pre-spawn check and this callback: the record is
    // already terminal, so the child that just started must not run against a reverted checkout.
    if (pid !== null && isRunCancelled(runId)) killProcessTree(pid);
    stateQueue = stateQueue.then(async () => {
      await updateRunState(runId, (current) => {
        if (!current) return null;
        return { ...current, childPid: pid ?? undefined };
      }).catch(() => undefined);
    });
    return stateQueue;
  };

  // Publish the initial running record and release the repo reservation BEFORE starting the
  // pipeline so childPid/sessionId callbacks always find the record on disk.
  await publish(runningState());
  await releaseReservation();

  const completion: Promise<DispatchResult> = (async () => {
    const settled = await runPipeline().catch(
      // runPipeline already converts its own throws, so this only guards the wrapper itself.
      (error: unknown): DispatchResult => ({
        ...result,
        status: "completed",
        success: false,
        error: errorMessage(error),
        message: `Dispatch failed: ${errorMessage(error)}`,
      }),
    );
    // The run's changes are already in the checkout, so `includeDiff` is the only choice left: the
    // diff body is a review aid, not a delivery mechanism.
    if (options.includeDiff === false) {
      settled.diff = "";
      settled.diffTruncated = false;
      settled.diffOmitted = true;
    }
    settled.status = "completed";
    // A cancelled run already has its terminal record, and the waiter that wrote it owns it: writing
    // again would replace a file the waiter has just consumed. Anything else still settles the run,
    // because a record left at `running` keeps a waiter polling a process that has already finished.
    if (!isRunCancelled(runId)) {
      await publish({
        ...runningState(),
        status: "completed",
        result: settled,
      });
    }
    return settled;
  })();

  const raced = await raceFastWait(completion, fastWaitSeconds);
  if (raced.done) {
    // Keep the run record when changes landed in the checkout (for action=discard) or when the run
    // was cancelled (so cancel retry and isRunCancelled still see the terminal record).
    if (!raced.value.changesKept && !raced.value.cancelled) {
      await clearRunState(runId).catch(() => undefined);
    }
    return raced.value;
  }

  const waitScript = waitCommandFor(runId);
  return {
    status: "running",
    success: true,
    runId,
    sessionId: live.sessionId,
    sessionName,
    project,
    repoRoot,
    runHandle,
    baselineTreeSha,
    waitCommand: waitScript,
    message:
      `Hermes is still running after ${fastWaitSeconds}s. Execute waitCommand as a background ` +
      "command to receive a completion callback when the run finishes.",
  };
};

/** The tree a run left behind, when it recorded one: the scope of everything a discard reverts. */
const recordedAfterTree = (state: RunState | null): string | null => {
  const result = state?.result;
  if (!result || typeof result !== "object") return null;
  const after = (result as { afterTreeSha?: unknown }).afterTreeSha;
  return typeof after === "string" && after ? after : null;
};

export interface WorktreeRunSummary {
  runId: string;
  runHandle: string;
  status: RunStateClassification;
  abandoned: boolean;
  sessionId: string | null;
  sessionName: string;
  startedAt: number;
  changesKept: boolean;
  diffStats?: {
    totals: DiffStats["totals"];
  };
  verification?: {
    passed: boolean;
  };
  waitCommand?: string;
}

const summarizeListedRun = (entry: {
  state: RunState;
  status: RunStateClassification;
  abandoned: boolean;
}): WorktreeRunSummary => {
  const { state, status, abandoned } = entry;
  const recordedResult =
    state.result && typeof state.result === "object"
      ? (state.result as Record<string, unknown>)
      : null;

  const sessionId =
    typeof state.sessionId === "string" && state.sessionId
      ? state.sessionId
      : typeof recordedResult?.sessionId === "string" && recordedResult.sessionId
        ? recordedResult.sessionId
        : null;

  const summary: WorktreeRunSummary = {
    runId: state.runId,
    runHandle: `agy-${state.runId}`,
    status,
    abandoned,
    sessionId,
    sessionName: typeof state.sessionName === "string" ? state.sessionName : "",
    startedAt: typeof state.startedAt === "number" && Number.isFinite(state.startedAt) ? state.startedAt : 0,
    changesKept: recordedResult?.changesKept === true,
  };

  const recordedDiffStats =
    recordedResult?.diffStats && typeof recordedResult.diffStats === "object"
      ? (recordedResult.diffStats as Partial<DiffStats>)
      : null;
  const totals = recordedDiffStats?.totals;
  if (
    totals &&
    typeof totals === "object" &&
    typeof totals.files === "number" &&
    typeof totals.added === "number" &&
    typeof totals.removed === "number"
  ) {
    summary.diffStats = {
      totals: {
        files: totals.files,
        added: totals.added,
        removed: totals.removed,
      },
    };
  }

  const verification =
    recordedResult?.verification && typeof recordedResult.verification === "object"
      ? (recordedResult.verification as Partial<VerificationReceipt>)
      : null;
  if (verification && typeof verification.passed === "boolean") {
    summary.verification = { passed: verification.passed };
  }

  if (status === "running") {
    summary.waitCommand = waitCommandFor(state.runId);
  }

  return summary;
};

/**
 * List discovers recorded runs for the repository; inspect performs a read-only check of a run's
 * kept or active state; discard reverts the checkout to the tree the run started from; cancel
 * stops a live run and does the same.
 */
export const manageWorktree = async (options: {
  action: "list" | "discard" | "cancel" | "inspect";
  cwd: string;
  /** The run handle hermes_dispatch reported (`agy-<runId>`). Optional for `list`. */
  runHandle?: string;
  /** Whether `list` includes completed and cancelled runs (default true). */
  includeCompleted?: boolean;
  /** The run that is itself calling this after finishing; its state file still says `running`. */
  activeRunId?: string;
  /** For inspect: include the isolated `baselineTreeSha..afterTreeSha` patch. */
  includeDiff?: boolean;
  /** Optional repo-relative literal paths to scope `inspect` diff or `discard` revert. */
  paths?: string[];
}): Promise<{
  success: boolean;
  message: string;
  reverted?: string[];
  runId?: string;
  status?: RunState["status"] | null;
  repoRoot?: string;
  baselineTreeSha?: string | null;
  afterTreeSha?: string | null;
  diffStats?: DiffStats;
  diff?: string;
  diffTruncated?: boolean;
  summary?: string | null;
  verification?: VerificationReceipt | null;
  changesKept?: boolean;
  runs?: WorktreeRunSummary[];
}> => {
  if (options.action === "list") {
    const topLevel = await runGit(options.cwd, ["rev-parse", "--show-toplevel"]);
    if (!topLevel.ok) {
      return {
        success: false,
        message: `${options.cwd} is not a git repository: ${(topLevel.stderr || topLevel.stdout).trim()}`,
      };
    }
    const repoRoot = path.resolve(topLevel.stdout.trim());
    const runs = listRunStates({
      repoRoot,
      includeCompleted: options.includeCompleted,
    }).map(summarizeListedRun);
    return {
      success: true,
      repoRoot,
      runs,
      message:
        runs.length === 0
          ? `No runs found in ${repoRoot}.`
          : `Found ${runs.length} run(s) in ${repoRoot}.`,
    };
  }

  const handle = (options.runHandle ?? "").trim();
  const match = handle.match(/^agy-([A-Za-z0-9_-]+)$/);
  const fallbackRunId =
    options.action === "inspect" && !handle && options.activeRunId && RUN_ID_PATTERN.test(options.activeRunId)
      ? options.activeRunId
      : null;
  // Anything that is not a run handle is a user branch: reverting the checkout for it would destroy
  // work this bridge never made.
  if (!match && !fallbackRunId) {
    return {
      success: false,
      message:
        `Refusing to touch '${handle}': expected the run handle hermes_dispatch reported ` +
        "(agy-<runId>).",
    };
  }

  const runId = match ? match[1] : (fallbackRunId as string);
  const activeRun = readRunState(runId);

  // Resolve and verify the target repository BEFORE cancelling, inspecting, or mutating anything.
  const topLevel = await runGit(options.cwd, ["rev-parse", "--show-toplevel"]);
  if (!topLevel.ok) {
    return {
      success: false,
      message: `${options.cwd} is not a git repository: ${(topLevel.stderr || topLevel.stdout).trim()}`,
    };
  }
  const repoRoot = path.resolve(topLevel.stdout.trim());

  if (activeRun?.repoRoot && !samePath(activeRun.repoRoot, repoRoot)) {
    return {
      success: false,
      message: `Refusing to ${options.action} '${handle || runId}': run '${runId}' belongs to ${activeRun.repoRoot}, not ${repoRoot}.`,
    };
  }

  const scope = normalizeScopePaths(repoRoot, options.paths);
  if (options.action === "cancel" && scope.scoped) {
    return {
      success: false,
      message: "Refusing to cancel with paths: cancel always reverts the entire run.",
    };
  }
  if (scope.scoped && scope.invalid !== undefined) {
    return {
      success: false,
      message: `Refusing to ${options.action} invalid path '${scope.invalid}': paths must stay inside ${repoRoot}.`,
    };
  }
  if (options.action === "discard" && scope.scoped && scope.paths.length === 0) {
    return {
      success: false,
      message:
        "Refusing to discard with an empty paths list: pass at least one path or omit paths to discard the entire run.",
    };
  }
  const scopedPaths = scope.scoped ? scope.paths : undefined;

  if (options.action === "inspect") {
    if (!activeRun) {
      return {
        success: false,
        runId,
        status: null,
        repoRoot,
        baselineTreeSha: null,
        afterTreeSha: null,
        diffStats: emptyDiffStats(),
        summary: null,
        verification: null,
        changesKept: false,
        message: `No run record found for '${runId}' under ${repoRoot}.`,
      };
    }
    const recordedResult =
      activeRun.result && typeof activeRun.result === "object"
        ? (activeRun.result as Record<string, unknown>)
        : null;
    const baselineTreeSha = activeRun.baselineTreeSha ?? null;
    const afterTreeSha = recordedAfterTree(activeRun);
    const recordedDiffStats =
      recordedResult?.diffStats && typeof recordedResult.diffStats === "object"
        ? (recordedResult.diffStats as DiffStats)
        : null;
    const diffStats =
      recordedDiffStats ??
      (baselineTreeSha && afterTreeSha
        ? await diffTreeStats(repoRoot, baselineTreeSha, afterTreeSha)
        : emptyDiffStats());
    const summary = typeof recordedResult?.summary === "string" ? recordedResult.summary : null;
    const verification =
      recordedResult?.verification && typeof recordedResult.verification === "object"
        ? (recordedResult.verification as VerificationReceipt)
        : null;
    const changesKept = recordedResult?.changesKept === true;
    let diff: string | undefined;
    let diffTruncated: boolean | undefined;
    if (options.includeDiff) {
      let rawDiff =
        baselineTreeSha && afterTreeSha
          ? await diffTreeSnapshots(repoRoot, baselineTreeSha, afterTreeSha, scopedPaths)
          : "";
      diffTruncated = false;
      if (rawDiff.length > MAX_DIFF_CHARS) {
        rawDiff = `${rawDiff.slice(0, MAX_DIFF_CHARS)}\n\n[diff truncated at ${MAX_DIFF_CHARS} chars]`;
        diffTruncated = true;
      }
      diff = rawDiff;
    }
    const verifyNote = verification
      ? ` Verification: ${verification.timedOut ? "timed out" : verification.passed ? "passed" : "failed"}.`
      : "";
    return {
      success: true,
      runId,
      status: activeRun.status,
      repoRoot: activeRun.repoRoot ? path.resolve(activeRun.repoRoot) : repoRoot,
      baselineTreeSha,
      afterTreeSha,
      diffStats,
      ...(options.includeDiff ? { diff, diffTruncated } : {}),
      summary,
      verification,
      changesKept,
      message:
        `Run '${runId}' is ${activeRun.status} in ${repoRoot}: ` +
        `${diffStats.totals.files} file(s) (+${diffStats.totals.added} / -${diffStats.totals.removed}).` +
        verifyNote,
    };
  }

  // Cancel is the only action allowed to interrupt a live run: it kills the tree and settles the run
  // record, interrupts the Gateway turn, and the revert below is what puts the checkout back.
  let killedChildren = 0;
  let cancelSessionId: string | null = null;
  let cancelInterrupt: InterruptSessionResult | null = null;
  if (options.action === "cancel") {
    // Published before the kill, never after: the pipeline notices its own cancellation by reading
    // this record when the child's close event lands, and a record written afterwards would arrive
    // too late to stop it from spawning the next turn.
    if (activeRun) {
      // Lock the per-run record so a concurrent publishChildPid cannot clobber the terminal
      // cancelled state, while preserving any childPid the pipeline just published.
      await updateRunState(runId, (current) => {
        const settled = current ?? activeRun;
        cancelSessionId = typeof settled.sessionId === "string" && settled.sessionId ? settled.sessionId : null;
        return {
          ...settled,
          status: "completed",
          result: {
            success: false,
            cancelled: true,
            message: "Cancelled: the run's process tree was stopped.",
            timedOut: false,
          },
        };
      }).catch(() => undefined);
    }

    // Only the children are killed. `workerPid` is this very bridge process, whose own liveness the
    // record reports: signalling it would take the MCP server down with the run.
    const quiesced = await quiesceRunChildren(runId);
    killedChildren = quiesced.killed;
    if (!quiesced.quiet) {
      // Reverting now would race the process that is still writing: the caller would be told the
      // checkout was restored while the run kept editing it.
      return {
        success: false,
        message:
          `Cancelled run '${runId}' but its process tree did not stop within ${CANCEL_QUIESCE_MS}ms; ` +
          "the checkout was left untouched. Retry the cancel once the run's child has exited.",
      };
    }

    // Killing the CLI client does not stop the Gateway turn it started: the gateway keeps editing
    // the checkout in-process. Interrupt it and wait for it to go idle before reverting.
    if (cancelSessionId) {
      cancelInterrupt = await interruptHermesSession(cancelSessionId);
      if (!cancelInterrupt.idle) {
        return {
          success: false,
          message:
            `Cancelled the local process tree for run '${runId}' but Gateway session ${cancelSessionId} ` +
            `did not go idle (${cancelInterrupt.reason || "still running"}); the checkout was left untouched. ` +
            "Retry the cancel once the session is idle.",
        };
      }
    }
  }

  // Refuse to touch a checkout a run is actively editing. A run that is applying its own result
  // names itself here: it cannot be mid-execution by definition. A record whose worker pid no longer
  // answers is not editing anything either, and refusing it would strand the run's work forever.
  if (
    options.action !== "cancel" &&
    activeRun &&
    activeRun.status === "running" &&
    !isRunAbandoned(activeRun) &&
    options.activeRunId !== runId
  ) {
    return {
      success: false,
      message:
        `Refusing to ${options.action} '${handle}': Hermes run '${runId}' is still actively ` +
        "executing. Wait for the run to finish, or cancel it.",
    };
  }

  const baselineTreeSha = activeRun?.baselineTreeSha ?? null;
  if (baselineTreeSha) {
    // A completed run recorded the tree it ended on; a cancelled or crashed one has only what is on
    // disk now, and that is exactly what the revert has to remove. The child is reaped before the
    // snapshot: a process still writing would land its last edits after the tree was captured.
    if (typeof activeRun?.childPid === "number") await stopChildProcess(activeRun.childPid);
    const afterTreeSha = recordedAfterTree(activeRun) ?? (await captureWorkingTreeSnapshot(repoRoot)).treeSha;

    let restored: { restored: string[]; deleted: string[] };
    let reverted: string[];
    let blockedUnrestorable: string[] = [];
    try {
      restored = await restoreWorkingTreeSnapshot(repoRoot, baselineTreeSha, afterTreeSha, scopedPaths);
      reverted = [...restored.deleted, ...restored.restored];
      const swept = await sweepCreatedBlockedPaths(repoRoot, activeRun?.blockedBefore, scopedPaths);
      reverted.push(...swept.deleted);
      blockedUnrestorable = swept.unrestorable;
    } catch (error) {
      return {
        success: false,
        message: `Could not revert run '${runId}' in ${repoRoot}: ${errorMessage(error)}`,
      };
    }

    const blockedNote = blockedUnrestorable.length > 0
      ? ` Blocked paths the revert could not restore: ${blockedUnrestorable.join(", ")}.`
      : "";

    if (options.action === "discard" && scopedPaths !== undefined) {
      let nextAfterTreeSha = afterTreeSha;
      if (restored.deleted.length > 0 || restored.restored.length > 0) {
        try {
          nextAfterTreeSha = await resetTreeSnapshotPaths(
            repoRoot,
            afterTreeSha,
            baselineTreeSha,
            [...restored.deleted, ...restored.restored],
          );
        } catch (error) {
          return {
            success: false,
            reverted,
            message: `Reverted ${reverted.length} file(s) for run '${runId}', but could not refresh snapshot state: ${errorMessage(error)}`,
          };
        }
      }
      const nextDiffStats = await diffTreeStats(repoRoot, baselineTreeSha, nextAfterTreeSha);
      const hasRemainingChanges = nextAfterTreeSha !== baselineTreeSha;

      if (hasRemainingChanges) {
        await updateRunState(runId, (current) => {
          const latest = current ?? activeRun;
          if (!latest) return null;
          const prevResult =
            latest.result && typeof latest.result === "object"
              ? { ...(latest.result as Record<string, unknown>) }
              : {};
          delete prevResult.diff;
          delete prevResult.diffTruncated;
          return {
            ...latest,
            result: {
              ...prevResult,
              afterTreeSha: nextAfterTreeSha,
              diffStats: nextDiffStats,
              modifiedFiles: nextDiffStats.files.map((file) => file.path),
            },
          };
        }).catch(() => undefined);
        return {
          success: true,
          runId,
          reverted,
          baselineTreeSha,
          afterTreeSha: nextAfterTreeSha,
          diffStats: nextDiffStats,
          changesKept: true,
          message:
            (reverted.length === 0
              ? `No matching changes to discard in run '${runId}': ${nextDiffStats.totals.files} file(s) remain.`
              : `Partially discarded run '${runId}': reverted ${reverted.length} file(s) in ${repoRoot}; ${nextDiffStats.totals.files} file(s) remain.`) +
            blockedNote,
        };
      }

      if (activeRun?.conversationId) {
        await clearConversationSession(activeRun.conversationId, repoRoot).catch(() => undefined);
      }
      await clearRunState(runId).catch(() => undefined);
      return {
        success: true,
        runId,
        reverted,
        baselineTreeSha,
        afterTreeSha: baselineTreeSha,
        diffStats: nextDiffStats,
        changesKept: false,
        message:
          (reverted.length === 0
            ? `Discarded run '${runId}'; ${repoRoot} already matched the tree the run started from.`
            : `Discarded run '${runId}': reverted ${reverted.length} file(s) in ${repoRoot}.`) +
          blockedNote,
      };
    }

    // The remembered session describes a checkout that no longer holds its work: drop the binding so
    // the next dispatch starts from what is actually there.
    if (activeRun?.conversationId) {
      await clearConversationSession(activeRun.conversationId, repoRoot).catch(() => undefined);
    }
    if (options.action === "cancel") {
      // Keep the settled cancelled record so isRunCancelled() still sees it, while pinning
      // afterTreeSha to baselineTreeSha so a repeat cancel cannot snapshot/wipe later user edits.
      await updateRunState(runId, (current) => {
        const latest = current ?? activeRun;
        if (!latest) return null;
        const prevResult =
          latest.result && typeof latest.result === "object" ? (latest.result as Record<string, unknown>) : {};
        return {
          ...latest,
          status: "completed",
          result: { ...prevResult, cancelled: true, afterTreeSha: baselineTreeSha },
        };
      }).catch(() => undefined);
    } else {
      await clearRunState(runId).catch(() => undefined);
    }

    const verb = options.action === "cancel" ? "Cancelled" : "Discarded";
    // What was killed is part of the verdict: a cancel that found nothing is a different answer.
    const killed = options.action === "cancel" && killedChildren > 0
      ? ` Killed ${killedChildren} child process tree(s).`
      : "";
    const interrupted = cancelInterrupt?.interrupted ? ` Interrupted Gateway session ${cancelSessionId}.` : "";
    return {
      success: true,
      reverted,
      message:
        (reverted.length === 0
          ? `${verb} run '${runId}'; ${repoRoot} already matched the tree the run started from.`
          : `${verb} run '${runId}': reverted ${reverted.length} file(s) in ${repoRoot}.`) +
        killed +
        interrupted +
        blockedNote,
    };
  }

  return {
    // A cancel that killed a live run has already achieved its purpose; a missing snapshot is only
    // a failure when the caller expected one to be there to act on.
    success: options.action === "cancel",
    message:
      options.action === "cancel"
        ? `Cancelled run '${runId}'; it had no checkout under ${repoRoot} to revert.`
        : `No run record for '${runId}' under ${repoRoot} recorded a snapshot to revert.`,
  };
};

export interface SessionSummaryRow {
  id: string;
  title: string | null;
  model: string | null;
  started_at: number;
  message_count: number;
  tool_call_count: number;
  cwd: string | null;
}

/**
 * The session listing, read through Hermes' own Python: the schema, the LIKE escaping and the
 * case-insensitivity of a path are all Hermes' business, and a second sqlite reader here would
 * silently break on the next migration. An absent store is an empty listing, never a created one.
 */
export const listHermesSessions = async (
  options: { cwd?: string; limit?: number } = {},
): Promise<SessionSummaryRow[]> => {
  const dbPath = stateDbPath();
  // Asking the bridge would let its gateway fallback answer for a store that does not exist, and any
  // read-write handle would leave an empty `state.db` behind for every later reader.
  if (!fs.existsSync(dbPath)) return [];
  const limit = Math.min(Math.max(options.limit ?? 25, 1), 200);
  try {
    const result = await runBridge<{ sessions?: unknown }>(
      { op: "sessions_list", cwd: options.cwd, limit },
      { timeoutMs: 60_000 },
    );
    return Array.isArray(result?.sessions) ? (result.sessions as SessionSummaryRow[]) : [];
  } catch (error) {
    // A locked or corrupt store is the caller's to act on, and a bare sqlite error is not: name it.
    throw new Error(`Could not read Hermes sessions from ${dbPath}: ${errorMessage(error)}`);
  }
};
