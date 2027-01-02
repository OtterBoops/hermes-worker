import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_MAX_MONTHLY_PACE_PCT,
  evaluateMonthlyPace,
  evaluateOpenRouterGate,
  formatOpenCodeQuota,
  formatOpenRouterKeyInfo,
  formatProviderPool,
  formatQuota,
  getQuotaProvider,
  isOpenCodeFreeModel,
  isOpenRouterFreeModel,
  openCodeGoProvider,
  POWERSHELL_DISCOVERY,
  probeAntigravityQuota,
  probeOpenCodeQuota,
  probeOpenRouterKey,
  readProviderPool,
  resolveMaxMonthlyPacePct,
  type OpenCodeQuota,
  type OpenRouterKeyInfo,
  type ProviderPool,
  type QuotaBucket,
} from "../src/quota-probe.js";
import { readHermesConfigProvider } from "../src/hermes-paths.js";

const SEPARATOR = " \u00b7 ";
const QUOTA_PATH = "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";
/** Beyond pid_max on POSIX and absent on Windows: neither platform can hand out a live one. */
const DEAD_PID = 2_147_483_646;
const FINGERPRINT = "sha256:9f2c-do-not-leak";

interface Sandbox {
  dir: string;
  authPath: string;
  hubDir: string;
}

const sandbox = (t: TestContext): Sandbox => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-quota-probe-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hubDir = path.join(dir, "daemon");
  fs.mkdirSync(hubDir, { recursive: true });
  return { dir, authPath: path.join(dir, "auth.json"), hubDir };
};

/** A key record as auth.json stores it: every secret-bearing field is present so leaks are detectable. */
const keyRecord = (overrides: Record<string, unknown>): Record<string, unknown> => ({
  id: "k-1",
  label: "OPENCODE_GO_API_KEY",
  auth_type: "api_key",
  priority: 0,
  source: "env:OPENCODE_GO_API_KEY",
  last_status: "ok",
  last_status_at: null,
  last_error_code: null,
  last_error_reason: null,
  last_error_message: null,
  last_error_reset_at: null,
  base_url: "https://opencode.ai/zen/go/v1",
  request_count: 0,
  secret_fingerprint: FINGERPRINT,
  ...overrides,
});

const writeAuth = (authPath: string, pool: unknown): void => {
  fs.writeFileSync(
    authPath,
    JSON.stringify({
      version: 3,
      providers: { hermes: { api_key_fingerprint: FINGERPRINT } },
      credential_pool: { clinepass: pool },
      updated_at: "2026-11-13T09:00:00Z",
      active_provider: "opencode-go",
    }),
    "utf8",
  );
};

test("readProviderPool folds the pool into counts without leaking the fingerprint", (t) => {
  const { authPath } = sandbox(t);
  writeAuth(authPath, [
    keyRecord({ id: "k-2", label: "OPENCODE_GO_API_KEY_2", priority: 1, last_status_at: "2026-11-13T09:42:00Z", request_count: 5 }),
    keyRecord({
      id: "k-1",
      priority: 0,
      last_status: "error",
      last_error_code: "quota_exhausted",
      last_error_reset_at: "2026-11-13T14:30:00Z",
      request_count: 2,
    }),
  ]);

  const pool = readProviderPool("clinepass", { authPath });
  assert.ok(pool);
  assert.equal(pool.keys.length, 2);
  assert.equal(pool.ok, 1);
  assert.equal(pool.failing, 1);
  assert.equal(pool.requested, 7);
  // Priority ascending, not the file order: the failing key was written second but outranks the first.
  assert.deepEqual(
    pool.keys.map((key) => key.label),
    ["OPENCODE_GO_API_KEY", "OPENCODE_GO_API_KEY_2"],
  );
  assert.deepEqual(pool.keys[0], {
    label: "OPENCODE_GO_API_KEY",
    source: "env:OPENCODE_GO_API_KEY",
    status: "error",
    requestCount: 2,
    lastStatusAt: null,
    lastErrorCode: "quota_exhausted",
    lastErrorReason: null,
    cooldownUntil: "2026-11-13T14:30:00Z",
  });
  assert.equal(JSON.stringify(pool).includes(FINGERPRINT), false, "a fingerprint must never reach a caller");
});

test("readProviderPool returns null for a missing or malformed auth.json", (t) => {
  const { dir, authPath } = sandbox(t);
  assert.equal(readProviderPool("clinepass", { authPath }), null);

  fs.writeFileSync(authPath, "{ not json", "utf8");
  assert.equal(readProviderPool("clinepass", { authPath }), null);

  fs.writeFileSync(authPath, JSON.stringify({ credential_pool: { clinepass: "nope" } }), "utf8");
  assert.equal(readProviderPool("clinepass", { authPath }), null);

  fs.writeFileSync(authPath, JSON.stringify({ credential_pool: { openrouter: [] } }), "utf8");
  assert.equal(readProviderPool("clinepass", { authPath }), null);

  assert.equal(readProviderPool("clinepass", { authPath: path.join(dir, "absent", "auth.json") }), null);
});

const poolOf = (keys: ProviderPool["keys"], requested: number): ProviderPool => ({
  keys,
  ok: keys.filter((key) => key.status === "ok").length,
  failing: keys.filter((key) => key.status !== "ok").length,
  requested,
});

const healthyKey = (label: string, requestCount: number, lastStatusAt: string | null): ProviderPool["keys"][number] => ({
  label,
  source: "env:OPENCODE_GO_API_KEY",
  status: "ok",
  requestCount,
  lastStatusAt,
  lastErrorCode: null,
  lastErrorReason: null,
  cooldownUntil: null,
});

test("formatProviderPool renders the healthy pool and drops the last-ok segment when no key has a timestamp", () => {
  // Local-clock timestamps, so the expected HH:MM holds in whatever zone the runner sits in.
  const stamped = poolOf(
    [healthyKey("OPENCODE_GO_API_KEY", 4, "2026-11-13T08:05:00"), healthyKey("OPENCODE_GO_API_KEY_2", 3, "2026-11-13T09:42:00")],
    7,
  );
  assert.equal(formatProviderPool(stamped), `ok${SEPARATOR}7 requests${SEPARATOR}last ok 09:42`);

  const unstamped = poolOf([healthyKey("OPENCODE_GO_API_KEY", 7, null)], 7);
  assert.equal(formatProviderPool(unstamped), `ok${SEPARATOR}7 requests`);

  assert.equal(formatProviderPool(null), null);
  assert.equal(formatProviderPool(poolOf([], 0)), null);
});

test("formatProviderPool renders the failing key with its code and cooldown", (t) => {
  const { authPath } = sandbox(t);
  writeAuth(authPath, [
    keyRecord({ id: "k-2", label: "OPENCODE_GO_API_KEY_2", priority: 1, last_status_at: "2026-11-13T09:42:00Z", request_count: 5 }),
    keyRecord({
      id: "k-1",
      priority: 0,
      last_status: "error",
      last_error_code: "quota_exhausted",
      last_error_reset_at: "2026-11-13T14:30:00Z",
      request_count: 2,
    }),
  ]);

  const pool = readProviderPool("clinepass", { authPath });
  assert.ok(pool);
  assert.equal(
    formatProviderPool(pool),
    `2 keys${SEPARATOR}1 failing${SEPARATOR}OPENCODE_GO_API_KEY quota_exhausted${SEPARATOR}until 2026-11-13T14:30:00Z`,
  );

  // No cooldown means the reason segment is the last one: a dangling separator would read as a bug.
  const cooling = { ...pool.keys[0], cooldownUntil: null };
  assert.equal(
    formatProviderPool(poolOf([cooling], 2)),
    `1 keys${SEPARATOR}1 failing${SEPARATOR}OPENCODE_GO_API_KEY quota_exhausted`,
  );
  // status is the final fallback when the key carries neither a reason nor a code.
  assert.equal(
    formatProviderPool(poolOf([{ ...cooling, lastErrorCode: null }], 2)),
    `1 keys${SEPARATOR}1 failing${SEPARATOR}OPENCODE_GO_API_KEY error`,
  );
  assert.equal(
    formatProviderPool(poolOf([{ ...cooling, lastErrorReason: "workspace over budget" }], 2)),
    `1 keys${SEPARATOR}1 failing${SEPARATOR}OPENCODE_GO_API_KEY workspace over budget`,
  );
  assert.equal(
    formatProviderPool(poolOf([{ ...cooling, lastErrorReason: "workspace over budget", cooldownUntil: "2026-11-13T14:30:00Z" }], 2)),
    `1 keys${SEPARATOR}1 failing${SEPARATOR}OPENCODE_GO_API_KEY workspace over budget${SEPARATOR}until 2026-11-13T14:30:00Z`,
  );
});

const bucket = (
  bucketId: string,
  remainingFraction: number,
  resetTime: string | null,
  window = "weekly",
  group = "Gemini Models",
): QuotaBucket => ({ bucketId, group, window, remainingFraction, resetTime });

test("formatQuota renders the two tightest buckets and omits an absent reset time", () => {
  const quota = {
    source: "daemon" as const,
    buckets: [
      bucket("gemini-weekly", 0.15905188, "2026-11-14T10:12:32Z"),
      bucket("3p-weekly", 0.82, "2026-11-14T11:00:00Z"),
      bucket("gemini-argon-wtu-weekly", 0.03, "2026-11-14T10:09:42Z"),
      bucket("gemini-5h", 0.44, null, "5h"),
      bucket("3p-5h", 0.91, null, "5h"),
    ],
  };
  assert.equal(
    formatQuota(quota),
    `gemini-argon-wtu-weekly 3% @ 2026-11-14T10:09:42Z${SEPARATOR}gemini-weekly 16% @ 2026-11-14T10:12:32Z`,
  );

  assert.equal(formatQuota({ source: "env", buckets: [bucket("gemini-5h", 0.335, null, "5h")] }), "gemini-5h 34%");

  // An exact tie is broken by bucket id, never by the order the RPC happened to list them in.
  const tied = {
    source: "env" as const,
    buckets: [bucket("zz-weekly", 0.5, null), bucket("aa-weekly", 0.5, null)],
  };
  assert.equal(formatQuota(tied), `aa-weekly 50%${SEPARATOR}zz-weekly 50%`);

  assert.equal(formatQuota(null), null);
  assert.equal(formatQuota({ source: "daemon", buckets: [] }), null);
});

const QUOTA_BODY = {
  response: {
    description: "Quota summary",
    groups: [
      {
        displayName: "Gemini Models",
        description: "Google models",
        buckets: [
          {
            bucketId: "gemini-weekly",
            displayName: "Weekly Limit Remaining",
            description: "Resets weekly",
            window: "weekly",
            remainingFraction: 0.15905188,
            resetTime: "2026-11-14T10:12:32Z",
          },
        ],
      },
      {
        displayName: "Third Party Models",
        description: "Partner models",
        buckets: [
          {
            bucketId: "3p-weekly",
            displayName: "Weekly Limit Remaining",
            description: "Resets weekly",
            window: "weekly",
            remainingFraction: 0.82,
            resetTime: "2026-11-14T11:00:00Z",
          },
        ],
      },
    ],
  },
};

interface Fixture {
  port: number;
  hits: () => number;
}

/**
 * A real loopback server, because the probe's budget behaviour lives in fetch and an in-process
 * stub would never exercise the abort path.
 */
const startServer = async (
  t: TestContext,
  handler: (request: http.IncomingMessage, response: http.ServerResponse) => void,
): Promise<Fixture> => {
  let hits = 0;
  const server = http.createServer((request, response) => {
    hits += 1;
    handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const close = async (): Promise<void> => {
    // An aborted request can leave a half-open socket that `close` alone would wait on forever.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  t.after(close);
  return { port, hits: () => hits };
};

const writeHub = (hubDir: string, port: number, csrfToken: string, pid: number): void => {
  fs.writeFileSync(
    path.join(hubDir, `hub_${port}.json`),
    JSON.stringify({ pid, httpsPort: port + 1, httpPort: port, lsVersion: "2.31.2", csrfToken }),
    "utf8",
  );
};

/** The env layer wins over everything else, so a stray key on the host would mask the daemon path. */
const withoutEndpointEnv = async <T>(action: () => Promise<T>): Promise<T> => {
  const saved = process.env.ANTIGRAVITY_ENDPOINT_URL;
  delete process.env.ANTIGRAVITY_ENDPOINT_URL;
  try {
    return await action();
  } finally {
    if (saved !== undefined) process.env.ANTIGRAVITY_ENDPOINT_URL = saved;
  }
};

test("probeAntigravityQuota reads the live daemon descriptor and parses its buckets", async (t) => {
  const { hubDir } = sandbox(t);
  const csrfToken = "50db1f6b-quota-probe-fixture";
  const server = await startServer(t, (request, response) => {
    if (request.method !== "POST" || request.url !== QUOTA_PATH || request.headers["x-codeium-csrf-token"] !== csrfToken) {
      response.writeHead(403).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(QUOTA_BODY));
  });
  writeHub(hubDir, server.port, csrfToken, process.pid);

  const quota = await withoutEndpointEnv(() => probeAntigravityQuota({ hubDir, timeoutMs: 2_000 }));

  assert.ok(quota);
  assert.equal(quota.source, "daemon");
  assert.deepEqual(quota.buckets, [
    {
      bucketId: "gemini-weekly",
      group: "Gemini Models",
      window: "weekly",
      remainingFraction: 0.15905188,
      resetTime: "2026-11-14T10:12:32Z",
    },
    {
      bucketId: "3p-weekly",
      group: "Third Party Models",
      window: "weekly",
      remainingFraction: 0.82,
      resetTime: "2026-11-14T11:00:00Z",
    },
  ]);
  assert.equal(formatQuota(quota), `gemini-weekly 16% @ 2026-11-14T10:12:32Z${SEPARATOR}3p-weekly 82% @ 2026-11-14T11:00:00Z`);
  assert.ok(server.hits() > 0, "the daemon layer must reach the server, not short-circuit");
});

test("probeAntigravityQuota reports the env source for an explicit endpoint", async (t) => {
  const { hubDir } = sandbox(t);
  const csrfToken = "explicit-endpoint-fixture";
  const server = await startServer(t, (request, response) => {
    if (request.headers["x-codeium-csrf-token"] !== csrfToken) {
      response.writeHead(403).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(QUOTA_BODY));
  });

  const quota = await probeAntigravityQuota({
    hubDir,
    endpointUrl: `http://127.0.0.1:${server.port}`,
    csrfToken,
    timeoutMs: 2_000,
  });

  assert.equal(quota?.source, "env");
  assert.equal(quota?.buckets.length, 2);
});

test("probeAntigravityQuota resolves null against a refusing daemon and a dead pid", async (t) => {
  const { hubDir } = sandbox(t);
  const server = await startServer(t, (_request, response) => {
    response.writeHead(403).end();
  });
  writeHub(hubDir, server.port, "rejected-token", process.pid);
  // A crashed daemon's descriptor outlives it: its dead pid must stop the probe before the fetch.
  writeHub(hubDir, server.port + 1, "rejected-token", DEAD_PID);

  // Kept under the discovery floor so the host's real language server cannot answer for the fixture.
  const quota = await withoutEndpointEnv(() => probeAntigravityQuota({ hubDir, timeoutMs: 300 }));
  assert.equal(quota, null);
});

test("probeAntigravityQuota honours its budget when the server never answers", async (t) => {
  const { hubDir } = sandbox(t);
  const server = await startServer(t, () => {
    // A request nobody ever answers: only the abort can end this probe.
  });
  writeHub(hubDir, server.port, "stalled-token", process.pid);

  const startedAt = Date.now();
  const quota = await withoutEndpointEnv(() => probeAntigravityQuota({ hubDir, timeoutMs: 300 }));
  const elapsed = Date.now() - startedAt;

  assert.equal(quota, null);
  assert.ok(elapsed < 2_000, `probe should give up near its budget, took ${elapsed}ms`);
});

test("a zero budget probes nothing at all", async (t) => {
  const { hubDir } = sandbox(t);
  const server = await startServer(t, () => {
    // Reached only if the zero budget were ignored.
  });

  const startedAt = Date.now();
  const quota = await probeAntigravityQuota({
    hubDir,
    endpointUrl: `http://127.0.0.1:${server.port}`,
    csrfToken: "zero-budget-fixture",
    timeoutMs: 0,
  });

  assert.equal(quota, null);
  assert.equal(server.hits(), 0, "a zero budget must not reach the server");
  assert.ok(Date.now() - startedAt < 1_000);
});


test("a bucket with no usable remainingFraction is dropped, not rendered as 0%", async (t) => {
  const { hubDir } = sandbox(t);
  const csrfToken = "unmeasured-bucket-fixture";
  const buckets = [
    { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.82 },
    { bucketId: "gemini-unknown", window: "weekly" },
    { bucketId: "gemini-text", window: "weekly", remainingFraction: "0.5" },
    { bucketId: "gemini-spent", window: "weekly", remainingFraction: 0 },
  ];
  const server = await startServer(t, (request, response) => {
    if (request.headers["x-codeium-csrf-token"] !== csrfToken) {
      response.writeHead(403).end();
      return;
    }
    response
      .writeHead(200, { "Content-Type": "application/json" })
      .end(JSON.stringify({ response: { groups: [{ displayName: "Gemini Models", buckets }] } }));
  });

  const quota = await probeAntigravityQuota({
    hubDir,
    endpointUrl: `http://127.0.0.1:${server.port}`,
    csrfToken,
    timeoutMs: 2_000,
  });

  // A reported 0 is a real reading and survives; a missing or non-numeric one is not a reading at all.
  assert.deepEqual(
    quota?.buckets.map((entry) => [entry.bucketId, entry.remainingFraction]),
    [
      ["gemini-weekly", 0.82],
      ["gemini-spent", 0],
    ],
  );
  assert.equal(formatQuota(quota), `gemini-spent 0%${SEPARATOR}gemini-weekly 82%`);
});

test("a quota body whose every bucket is unmeasured reports no data", async (t) => {
  const { hubDir } = sandbox(t);
  const csrfToken = "all-unmeasured-fixture";
  const server = await startServer(t, (_request, response) => {
    response
      .writeHead(200, { "Content-Type": "application/json" })
      .end(
        JSON.stringify({
          response: {
            groups: [{ displayName: "Gemini Models", buckets: [{ bucketId: "gemini-weekly", window: "weekly" }] }],
          },
        }),
      );
  });

  // Below the discovery floor, so the host's own language server cannot answer for the fixture.
  const quota = await probeAntigravityQuota({
    hubDir,
    endpointUrl: `http://127.0.0.1:${server.port}`,
    csrfToken,
    timeoutMs: 300,
  });
  assert.equal(quota, null);
});

test("discoverOnPosix matches the exact pid instead of prefix-matching longer pids", { skip: process.platform === "win32" }, async (t) => {
  const { dir, hubDir } = sandbox(t);
  const csrfToken = "posix-exact-pid-fixture";

  const unrelated = await startServer(t, (_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(QUOTA_BODY));
  });
  const target = await startServer(t, (request, response) => {
    if (request.headers["x-codeium-csrf-token"] !== csrfToken) {
      response.writeHead(403).end();
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(QUOTA_BODY));
  });

  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const pgrepPath = path.join(binDir, "pgrep");
  const ssPath = path.join(binDir, "ss");
  fs.writeFileSync(pgrepPath, `#!/bin/sh\necho "123 language_server --csrf_token ${csrfToken}"\n`, { mode: 0o755 });
  fs.writeFileSync(
    ssPath,
    [
      "#!/bin/sh",
      `echo 'LISTEN 0 128 127.0.0.1:${unrelated.port} 0.0.0.0:* users:(("other-service",pid=1234,fd=5))'`,
      `echo 'LISTEN 0 128 127.0.0.1:${target.port} 0.0.0.0:* users:(("language_server",pid=123,fd=6))'`,
    ].join("\n") + "\n",
    { mode: 0o755 },
  );

  const savedPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ""}`;
  t.after(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  });

  const quota = await withoutEndpointEnv(() => probeAntigravityQuota({ hubDir, timeoutMs: 2_000 }));
  assert.ok(quota);
  assert.equal(quota.source, "process");
  assert.equal(unrelated.hits(), 0, "must not probe a process whose pid merely shares a prefix");
  assert.equal(target.hits(), 1, "must probe the exact matching pid");
});


const OPENCODE_USAGE = {
  usage: {
    rolling: { status: "ok", percent: 0, resetsAt: "2026-11-14T01:34:49.530Z" },
    weekly: { status: "ok", percent: 12, resetsAt: "2026-11-16T00:00:00.000Z" },
    monthly: { status: "ok", percent: 47.5, resetsAt: "2026-12-13T20:26:23.000Z" },
  },
};

/** One shot then close: a lingering listener would keep the test runner's event loop alive. */
const serveOnce = async (
  t: TestContext,
  body: unknown,
  status = 200,
): Promise<string> => {
  const server = http.createServer((_req, res) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

test("probeOpenCodeQuota parses the three windows and keeps their percentages verbatim", async (t) => {
  const url = await serveOnce(t, OPENCODE_USAGE);
  const quota = await probeOpenCodeQuota({ openCodeUrl: url, openCodeKey: "oc_sk_test", timeoutMs: 2000 });
  assert.deepEqual(quota, {
    windows: [
      { window: "rolling", usedPercent: 0, resetsAt: "2026-11-14T01:34:49.530Z" },
      { window: "weekly", usedPercent: 12, resetsAt: "2026-11-16T00:00:00.000Z" },
      { window: "monthly", usedPercent: 47.5, resetsAt: "2026-12-13T20:26:23.000Z" },
    ],
  });
});

test("probeOpenCodeQuota reports no data rather than zeroes for a bad key or an unknown shape", async (t) => {
  const unauthorised = await serveOnce(t, { error: "Unauthorized" }, 401);
  assert.equal(
    await probeOpenCodeQuota({ openCodeUrl: unauthorised, openCodeKey: "oc_sk_bad" }),
    null,
  );

  const unknown = await serveOnce(t, { something: "else" });
  assert.equal(await probeOpenCodeQuota({ openCodeUrl: unknown, openCodeKey: "oc_sk_test" }), null);

  assert.equal(await probeOpenCodeQuota({ openCodeUrl: unauthorised, openCodeKey: "" }), null);
});

test("a zero timeout never waits for an OpenCode answer", async (t) => {
  const url = await serveOnce(t, OPENCODE_USAGE);
  const startedAt = Date.now();
  const quota = await probeOpenCodeQuota({ openCodeUrl: url, openCodeKey: "oc_sk_test", timeoutMs: 0 });
  assert.equal(quota, null);
  assert.ok(Date.now() - startedAt < 1_000, "a zero budget must abort at once");
});

test("formatOpenCodeQuota leads with the tightest window and caps at two segments", () => {
  const quota: OpenCodeQuota = {
    windows: [
      { window: "rolling", usedPercent: 0, resetsAt: null },
      { window: "weekly", usedPercent: 12, resetsAt: null },
      { window: "monthly", usedPercent: 47.5, resetsAt: null },
    ],
  };
  // Rounded, tightest first: the window about to bite is what a dispatch reads.
  assert.equal(formatOpenCodeQuota(quota), `monthly 48%${SEPARATOR}weekly 12%`);
  assert.equal(formatOpenCodeQuota(null), null);
  assert.equal(formatOpenCodeQuota({ windows: [] }), null);
});

test("readProviderPool reads opencode-go entries by provider name", (t) => {
  const { authPath } = sandbox(t);
  fs.writeFileSync(
    authPath,
    JSON.stringify({
      version: 3,
      credential_pool: {
        "opencode-go": [keyRecord({ label: "OPENCODE_GO_API_KEY", source: "env:OPENCODE_GO_API_KEY", request_count: 4 })],
      },
    }),
    "utf8",
  );
  const pool = readProviderPool("opencode-go", { authPath });
  assert.ok(pool);
  assert.equal(pool.keys.length, 1);
  assert.equal(pool.requested, 4);
  assert.equal(JSON.stringify(pool).includes(FINGERPRINT), false);
  // The provider name is the lookup key, so a pool that only holds another provider reads as absent.
  assert.equal(readProviderPool("clinepass", { authPath }), null);
});


test("probeOpenCodeQuota falls back to Hermes' own .env when the process env is empty", async (t) => {
  // Node never loads .env: a probe that only read process.env reported null against the live
  // service even though `hermes auth` had written a working key.
  const previousHome = process.env.HERMES_HOME;
  const previousKey = process.env.OPENCODE_GO_API_KEY;
  const previousFallbackKey = process.env.OPENCODE_API_KEY;
  const { dir } = sandbox(t);
  fs.writeFileSync(path.join(dir, ".env"), '# comment\nOTHER=1\nOPENCODE_GO_API_KEY=oc_sk_from_file\n', "utf8");
  process.env.HERMES_HOME = dir;
  delete process.env.OPENCODE_GO_API_KEY;
  delete process.env.OPENCODE_API_KEY;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = previousHome;
    if (previousKey !== undefined) process.env.OPENCODE_GO_API_KEY = previousKey;
    if (previousFallbackKey !== undefined) process.env.OPENCODE_API_KEY = previousFallbackKey;
  });

  const seen: Array<string | undefined> = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(OPENCODE_USAGE));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const quota = await probeOpenCodeQuota({ openCodeUrl: url, timeoutMs: 2000 });
  assert.ok(quota, "the .env key must be picked up");
  assert.deepEqual(seen, ["Bearer oc_sk_from_file"]);
});

test("probeOpenCodeQuota falls back to OPENCODE_API_KEY in Hermes' own .env", async (t) => {
  const previousHome = process.env.HERMES_HOME;
  const previousKey = process.env.OPENCODE_GO_API_KEY;
  const previousFallbackKey = process.env.OPENCODE_API_KEY;
  const { dir } = sandbox(t);
  fs.writeFileSync(path.join(dir, ".env"), "OPENCODE_API_KEY=oc_sk_fallback_from_file\n", "utf8");
  process.env.HERMES_HOME = dir;
  delete process.env.OPENCODE_GO_API_KEY;
  delete process.env.OPENCODE_API_KEY;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = previousHome;
    if (previousKey !== undefined) process.env.OPENCODE_GO_API_KEY = previousKey;
    if (previousFallbackKey !== undefined) process.env.OPENCODE_API_KEY = previousFallbackKey;
  });

  const seen: Array<string | undefined> = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(OPENCODE_USAGE));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const quota = await probeOpenCodeQuota({ openCodeUrl: url, timeoutMs: 2000 });
  assert.ok(quota, "the fallback .env key must be picked up");
  assert.deepEqual(seen, ["Bearer oc_sk_fallback_from_file"]);
});

test("evaluateMonthlyPace blocks above cap and ignores day-1 spikes or missing windows", () => {
  const dayMs = 24 * 60 * 60 * 1000;
  const nowMs = Date.parse("2026-12-23T14:00:00.000Z");

  const hot: OpenCodeQuota = {
    windows: [{ window: "monthly", usedPercent: 51, resetsAt: new Date(nowMs + 21 * dayMs).toISOString() }],
  };
  const blocked = evaluateMonthlyPace(hot, { nowMs });
  assert.ok(blocked);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.maxPacePct, DEFAULT_MAX_MONTHLY_PACE_PCT);
  assert.equal(Math.round(blocked.projectedPercent), 170);

  const steady: OpenCodeQuota = {
    windows: [{ window: "monthly", usedPercent: 30, resetsAt: new Date(nowMs + 21 * dayMs).toISOString() }],
  };
  const allowed = evaluateMonthlyPace(steady, { nowMs });
  assert.ok(allowed);
  assert.equal(allowed.allowed, true);
  assert.equal(Math.round(allowed.projectedPercent), 100);

  const dayOne: OpenCodeQuota = {
    windows: [{ window: "monthly", usedPercent: 5, resetsAt: new Date(nowMs + 29.5 * dayMs).toISOString() }],
  };
  assert.equal(evaluateMonthlyPace(dayOne, { nowMs }), null);

  assert.equal(evaluateMonthlyPace(null, { nowMs }), null);
  assert.equal(
    evaluateMonthlyPace({ windows: [{ window: "weekly", usedPercent: 95, resetsAt: new Date(nowMs + 2 * dayMs).toISOString() }] }, { nowMs }),
    null,
  );
  assert.equal(
    evaluateMonthlyPace({ windows: [{ window: "monthly", usedPercent: 90, resetsAt: "not-a-date" }] }, { nowMs }),
    null,
  );
});

test("resolveMaxMonthlyPacePct uses default on blank or invalid values", () => {
  assert.equal(resolveMaxMonthlyPacePct(undefined), DEFAULT_MAX_MONTHLY_PACE_PCT);
  assert.equal(resolveMaxMonthlyPacePct(""), DEFAULT_MAX_MONTHLY_PACE_PCT);
  assert.equal(resolveMaxMonthlyPacePct("abc"), DEFAULT_MAX_MONTHLY_PACE_PCT);
  assert.equal(resolveMaxMonthlyPacePct("0"), DEFAULT_MAX_MONTHLY_PACE_PCT);
  assert.equal(resolveMaxMonthlyPacePct("135"), 135);
});

test("openCodeGoProvider skips monthly pace gate for free models", async () => {
  assert.equal(isOpenCodeFreeModel("subq-savant-1.4-free"), true);
  assert.equal(isOpenCodeFreeModel("deepseek-v4.1-flash"), false);
  let probed = false;
  const verdict = await openCodeGoProvider.checkGate({
    model: "subq-savant-1.4-free",
    quotaProbe: async () => {
      probed = true;
      return null;
    },
  });
  assert.deepEqual(verdict, { allowed: true });
  assert.equal(probed, false);
});

test("getQuotaProvider resolves registered providers case-insensitively and skips unknown ones", () => {
  assert.equal(getQuotaProvider("opencode-go")?.id, "opencode-go");
  assert.equal(getQuotaProvider("  OpenRouter ")?.id, "openrouter");
  assert.equal(getQuotaProvider("anthropic"), null);
  assert.equal(getQuotaProvider(""), null);
  assert.equal(getQuotaProvider(null), null);
});

test("openrouter helpers classify free models, format key telemetry, and gate free/paid quotas", () => {
  assert.equal(isOpenRouterFreeModel("meta-llama/llama-3.3-70b-instruct:free"), true);
  assert.equal(isOpenRouterFreeModel("openrouter/free"), true);
  assert.equal(isOpenRouterFreeModel("deepseek/deepseek-chat"), false);
  assert.equal(isOpenRouterFreeModel(undefined), false);

  const freeWithQuota: OpenRouterKeyInfo = {
    isFreeTier: false,
    usage: 0,
    limit: 0,
    limitRemaining: 0,
    resetInterval: "daily",
    resetsAt: "2026-12-24T00:00:00.000Z",
    freeDailyRequests: { used: 12, limit: 1000, remaining: 988 },
    label: "free-only-key",
  };
  assert.deepEqual(
    evaluateOpenRouterGate(freeWithQuota, { model: "google/gemma-3-27b-it:free" }),
    { allowed: true },
  );
  assert.equal(
    formatOpenRouterKeyInfo(freeWithQuota, "google/gemma-3-27b-it:free"),
    "free 988/1000 left",
  );

  const exhaustedFree: OpenRouterKeyInfo = {
    ...freeWithQuota,
    freeDailyRequests: { used: 1000, limit: 1000, remaining: 0 },
  };
  const freeBlocked = evaluateOpenRouterGate(exhaustedFree, { model: "openrouter/free" });
  assert.ok(freeBlocked);
  assert.equal(freeBlocked.allowed, false);
  assert.match(freeBlocked.reason ?? "", /1000\/1000 used/);

  const exhaustedPaid: OpenRouterKeyInfo = {
    isFreeTier: false,
    usage: 10,
    limit: 10,
    limitRemaining: 0,
    resetInterval: "daily",
    resetsAt: "2026-12-24T00:00:00.000Z",
    freeDailyRequests: null,
    label: "paid-key",
  };
  const blocked = evaluateOpenRouterGate(exhaustedPaid, { model: "anthropic/claude-sonnet-4" });
  assert.ok(blocked);
  assert.equal(blocked.allowed, false);
  assert.match(blocked.reason ?? "", /\$0\.00 of \$10\.00/);
  assert.match(blocked.reason ?? "", /resets 2026-12-24T00:00:00\.000Z/);
  assert.equal(formatOpenRouterKeyInfo(exhaustedPaid, "anthropic/claude-sonnet-4"), "$0.00 left of $10.00");

  const uncapped: OpenRouterKeyInfo = {
    isFreeTier: false,
    usage: 4.25,
    limit: null,
    limitRemaining: null,
    resetInterval: null,
    resetsAt: null,
    freeDailyRequests: null,
    label: "main",
  };
  assert.deepEqual(evaluateOpenRouterGate(uncapped, { model: "openai/gpt-4.1" }), { allowed: true });
  assert.equal(formatOpenRouterKeyInfo(uncapped, "openai/gpt-4.1"), "$4.25 used");
  assert.equal(formatOpenRouterKeyInfo(uncapped, "meta-llama/llama-3.3-70b-instruct:free"), "free model (1k/d tier)");
  assert.equal(evaluateOpenRouterGate(null, { model: "openai/gpt-4.1" }), null);
});

test("probeOpenRouterKey parses /api/v1/key and fails open on missing key or non-200", async (t) => {
  const seen: string[] = [];
  let status = 200;
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""}`);
    res.writeHead(status, { "Content-Type": "application/json" });
    if (status !== 200) {
      res.end(JSON.stringify({ error: { message: "forbidden" } }));
      return;
    }
    res.end(
      JSON.stringify({
        data: {
          label: "sk-or-test",
          is_free_tier: false,
          usage: 2.5,
          limit: 20,
          limit_remaining: 17.5,
          effective_budget: {
            limit_usd: 15,
            remaining_usd: 12.5,
            reset_interval: "daily",
            resets_at: "2026-12-24T00:00:00.000Z",
          },
          free_model_daily_requests: {
            used: 4,
            limit: 1000,
            remaining: 996,
          },
        },
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const info = await probeOpenRouterKey({ openRouterUrl: url, openRouterKey: "sk-or-v1-test", timeoutMs: 2000 });
  assert.deepEqual(info, {
    isFreeTier: false,
    usage: 2.5,
    limit: 15,
    limitRemaining: 12.5,
    resetInterval: "daily",
    resetsAt: "2026-12-24T00:00:00.000Z",
    freeDailyRequests: { used: 4, limit: 1000, remaining: 996 },
    label: "sk-or-test",
  });
  assert.deepEqual(seen, ["GET /api/v1/key Bearer sk-or-v1-test"]);

  status = 403;
  assert.equal(await probeOpenRouterKey({ openRouterUrl: url, openRouterKey: "sk-or-v1-test", timeoutMs: 2000 }), null);
});

test("readHermesConfigProvider reads active model.provider and ignores comments", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-config-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, "config.yaml");
  fs.writeFileSync(
    configPath,
    [
      "other:",
      "  provider: \"ignored\"",
      "model:",
      "  # provider: \"commented\"",
      "  provider: \"openrouter\" # active",
      "  default: \"deepseek/deepseek-chat\"",
    ].join("\n"),
    "utf8",
  );
  assert.equal(readHermesConfigProvider(configPath), "openrouter");
  assert.equal(readHermesConfigProvider(path.join(dir, "missing.yaml")), null);
});

test("POWERSHELL_DISCOVERY strips single and double quotes from --csrf_token", () => {
  const match = /\[regex\]::Match\(\$p\.CommandLine, '((?:[^']|'')+)'\)\.Groups\[1\]\.Value/.exec(
    POWERSHELL_DISCOVERY,
  );
  assert.ok(match, "expected single-quoted regex literal in POWERSHELL_DISCOVERY");
  // PowerShell escapes a literal single quote inside single-quoted strings by doubling it.
  const pattern = new RegExp(match[1].replace(/''/g, "'"));

  const cases = [
    ["language_server.exe --csrf_token my-token", "my-token"],
    ["language_server.exe --csrf_token=my-token", "my-token"],
    ['language_server.exe --csrf_token "my-token"', "my-token"],
    ['language_server.exe --csrf_token="my-token"', "my-token"],
    ["language_server.exe --csrf_token 'my-token'", "my-token"],
    ["language_server.exe --csrf_token='my-token'", "my-token"],
    ["language_server.exe --csrf_token 'abc-123' --port 9000", "abc-123"],
  ] as const;

  for (const [commandLine, expected] of cases) {
    assert.equal(pattern.exec(commandLine)?.[1], expected, commandLine);
  }
});

test(
  "discoverOnPosix strips matching single and double quotes from --csrf_token",
  { skip: process.platform === "win32" },
  async (t) => {
    const { dir, hubDir } = sandbox(t);
    const binDir = path.join(dir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const pgrepPath = path.join(binDir, "pgrep");
    const ssPath = path.join(binDir, "ss");

    let receivedToken: string | undefined;
    const server = await startServer(t, (request, response) => {
      receivedToken = request.headers["x-codeium-csrf-token"] as string | undefined;
      if (receivedToken !== "my-token") {
        response.writeHead(403).end();
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(QUOTA_BODY));
    });

    fs.writeFileSync(
      ssPath,
      `#!/bin/sh\nprintf 'LISTEN 0 128 127.0.0.1:${server.port} 0.0.0.0:* users:(("language_server",pid=4242,fd=3))\\n'\n`,
      { mode: 0o755 },
    );

    const savedPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${savedPath ?? ""}`;
    t.after(() => {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
    });

    const cases = [
      { flag: "--csrf_token 'my-token'", expected: "process" },
      { flag: "--csrf_token='my-token'", expected: "process" },
      { flag: '--csrf_token "my-token"', expected: "process" },
      { flag: '--csrf_token="my-token"', expected: "process" },
      { flag: "--csrf_token my-token", expected: "process" },
      { flag: "--csrf_token 'my-token\"", expected: null },
    ];

    for (const { flag, expected } of cases) {
      receivedToken = undefined;
      fs.writeFileSync(pgrepPath, `#!/bin/sh\nprintf "4242 /usr/bin/language_server %s\\n" "${flag.replace(/"/g, '\\"')}"\n`, {
        mode: 0o755,
      });
      const quota = await withoutEndpointEnv(() => probeAntigravityQuota({ hubDir, timeoutMs: 2_000 }));
      if (expected === null) {
        assert.equal(quota, null, `expected null for ${flag}`);
        assert.equal(receivedToken, undefined, `mismatched quotes must not send a request for ${flag}`);
      } else {
        assert.equal(quota?.source, expected, `expected ${expected} for ${flag}`);
        assert.equal(receivedToken, "my-token", `expected stripped token for ${flag}`);
      }
    }
  },
);
