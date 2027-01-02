import { readHermesEnv } from "../hermes-paths.js";
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  SEPARATOR,
  asNullableText,
  isRecord,
  type QuotaGateContext,
  type QuotaGateVerdict,
  type QuotaProvider,
} from "./types.js";

export interface OpenCodeUsageWindow {
  window: string;
  usedPercent: number;
  resetsAt: string | null;
}

export interface OpenCodeQuota {
  windows: OpenCodeUsageWindow[];
}

export interface MonthlyPaceCheck {
  allowed: boolean;
  usedPercent: number;
  projectedPercent: number;
  maxPacePct: number;
  elapsedDays: number;
  remainingDays: number;
  resetsAt: string;
}

export const DEFAULT_MAX_MONTHLY_PACE_PCT = 110;
const DAY_MS = 24 * 60 * 60 * 1000;
const MONTHLY_WINDOW_MS = 30 * DAY_MS;
// Avoid tripping on day 1 when 1% used extrapolates to >100% over 30 days.
const MONTHLY_PACE_MIN_ELAPSED_MS = DAY_MS;

const OPENCODE_USAGE_PATH = "/usage";
const OPENCODE_DEFAULT_URL = "https://opencode.ai/zen/go/v1";

/** Matches OpenCode's `-free` suffix (e.g. `subq-savant-1.4-free`) as well as `:free` / `/free`. */
export const isOpenCodeFreeModel = (model: string | null | undefined): boolean =>
  /(?:^|[-:/])free$/i.test(model?.trim() ?? "");

export const resolveMaxMonthlyPacePct = (
  raw: string | undefined = process.env.HERMES_MAX_MONTHLY_PACE_PCT,
): number => {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return DEFAULT_MAX_MONTHLY_PACE_PCT;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_MONTHLY_PACE_PCT;
};

/**
 * Linear monthly pace forecast: returns null when data is missing, stale, or inside the first 24h
 * so callers fail open without inventing a pace reading.
 */
export const evaluateMonthlyPace = (
  quota: OpenCodeQuota | null,
  options: { maxPacePct?: number; nowMs?: number } = {},
): MonthlyPaceCheck | null => {
  const monthly = quota?.windows.find((entry) => entry.window === "monthly");
  if (!monthly?.resetsAt) return null;
  const resetsMs = Date.parse(monthly.resetsAt);
  if (!Number.isFinite(resetsMs)) return null;
  const nowMs = options.nowMs ?? Date.now();
  const remainingMs = resetsMs - nowMs;
  if (remainingMs <= 0 || remainingMs >= MONTHLY_WINDOW_MS) return null;
  const elapsedMs = MONTHLY_WINDOW_MS - remainingMs;
  if (elapsedMs < MONTHLY_PACE_MIN_ELAPSED_MS) return null;

  const maxPacePct = options.maxPacePct ?? resolveMaxMonthlyPacePct();
  const projectedPercent = monthly.usedPercent / (elapsedMs / MONTHLY_WINDOW_MS);
  return {
    allowed: projectedPercent <= maxPacePct,
    usedPercent: monthly.usedPercent,
    projectedPercent,
    maxPacePct,
    elapsedDays: Math.round((elapsedMs / DAY_MS) * 10) / 10,
    remainingDays: Math.round((remainingMs / DAY_MS) * 10) / 10,
    resetsAt: monthly.resetsAt,
  };
};

/**
 * The Go usage payload is documented nowhere, so every window is read defensively and an
 * unrecognised shape yields null rather than a row of zeroes that reads as a real measurement.
 */
const parseOpenCodeUsage = (payload: unknown): OpenCodeQuota | null => {
  const usage = isRecord(payload) && isRecord(payload.usage) ? payload.usage : null;
  if (!usage) return null;
  const windows: OpenCodeUsageWindow[] = [];
  for (const name of ["rolling", "weekly", "monthly"]) {
    const block = usage[name];
    if (!isRecord(block)) continue;
    const percent = block.percent;
    if (typeof percent !== "number" || !Number.isFinite(percent)) continue;
    windows.push({
      window: name,
      usedPercent: percent,
      resetsAt: asNullableText(block.resetsAt),
    });
  }
  return windows.length > 0 ? { windows } : null;
};

export const formatOpenCodeQuota = (quota: OpenCodeQuota | null): string | null => {
  if (!quota || quota.windows.length === 0) return null;
  // Tightest first, matching the Antigravity row: the window about to bite is the one to read.
  const tightest = [...quota.windows]
    .sort((a, b) => b.usedPercent - a.usedPercent || a.window.localeCompare(b.window))
    .slice(0, 2);
  return tightest
    .map((entry) => `${entry.window} ${Math.round(entry.usedPercent)}%`)
    .join(SEPARATOR);
};

export interface OpenCodeProbeOptions {
  /** OpenCode Go lives behind HTTPS, so tests point this at a loopback server. */
  openCodeUrl?: string;
  openCodeKey?: string;
  timeoutMs?: number;
}

/**
 * The monthly window carries the whole allowance, so it is the number a dispatch cares about;
 * a 200 with no recognisable window is reported as no data, never as 0%.
 */
export const probeOpenCodeQuota = async (
  options: OpenCodeProbeOptions = {},
): Promise<OpenCodeQuota | null> => {
  // Env first (a dispatcher may inject it), then Hermes' own .env, which is where `hermes auth` writes it.
  // An explicit empty string (`openCodeKey: ""`) means "no key", never fall back to host .env.
  const key =
    options.openCodeKey !== undefined
      ? options.openCodeKey
      : process.env.OPENCODE_GO_API_KEY ||
        process.env.OPENCODE_API_KEY ||
        readHermesEnv("OPENCODE_GO_API_KEY") ||
        readHermesEnv("OPENCODE_API_KEY") ||
        "";
  if (!key) return null;
  const base = (options.openCodeUrl ?? OPENCODE_DEFAULT_URL).replace(/\/+$/, "");
  try {
    const response = await fetch(`${base}${OPENCODE_USAGE_PATH}`, {
      headers: { Authorization: `Bearer ${key}`, "User-Agent": "hermes-worker/1.0" },
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return parseOpenCodeUsage(await response.json());
  } catch {
    return null;
  }
};

export const openCodeGoProvider: QuotaProvider = {
  id: "opencode-go",
  async checkGate(context: QuotaGateContext): Promise<QuotaGateVerdict | null> {
    if (isOpenCodeFreeModel(context.model)) return { allowed: true };
    const maxPacePct = resolveMaxMonthlyPacePct();
    const raw = context.quotaProbe
      ? await context.quotaProbe(context).catch(() => null)
      : await probeOpenCodeQuota({
          openCodeUrl: context.openCodeUrl,
          openCodeKey: context.openCodeKey,
          timeoutMs: context.timeoutMs ?? 2_000,
        }).catch(() => null);
    const pace = evaluateMonthlyPace((raw as OpenCodeQuota | null) ?? null, { maxPacePct });
    if (!pace) return null;
    if (pace.allowed) return { allowed: true };
    return {
      allowed: false,
      reason:
        `Refused to dispatch: OpenCode Go monthly pace is ${Math.round(pace.projectedPercent)}% ` +
        `(${pace.usedPercent}% used with ${pace.remainingDays}d left until ${pace.resetsAt}; ` +
        `cap is ${pace.maxPacePct}%). Override with ignoreQuotaPace: true or HERMES_MAX_MONTHLY_PACE_PCT.`,
    };
  },
  async probeSummary(context: QuotaGateContext): Promise<string | null> {
    const quota = await probeOpenCodeQuota({
      openCodeUrl: context.openCodeUrl,
      openCodeKey: context.openCodeKey,
      timeoutMs: context.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    });
    return formatOpenCodeQuota(quota);
  },
};
