import { openCodeGoProvider } from "./opencode-go.js";
import { openRouterProvider } from "./openrouter.js";
import type { QuotaProvider } from "./types.js";

export type { QuotaGateContext, QuotaGateVerdict, QuotaProvider } from "./types.js";
export {
  DEFAULT_MAX_MONTHLY_PACE_PCT,
  evaluateMonthlyPace,
  formatOpenCodeQuota,
  isOpenCodeFreeModel,
  openCodeGoProvider,
  probeOpenCodeQuota,
  resolveMaxMonthlyPacePct,
  type MonthlyPaceCheck,
  type OpenCodeProbeOptions,
  type OpenCodeQuota,
  type OpenCodeUsageWindow,
} from "./opencode-go.js";
export {
  evaluateOpenRouterGate,
  formatOpenRouterKeyInfo,
  isOpenRouterFreeModel,
  openRouterProvider,
  probeOpenRouterKey,
  resolveOpenRouterMinRemainingUsd,
  type OpenRouterKeyInfo,
  type OpenRouterProbeOptions,
} from "./openrouter.js";

export const QUOTA_PROVIDERS: Readonly<Record<string, QuotaProvider>> = {
  "opencode-go": openCodeGoProvider,
  openrouter: openRouterProvider,
};

export const getQuotaProvider = (provider: string | null | undefined): QuotaProvider | null => {
  const key = provider?.trim().toLowerCase();
  if (!key) return null;
  return QUOTA_PROVIDERS[key] ?? null;
};
