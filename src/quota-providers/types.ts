export const DEFAULT_PROBE_TIMEOUT_MS = 600;
/** Middle dot, so every segment is one fixed separator apart regardless of which ones survive. */
export const SEPARATOR = " \u00b7 ";

export type Json = Record<string, unknown>;

export const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const asNullableText = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

export interface QuotaGateContext {
  timeoutMs?: number;
  model?: string;
  /** Override base URL / key for tests pointing at a loopback server. */
  openCodeUrl?: string;
  openCodeKey?: string;
  openRouterUrl?: string;
  openRouterKey?: string;
  /** Test seam so dispatch gating can run without hitting the network. */
  quotaProbe?: (options?: QuotaGateContext) => Promise<unknown>;
}

export interface QuotaGateVerdict {
  allowed: boolean;
  reason?: string;
}

export interface QuotaProvider {
  id: string;
  /** Returns null to fail open when the provider has no data or no pre-flight gate applies. */
  checkGate: (context: QuotaGateContext) => Promise<QuotaGateVerdict | null>;
  /** Compact telemetry string for wait output, or null when unavailable. */
  probeSummary?: (context: QuotaGateContext) => Promise<string | null>;
}
