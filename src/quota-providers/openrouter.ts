import { readHermesEnv } from "../hermes-paths.js";
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  asNullableText,
  isRecord,
  type QuotaGateContext,
  type QuotaGateVerdict,
  type QuotaProvider,
} from "./types.js";

export interface OpenRouterFreeDailyRequests {
  used: number;
  limit: number;
  remaining: number;
}

export interface OpenRouterKeyInfo {
  /** True when the account has never purchased credits (lower daily free-model cap). */
  isFreeTier: boolean;
  /** Total USD spent on this key. */
  usage: number;
  /** Optional per-key USD spending cap, or null if uncapped. */
  limit: number | null;
  /** Remaining USD on the per-key cap, or null if uncapped. */
  limitRemaining: number | null;
  /** Reset interval reported for the effective budget (e.g. "daily", "monthly"), if any. */
  resetInterval: string | null;
  /** ISO timestamp when the effective budget resets, if any. */
  resetsAt: string | null;
  /** Exact daily free-model request counter from GET /api/v1/key, if present. */
  freeDailyRequests: OpenRouterFreeDailyRequests | null;
  label: string | null;
}

export interface OpenRouterProbeOptions {
  openRouterUrl?: string;
  openRouterKey?: string;
  timeoutMs?: number;
}

const OPENROUTER_KEY_PATH = "/api/v1/key";
const OPENROUTER_DEFAULT_URL = "https://openrouter.ai";

export const isOpenRouterFreeModel = (model: string | null | undefined): boolean => {
  const normalized = model?.trim() ?? "";
  return normalized.length > 0 && (/^openrouter\/free$/i.test(normalized) || /:free$/i.test(normalized));
};

export const resolveOpenRouterMinRemainingUsd = (
  raw: string | undefined = process.env.HERMES_OPENROUTER_MIN_REMAINING_USD,
): number => {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return 0;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
};

const asFiniteNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

const parseFreeDailyRequests = (value: unknown): OpenRouterFreeDailyRequests | null => {
  if (!isRecord(value)) return null;
  const used = asFiniteNumber(value.used);
  const limit = asFiniteNumber(value.limit);
  const remaining = asFiniteNumber(value.remaining);
  if (used === null || limit === null || remaining === null) return null;
  return { used, limit, remaining };
};

const parseOpenRouterKeyInfo = (payload: unknown): OpenRouterKeyInfo | null => {
  const data = isRecord(payload) && isRecord(payload.data) ? payload.data : null;
  if (!data) return null;
  const isFreeTier = data.is_free_tier === true;
  const usage = asFiniteNumber(data.usage) ?? 0;
  const effective = isRecord(data.effective_budget) ? data.effective_budget : null;
  const limit = asFiniteNumber(effective?.limit_usd) ?? asFiniteNumber(data.limit);
  const limitRemaining =
    asFiniteNumber(effective?.remaining_usd) ?? asFiniteNumber(data.limit_remaining);
  const resetInterval =
    asNullableText(effective?.reset_interval) ?? asNullableText(data.limit_reset);
  const resetsAt = asNullableText(effective?.resets_at);
  return {
    isFreeTier,
    usage,
    limit,
    limitRemaining,
    resetInterval,
    resetsAt,
    freeDailyRequests: parseFreeDailyRequests(data.free_model_daily_requests),
    label: asNullableText(data.label),
  };
};

/**
 * Queries GET /api/v1/key for live per-key budget (`effective_budget` / `limit_remaining`)
 * and exact free-model daily quota (`free_model_daily_requests`).
 */
export const probeOpenRouterKey = async (
  options: OpenRouterProbeOptions = {},
): Promise<OpenRouterKeyInfo | null> => {
  const key =
    options.openRouterKey !== undefined
      ? options.openRouterKey
      : process.env.OPENROUTER_API_KEY ||
        readHermesEnv("OPENROUTER_API_KEY") ||
        "";
  if (!key) return null;
  const base = (options.openRouterUrl ?? OPENROUTER_DEFAULT_URL).replace(/\/+$/, "");
  try {
    const response = await fetch(`${base}${OPENROUTER_KEY_PATH}`, {
      headers: { Authorization: `Bearer ${key}`, "User-Agent": "hermes-worker/1.0" },
      signal: AbortSignal.timeout(options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return parseOpenRouterKeyInfo(await response.json());
  } catch {
    return null;
  }
};

export const evaluateOpenRouterGate = (
  info: OpenRouterKeyInfo | null,
  options: { model?: string; minRemainingUsd?: number } = {},
): QuotaGateVerdict | null => {
  if (!info) return null;

  if (isOpenRouterFreeModel(options.model)) {
    const daily = info.freeDailyRequests;
    if (daily && daily.remaining <= 0) {
      return {
        allowed: false,
        reason:
          `Refused to dispatch: OpenRouter free-model daily quota exhausted ` +
          `(${daily.used}/${daily.limit} used, ${daily.remaining} remaining). ` +
          `Override with ignoreQuotaPace: true.`,
      };
    }
    return { allowed: true };
  }

  if (info.limitRemaining !== null) {
    const floor = options.minRemainingUsd ?? resolveOpenRouterMinRemainingUsd();
    if (info.limitRemaining <= floor) {
      const limitSuffix = info.limit !== null ? ` of $${info.limit.toFixed(2)}` : "";
      const resetSuffix = info.resetsAt ? ` (resets ${info.resetsAt})` : "";
      return {
        allowed: false,
        reason:
          `Refused to dispatch: OpenRouter key budget remaining is $${info.limitRemaining.toFixed(2)}` +
          `${limitSuffix} (floor $${floor.toFixed(2)})${resetSuffix}. Override with ignoreQuotaPace: true or ` +
          `HERMES_OPENROUTER_MIN_REMAINING_USD.`,
      };
    }
  }
  return { allowed: true };
};

export const formatOpenRouterKeyInfo = (
  info: OpenRouterKeyInfo | null,
  model?: string | null,
): string | null => {
  if (!info) return null;
  if (isOpenRouterFreeModel(model)) {
    if (info.freeDailyRequests) {
      return `free ${info.freeDailyRequests.remaining}/${info.freeDailyRequests.limit} left`;
    }
    return info.isFreeTier ? "free tier (50/d cap)" : "free model (1k/d tier)";
  }
  if (info.limitRemaining !== null) {
    const head = `$${info.limitRemaining.toFixed(2)} left`;
    return info.limit !== null ? `${head} of $${info.limit.toFixed(2)}` : head;
  }
  const tier = info.isFreeTier ? " (free tier)" : "";
  return `$${info.usage.toFixed(2)} used${tier}`;
};

export const openRouterProvider: QuotaProvider = {
  id: "openrouter",
  async checkGate(context: QuotaGateContext): Promise<QuotaGateVerdict | null> {
    const raw = context.quotaProbe
      ? await context.quotaProbe(context).catch(() => null)
      : await probeOpenRouterKey({
          openRouterUrl: context.openRouterUrl,
          openRouterKey: context.openRouterKey,
          timeoutMs: context.timeoutMs ?? 2_000,
        }).catch(() => null);
    return evaluateOpenRouterGate((raw as OpenRouterKeyInfo | null) ?? null, {
      model: context.model,
    });
  },
  async probeSummary(context: QuotaGateContext): Promise<string | null> {
    const info = await probeOpenRouterKey({
      openRouterUrl: context.openRouterUrl,
      openRouterKey: context.openRouterKey,
      timeoutMs: context.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
    });
    return formatOpenRouterKeyInfo(info, context.model);
  },
};
