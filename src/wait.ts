#!/usr/bin/env node
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import {
  RUN_ID_PATTERN,
  clearRunState,
  formatDispatchSentinel,
  formatFailedSentinel,
  isRunAbandoned,
  readRunState,
  runLogPath,
  runStatePath,
  type RunState,
} from "./run-registry.js";

const POLL_MS = 500;
const MAX_WAIT_MS = 2 * 60 * 60 * 1000;
/** A pending-write queue is a work backlog, not a report: cap the listing so the answer stays scannable. */
const MAX_PENDING_LINES = 10;
/** U+00B7 between token segments: the row stays one line so a caller can parse it as one field. */
const DOT = "\u00b7";
const PROBE_TIMEOUT_MS = 600;
/** Hard ceiling on the quota wait: the report is the product, the pool is decoration. */
const PROBE_BUDGET_MS = 700;
/** The dispatcher publishes the record before it hands out waitCommand, so an absent one is a dead run. */
const DEFAULT_MISSING_RECORD_GRACE_MS = 3_000;
/** How long the tail may stay silent before the wait CLI says the run is still alive. */
const DEFAULT_HEARTBEAT_MS = 30_000;

export const missingRecordGraceMs = (
  value: string | undefined = process.env.HERMES_WAIT_MISSING_GRACE_MS,
): number => {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return DEFAULT_MISSING_RECORD_GRACE_MS;
  const raw = Number(trimmed);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_MISSING_RECORD_GRACE_MS;
};

const heartbeatInterval = (): number => {
  const raw = Number(process.env.HERMES_WAIT_HEARTBEAT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_HEARTBEAT_MS;
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Live tail of the run log. Position is tracked in bytes and decoded through a StringDecoder so a
 * read boundary that lands mid-codepoint emits nothing rather than half a character.
 */
export class LogTail {
  private offset = 0;
  private readonly decoder = new StringDecoder("utf8");
  private handle: number | null = null;
  private out: NodeJS.WriteStream | null = null;

  constructor(private readonly file: string) {}

  /** Bytes consumed so far: the wait CLI uses growth to decide a silence heartbeat is due. */
  get bytesRead(): number {
    return this.offset;
  }

  /** Writes whatever is new to `out`; a missing log is simply nothing to tail yet. */
  pump(out: NodeJS.WriteStream): void {
    this.out = out;
    let size: number;
    try {
      if (this.handle === null) {
        if (!fs.existsSync(this.file)) return;
        this.handle = fs.openSync(this.file, "r");
      }
      size = fs.fstatSync(this.handle).size;
    } catch {
      return;
    }
    if (size <= this.offset) return;

    const chunk = Buffer.alloc(size - this.offset);
    let read = 0;
    try {
      read = fs.readSync(this.handle, chunk, 0, chunk.length, this.offset);
    } catch {
      return;
    }
    this.offset += read;
    const text = this.decoder.write(chunk.subarray(0, read));
    if (text) out.write(text);
  }

  close(): void {
    const trailing = this.decoder.end();
    if (trailing) (this.out ?? process.stdout).write(trailing);
    if (this.handle !== null) {
      try {
        fs.closeSync(this.handle);
      } catch {
        // already gone
      }
      this.handle = null;
    }
  }
}

export interface Telemetry {
  runId: string;
  status: "SUCCESS" | "FAILED";
  /** Null when nothing recorded a start: an absent duration omits the row rather than inventing one. */
  durationSeconds: string | null;
  toolsCalled: number;
  subagentsSpawned: number;
  tokens: {
    total: number;
    input: number;
    output: number;
    cacheRead: number;
    reasoning: number;
    cacheWrite: number;
  };
  model: string;
  provider: string;
  modelFallback: boolean;
  costUsd: number | null;
  /** Pre-formatted by the probe module: the table never re-derives their wording. */
  opencode: string | null;
  openrouter?: string | null;
  agyQuota: string | null;
}

const asNumber = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

const firstNumber = (record: Record<string, unknown>, keys: string[]): number => {
  for (const key of keys) {
    const value = asNumber(record[key]);
    if (value !== 0) return value;
  }
  return 0;
};

/**
 * Read across the token vocabularies in use: Hermes' bare keys, Anthropic-style and OpenAI-style.
 * `reasoning` is a subset of `output` and `cacheWrite` is billed input, so neither may be folded
 * into `total`: they are the same tokens counted a second time.
 */
export const readTokens = (raw: unknown): Telemetry["tokens"] => {
  const record = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const input = firstNumber(record, ["input", "input_tokens", "prompt_tokens"]);
  const output = firstNumber(record, ["output", "output_tokens", "completion_tokens"]);
  const cacheRead = firstNumber(record, [
    "cache_read",
    "cache_read_input_tokens",
    "cache_read_tokens",
    "cached_tokens",
    "prompt_cache_hit_tokens",
  ]);
  const reasoning = firstNumber(record, ["reasoning_tokens", "reasoning"]);
  const cacheWrite = firstNumber(record, [
    "cache_write_tokens",
    "cache_write",
    "cache_creation_input_tokens",
  ]);
  // A reported total outranks the parts, and only its absence makes the sum the best evidence.
  const total = firstNumber(record, ["total", "total_tokens"]) || input + output + cacheRead;
  return { total, input, output, cacheRead, reasoning, cacheWrite };
};

interface ResultShape {
  success?: unknown;
  timedOut?: unknown;
  cancelled?: unknown;
  changesKept?: unknown;
  durationMs?: unknown;
  toolEvents?: unknown;
  tokens?: unknown;
  message?: unknown;
  summary?: unknown;
  model?: unknown;
  provider?: unknown;
  modelFallback?: unknown;
  estimatedCostUsd?: unknown;
  estimated_cost_usd?: unknown;
  costUsd?: unknown;
  warning?: unknown;
  detached?: unknown;
  activeSubagents?: unknown;
  modifiedFiles?: unknown;
  diffStats?: unknown;
  verification?: unknown;
  pendingWrites?: unknown;
}

/** Detail lines are single-line by contract: a newline inside a value would forge extra report lines. */
const asText = (value: unknown): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";

/** A pipe inside a value would split one table row into two, so it is escaped instead of flattened. */
const asCell = (value: unknown): string => asText(value).replace(/\|/g, "\\|");

const clipText = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}...`;

const countToolCalls = (events: unknown, name: string | null): number =>
  Array.isArray(events)
    ? events.filter((event) => {
        if (!event || typeof event !== "object") return false;
        const record = event as { type?: unknown; name?: unknown };
        if (record.type !== "tool_use") return false;
        return name === null || record.name === name;
      }).length
    : 0;

/** A negative or non-finite cost is not a price, and printing one would be a fabricated number. */
const asCost = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

const readCost = (result: ResultShape | null): number | null => {
  const tokens =
    result?.tokens && typeof result.tokens === "object"
      ? (result.tokens as Record<string, unknown>)
      : {};
  return (
    asCost(tokens.estimated_cost_usd) ??
    asCost(result?.estimatedCostUsd) ??
    asCost(result?.estimated_cost_usd) ??
    // The dispatch hoists the ledger's cost off `tokens` into a typed field; both spellings report.
    asCost(result?.costUsd)
  );
};

const formatCost = (cost: number): string => {
  const fixed = cost.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  // A real price under the sixth decimal must not round into a fabricated free run.
  return fixed === "0" && cost > 0 ? cost.toExponential() : fixed;
};

/**
 * An absent timing is no measurement: Date.now() - 0 would report 1.7 billion seconds as fact.
 */
const readDurationMs = (result: ResultShape | null, state: RunState | null): number | null => {
  const reported = result?.durationMs;
  if (typeof reported === "number" && Number.isFinite(reported) && reported >= 0) return reported;
  const startedAt = asNumber(state?.startedAt);
  return startedAt > 0 ? Math.max(0, Date.now() - startedAt) : null;
};

const buildTelemetry = (runId: string, state: RunState | null): Telemetry => {
  const result = (state?.result ?? null) as ResultShape | null;
  const success = result?.success === true && result?.timedOut !== true;
  const durationMs = readDurationMs(result, state);
  return {
    runId,
    status: success ? "SUCCESS" : "FAILED",
    durationSeconds: durationMs === null ? null : (durationMs / 1000).toFixed(1),
    toolsCalled: countToolCalls(result?.toolEvents, null),
    subagentsSpawned: countToolCalls(result?.toolEvents, "delegate_task"),
    tokens: readTokens(result?.tokens),
    model: asText(result?.model),
    provider: asText(result?.provider),
    modelFallback: result?.modelFallback === true,
    costUsd: readCost(result),
    opencode: null,
    agyQuota: null,
  };
};

/**
 * The table is the entire report body, so every row is written here and nowhere else: a caller
 * parses these lines field by field and a second writer would drift out of step.
 */
export const renderTelemetryTable = (telemetry: Telemetry): string[] => {
  const row = (field: string, value: string): string => `| ${field} | ${asCell(value)} |`;
  const { tokens } = telemetry;
  const lines = [
    `[Hermes Dispatch Telemetry] ${telemetry.status}`,
    "| field | value |",
    "| --- | --- |",
    row("run", telemetry.runId),
  ];

  if (telemetry.durationSeconds !== null) {
    lines.push(row("duration", `${telemetry.durationSeconds}s`));
  }

  lines.push(
    row("tools", String(telemetry.toolsCalled)),
    row("subagents", String(telemetry.subagentsSpawned)),
  );

  const model = asText(telemetry.model);
  const provider = asText(telemetry.provider);
  if (model || provider) {
    const fallback = telemetry.modelFallback ? " FALLBACK" : "";
    lines.push(row("model", `${model || "unknown"} (${provider || "unknown"})${fallback}`));
  }

  lines.push(
    row(
      "tokens",
      [
        `input ${tokens.input}`,
        `output ${tokens.output}`,
        `cache_read ${tokens.cacheRead}`,
        `reasoning ${tokens.reasoning}`,
        `total ${tokens.total}`,
      ].join(` ${DOT} `),
    ),
  );

  const cost = asCost(telemetry.costUsd);
  if (cost !== null) lines.push(row("cost_usd", formatCost(cost)));

  // An absent probe value omits its row: "unavailable" reads as a measurement and is not one.
  const opencode = asText(telemetry.opencode);
  if (opencode) lines.push(row("opencode", opencode));

  const openrouter = asText(telemetry.openrouter);
  if (openrouter) lines.push(row("openrouter", openrouter));

  const agyQuota = asText(telemetry.agyQuota);
  if (agyQuota) lines.push(row("agy_quota", agyQuota));

  return lines;
};

const writeTelemetry = (telemetry: Telemetry): void => {
  // The blank line separates the table from the sentinel a caller parses next.
  process.stdout.write(`${renderTelemetryTable(telemetry).join("\n")}\n\n`);
};

interface QuotaCells {
  opencode: string | null;
  openrouter: string | null;
  agyQuota: string | null;
}

/** Only the members this file calls: a probe module with extra or renamed helpers still reports. */
interface QuotaProbeModule {
  getQuotaProvider?: (provider: string | null | undefined) => {
    id: string;
    probeSummary?: (context: { model?: string; timeoutMs?: number }) => Promise<string | null>;
  } | null;
  readProviderPool?: (provider: string, options?: { timeoutMs?: number }) => unknown;
  probeOpenCodeQuota?: (options?: { timeoutMs?: number }) => unknown;
  probeAntigravityQuota?: (options?: { timeoutMs?: number }) => unknown;
  formatProviderPool?: (pool: unknown) => unknown;
  formatOpenCodeQuota?: (quota: unknown) => unknown;
  formatQuota?: (quota: unknown) => unknown;
}

const formatCell = (
  format: ((value: unknown) => unknown) | undefined,
  value: unknown,
): string | null => {
  if (typeof format !== "function") return null;
  try {
    const text = format(value);
    return typeof text === "string" && text.trim() !== "" ? text.trim() : null;
  } catch {
    return null;
  }
};

/**
 * Quota is decoration on the report, so a missing, broken or hanging probe module must read as no
 * data: the specifier is dynamic and every failure settles into the same empty shape.
 */
const readQuotaCells = async (provider?: string, model?: string): Promise<QuotaCells> => {
  const empty = (): QuotaCells => ({ opencode: null, openrouter: null, agyQuota: null });
  let timer: NodeJS.Timeout | undefined;
  const budget = new Promise<QuotaCells>((resolve) => {
    timer = setTimeout(() => resolve(empty()), PROBE_BUDGET_MS);
    timer.unref();
  });

  const work = (async (): Promise<QuotaCells> => {
    const specifier = "./quota-probe.js";
    const probe = (await import(specifier)) as QuotaProbeModule;
    const normalizedProvider = provider?.trim().toLowerCase() ?? "";
    const activeProvider = normalizedProvider ? probe.getQuotaProvider?.(normalizedProvider) ?? null : null;

    if (activeProvider && activeProvider.id === "openrouter") {
      const [providerSummary, quota] = await Promise.allSettled([
        Promise.resolve(activeProvider.probeSummary?.({ model, timeoutMs: PROBE_TIMEOUT_MS }) ?? null),
        Promise.resolve(probe.probeAntigravityQuota?.({ timeoutMs: PROBE_TIMEOUT_MS })),
      ]);
      const openrouterCell =
        providerSummary.status === "fulfilled" && typeof providerSummary.value === "string" && providerSummary.value.trim()
          ? providerSummary.value.trim()
          : null;
      return {
        opencode: null,
        openrouter: openrouterCell,
        agyQuota: quota.status === "fulfilled" ? formatCell(probe.formatQuota, quota.value) : null,
      };
    }

    const opencodeProvider = probe.getQuotaProvider?.("opencode-go") ?? null;
    const [pool, quota, opencodeSummary] = await Promise.allSettled([
      Promise.resolve(probe.readProviderPool?.("opencode-go")),
      Promise.resolve(probe.probeAntigravityQuota?.({ timeoutMs: PROBE_TIMEOUT_MS })),
      opencodeProvider?.probeSummary
        ? Promise.resolve(opencodeProvider.probeSummary({ model, timeoutMs: PROBE_TIMEOUT_MS }))
        : Promise.resolve(probe.probeOpenCodeQuota?.({ timeoutMs: PROBE_TIMEOUT_MS })).then((q) =>
            formatCell(probe.formatOpenCodeQuota, q),
          ),
    ]);
    // The live window beats the local pool file: a stale credential row says nothing about
    // how much allowance is actually left, so the HTTP probe is preferred when it answers.
    const opencodeCell =
      opencodeSummary.status === "fulfilled" && typeof opencodeSummary.value === "string" && opencodeSummary.value.trim()
        ? opencodeSummary.value.trim()
        : null;
    return {
      opencode:
        opencodeCell ?? (pool.status === "fulfilled" ? formatCell(probe.formatProviderPool, pool.value) : null),
      openrouter: null,
      agyQuota: quota.status === "fulfilled" ? formatCell(probe.formatQuota, quota.value) : null,
    };
  })().catch(empty);

  const cells = await Promise.race([work, budget]);
  if (timer !== undefined) clearTimeout(timer);
  return cells;
};

/** Probing lives on this path rather than at each call site, so every exit renders the same rows. */
const emitTelemetry = async (telemetry: Telemetry): Promise<void> => {
  const cells = await readQuotaCells(telemetry.provider, telemetry.model).catch(
    (): QuotaCells => ({ opencode: null, openrouter: null, agyQuota: null }),
  );
  writeTelemetry({ ...telemetry, ...cells });
};

/**
 * The detail block is optional by construction: a result with no warning, no files and no pending
 * writes must print nothing at all, because an empty header reads as a real, empty answer.
 */
export const buildDetailBlock = (result: ResultShape | null | undefined): string[] => {
  const lines: string[] = [];

  const warning = asText(result?.warning);
  if (warning) lines.push(`- Warning: ${clipText(warning, 500)}`);

  if (result?.detached === true) {
    const active = asNumber(result?.activeSubagents);
    lines.push(
      active > 0
        ? `- Detached: CLI exited early while ${active} subagent(s) are still active in Gateway (DO NOT re-dispatch)`
        : "- Detached: CLI exited early without a final result or usage ledger (Gateway session may still be running; DO NOT re-dispatch)",
    );
  }

  const files = Array.isArray(result?.modifiedFiles)
    ? result.modifiedFiles.map(asText).filter((name) => name !== "")
    : [];
  if (files.length > 0) {
    // The count stays exact while the list is clipped: a giant change set must not flood the stream.
    lines.push(`- Files Changed: ${files.length} (${clipText(files.join(", "), 400)})`);
  }

  const diffStats =
    result?.diffStats && typeof result.diffStats === "object"
      ? (result.diffStats as { totals?: unknown })
      : null;
  const totals =
    diffStats?.totals && typeof diffStats.totals === "object"
      ? (diffStats.totals as { files?: unknown; added?: unknown; removed?: unknown })
      : null;
  if (totals && asNumber(totals.files) > 0) {
    lines.push(
      `- Diff Stats: ${asNumber(totals.files)} file(s) (+${asNumber(totals.added)} / -${asNumber(totals.removed)})`,
    );
  }

  const verification =
    result?.verification && typeof result.verification === "object"
      ? (result.verification as {
          command?: unknown;
          exitCode?: unknown;
          timedOut?: unknown;
          passed?: unknown;
        })
      : null;
  if (verification) {
    const status =
      verification.timedOut === true
        ? "timed out"
        : verification.passed === true
          ? "passed"
          : "failed";
    const command = clipText(asText(verification.command) || "unknown", 200);
    const code =
      typeof verification.exitCode === "number" && Number.isFinite(verification.exitCode)
        ? String(verification.exitCode)
        : "unknown";
    lines.push(`- Verification: ${status} (${command}, exit ${code})`);
  }

  const writes = Array.isArray(result?.pendingWrites) ? result.pendingWrites : [];
  if (writes.length > 0) {
    lines.push(`- Pending Writes: ${writes.length}`);
    for (const entry of writes.slice(0, MAX_PENDING_LINES)) {
      const record = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
      const id = asText(record.id) || "?";
      const subsystem = asText(record.subsystem);
      const action = asText(record.action);
      const summary = asText(record.summary);
      const head = subsystem ? `${id} (${subsystem})` : id;
      const tail = [action, summary].filter((part) => part !== "").join(" -> ");
      lines.push(`  - ${clipText(tail ? `${head}: ${tail}` : head, 300)}`);
    }
    if (writes.length > MAX_PENDING_LINES) {
      lines.push(`  - ... ${writes.length - MAX_PENDING_LINES} more`);
    }
  }

  return lines.length > 0 ? ["", "[Hermes Result Detail]", ...lines] : [];
};

/** A model-authored line must not start with the sentinel prefix a caller greps the verdict from. */
const defuseSentinels = (text: string): string => text.replace(/<<<HERMES_DISPATCH_/g, "<<< HERMES_DISPATCH_");

/** A crashed runner leaves no state file at all: that is a failure, not a reason to hang. */
const finish = async (runId: string, state: RunState): Promise<void> => {
  const result = state.result as ResultShape | null | undefined;
  const telemetry = buildTelemetry(runId, state);
  await emitTelemetry(telemetry);
  // Exactly one sentinel, and its kind is the verdict: a caller parses the line rather than
  // re-deriving success from a large JSON payload.
  process.stdout.write(
    telemetry.status === "SUCCESS" ? `${formatDispatchSentinel(runId)}\n` : `${formatFailedSentinel(runId)}\n`,
  );
  // The summary is what the run actually said; the message is only the dispatch's verdict on it.
  // Model-authored text must not carry a line a caller could mistake for the verdict sentinel.
  if (typeof result?.summary === "string" && result.summary.trim()) {
    process.stdout.write(`\n[Hermes Summary]\n${defuseSentinels(result.summary.trim())}\n`);
  }
  const detail = buildDetailBlock(result);
  if (detail.length > 0) process.stdout.write(`${defuseSentinels(detail.join("\n"))}\n`);
  if (typeof result?.message === "string" && result.message.trim()) {
    process.stdout.write(`${defuseSentinels(result.message.trim())}\n`);
  }

  // A cancelled run's record is needed for cancel retry, and a run with kept changes needs its
  // snapshot record so `hermes_worktree_action action=discard` can revert it.
  if (result?.cancelled !== true && result?.changesKept !== true) {
    await clearRunState(runId).catch(() => undefined);
  }
  // Derived from the same verdict the sentinel carries: two derivations let the exit code contradict it.
  process.exitCode = telemetry.status === "SUCCESS" ? 0 : 1;
};

/**
 * A stale running snapshot must not hide a completed record published after it was read: re-read
 * before declaring the worker dead, and settle normally when the fresh record has completed.
 */
export const recheckAbandoned = (
  runId: string,
  snapshot: RunState,
  read: (runId: string) => RunState | null = readRunState,
): { completed: RunState | null; abandoned: RunState | null } => {
  if (!isRunAbandoned(snapshot)) return { completed: null, abandoned: null };
  const fresh = read(runId);
  if (fresh?.status === "completed") return { completed: fresh, abandoned: null };
  if (!fresh) return { completed: null, abandoned: snapshot };
  return isRunAbandoned(fresh)
    ? { completed: null, abandoned: fresh }
    : { completed: null, abandoned: null };
};

/** Callback half of a dispatch: tail the run live, then report it behind a sentinel. */
const main = async (): Promise<void> => {
  const runId = process.argv[2] ?? "";
  if (!RUN_ID_PATTERN.test(runId)) {
    process.stderr.write(
      `wait: invalid run id '${runId}'. Expected the runId reported by hermes_dispatch ([A-Za-z0-9_-]).\n`,
    );
    process.exit(1);
  }

  process.stdout.write(`[Hermes Worker] Tailing run ${runId}...\n`);

  const tail = new LogTail(runLogPath(runId));
  const deadline = Date.now() + MAX_WAIT_MS;
  const heartbeatMs = heartbeatInterval();
  const missingGraceMs = missingRecordGraceMs();
  const waitStartedAt = Date.now();
  let lastGrowthAt = waitStartedAt;
  let lastHeartbeatAt = waitStartedAt;
  let missingSince: number | null = null;

  for (;;) {
    const state = readRunState(runId);
    const beforePump = tail.bytesRead;
    tail.pump(process.stdout);
    if (tail.bytesRead > beforePump) {
      lastGrowthAt = Date.now();
      lastHeartbeatAt = Date.now();
    }

    if (state?.status === "completed") {
      // The dispatch closes the stream before publishing, so one final drain has everything.
      tail.close();
      await finish(runId, state);
      return;
    }

    if (!state) {
      missingSince ??= Date.now();
      // A record is published before waitCommand exists, so a missing one is a dead run, not a slow one.
      if (Date.now() - missingSince > missingGraceMs) {
        tail.close();
        await emitTelemetry(buildTelemetry(runId, null));
        process.stdout.write(`${formatFailedSentinel(runId)}\n`);
        process.stderr.write(
          `wait: no run record for '${runId}' (${runStatePath(runId)}). The dispatcher writes it before the wait command is handed out, so the run id is wrong or the run never started.\n`,
        );
        process.exitCode = 1;
        return;
      }
    } else {
      missingSince = null;
    }

    // A dead worker is an immediate verdict: waiting out the deadline for a process that can never
    // publish a result hangs the caller for two hours on a run that is already over.
    const verdict = state ? recheckAbandoned(runId, state) : { completed: null, abandoned: null };
    if (verdict.completed) {
      tail.pump(process.stdout);
      tail.close();
      await finish(runId, verdict.completed);
      return;
    }
    if (verdict.abandoned) {
      tail.close();
      await emitTelemetry(buildTelemetry(runId, verdict.abandoned));
      process.stdout.write(`${formatFailedSentinel(runId)}\n`);
      // The record still names the checkout holding the work, so it is deliberately not cleared.
      process.stderr.write(
        `wait: run '${runId}' was abandoned by dead worker pid ${verdict.abandoned.workerPid}; check the checkout and the run log.\n`,
      );
      process.exitCode = 1;
      return;
    }

    if (Date.now() > deadline) {
      tail.close();
      await emitTelemetry(buildTelemetry(runId, state));
      process.stdout.write(`${formatFailedSentinel(runId)}\n`);
      process.stderr.write(
        `wait: run '${runId}' was still running after 2h. The runner may have died; check the checkout.\n`,
      );
      process.exitCode = 1;
      return;
    }

    // A long reasoning turn writes no tool lines: without a heartbeat a healthy run is
    // indistinguishable from a wedged one. Throttled, and only while the log is actually silent.
    const now = Date.now();
    if (state && now - lastGrowthAt >= heartbeatMs && now - lastHeartbeatAt >= heartbeatMs) {
      const since = typeof state.startedAt === "number" ? now - state.startedAt : now - waitStartedAt;
      process.stdout.write(
        `[Hermes Worker] still running, ${Math.max(0, Math.round(since / 1000))}s elapsed, no new log output.\n`,
      );
      lastHeartbeatAt = now;
    }

    await sleep(POLL_MS);
  }
};

/**
 * The last line of defence: whatever goes wrong, a caller tailing this process still gets a
 * sentinel instead of waiting out its own timeout. No probe here, because a crash path must not wait.
 */
const crash = (error: unknown): void => {
  const runId = process.argv[2] ?? "";
  process.stderr.write(`wait: ${error instanceof Error ? error.message : String(error)}\n`);
  if (RUN_ID_PATTERN.test(runId)) {
    writeTelemetry(buildTelemetry(runId, null));
    process.stdout.write(`${formatFailedSentinel(runId)}\n`);
  }
  process.exit(1);
};

/** An imported module must not tail a run: the CLI contract is that invoking this file is the trigger. */
const invokedDirectly = (): boolean => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};

if (invokedDirectly()) main().catch(crash);
