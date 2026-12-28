import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isWindows } from "../src/exec.js";
import {
  DEFAULT_MODEL,
  dispatchHermesTask,
  execHermes,
  listHermesSessions,
  readSessionAfterRun,
  resolveHooksDir,
  type DispatchResult,
} from "../src/hermes-cli.js";
import { clearRunState, runLogPath } from "../src/run-registry.js";
import { makeBridgeHome } from "./bridge-home.js";
import { git, makeDispatchRepo, makeRepo } from "./hermes-cli-fixture.js";

const SESSIONS_SCHEMA = `CREATE TABLE sessions (
  id TEXT PRIMARY KEY, title TEXT, model TEXT, started_at INTEGER,
  message_count INTEGER, tool_call_count INTEGER, cwd TEXT, git_repo_root TEXT
)`;

const seedSessions = (home: string, rows: Array<[string, string | null, number, string | null]>): void => {
  const db = new DatabaseSync(path.join(home, "state.db"));
  db.exec(SESSIONS_SCHEMA);
  const insert = db.prepare(
    "INSERT INTO sessions (id, title, model, started_at, message_count, tool_call_count, cwd, git_repo_root) VALUES (?,?,?,?,?,?,?,?)",
  );
  for (const [id, model, startedAt, cwd] of rows) insert.run(id, "t", model, startedAt, 0, 0, cwd, cwd);
  db.close();
};

test("an absent session store lists nothing and is never created", async (t) => {
  const { home, available } = await makeBridgeHome(t);
  assert.equal(fs.existsSync(path.join(home, "state.db")), false, "the fixture must start empty");

  assert.deepEqual(await listHermesSessions({ limit: 5 }), []);
  assert.equal(
    fs.existsSync(path.join(home, "state.db")),
    false,
    "a read must not leave an empty store in the user's Hermes home",
  );
  // `available` only says whether the bridge could run: an absent store short-circuits before it.
  assert.equal(typeof available, "boolean");
});

test("listHermesSessions scopes to a cwd prefix without treating it as a pattern", async (t) => {
  const { home, available } = await makeBridgeHome(t);
  if (!available) return;

  const root = path.join(home, "proj_50%off");
  seedSessions(home, [
    ["exact", "m", 5, root],
    ["child", "m", 4, path.join(root, "sub")],
    // `_` and `%` are LIKE wildcards: unescaped, both of these would match.
    ["wildcard-underscore", "m", 3, path.join(home, "projX50Xoff", "sub")],
    ["wildcard-percent", "m", 2, path.join(home, "proj_50anything", "sub")],
    ["unrelated", "m", 1, path.join(home, "other")],
  ]);

  const rows = await listHermesSessions({ cwd: root, limit: 50 });
  assert.deepEqual(
    rows.map((row) => row.id).sort(),
    ["child", "exact"],
    `LIKE escaping must keep the prefix literal, got ${JSON.stringify(rows.map((row) => row.id))}`,
  );
  // The listing carries the fields the caller renders, newest first.
  assert.equal(rows[0].id, "exact");
  assert.equal(typeof rows[0].started_at, "number");
});

test("listHermesSessions matches a differently-cased cwd on Windows only", async (t) => {
  const { home, available } = await makeBridgeHome(t);
  if (!available) return;

  const root = path.join(home, "Proj");
  seedSessions(home, [["cased", "m", 1, root.toUpperCase()]]);

  const rows = await listHermesSessions({ cwd: root, limit: 5 });
  if (!isWindows) {
    assert.deepEqual(rows.map((row) => row.id), [], "case is significant where the filesystem says so");
    return;
  }
  assert.deepEqual(
    rows.map((row) => row.id),
    ["cased"],
    "a session anchored at the same path in another case is the same repository",
  );
});

test("a corrupt session store fails with a named error instead of an opaque one", async (t) => {
  const { home } = await makeBridgeHome(t);
  fs.writeFileSync(path.join(home, "state.db"), "not a database", "utf8");

  await assert.rejects(
    listHermesSessions({ limit: 5 }),
    /Could not read Hermes sessions from/,
    "a store the bridge cannot read must name itself, not leak a sqlite error",
  );
});

test("readSessionAfterRun reads the row through the bridge and never creates a store", async (t) => {
  const { home, available } = await makeBridgeHome(t);

  // No store at all: reported as unknown, and nothing may be created for the next reader.
  const missing = await readSessionAfterRun("sess-missing", home);
  assert.equal(missing.known, false);
  assert.equal(missing.compactionCount, 0);
  assert.equal(missing.tipSessionId, "sess-missing", "the requested id is the tip when nothing says otherwise");
  assert.equal(fs.existsSync(path.join(home, "state.db")), false, "a read must not create state.db");

  if (!available) return;

  const db = new DatabaseSync(path.join(home, "state.db"));
  db.exec(SESSIONS_SCHEMA);
  db.exec("ALTER TABLE sessions ADD COLUMN model_config TEXT");
  db.prepare(
    "INSERT INTO sessions (id, title, model, started_at, message_count, tool_call_count, cwd, git_repo_root, model_config) VALUES (?,?,?,?,?,?,?,?,?)",
  ).run(
    "sess-known",
    "t",
    DEFAULT_MODEL,
    1,
    0,
    0,
    home,
    home,
    JSON.stringify({ gateway_runtime: { provider: "opencode-go" } }),
  );
  db.close();

  const known = await readSessionAfterRun("sess-known", home);
  assert.equal(known.known, true, "a row with a model is a known session");
  assert.equal(known.model, DEFAULT_MODEL);
  assert.equal(known.provider, "opencode-go");
  assert.equal(known.fallbackActive, false);
});

test("subagent activity keeps a delegate_task window alive and stops with the run", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-subagent-poll-"));
  const bin = path.join(dir, "stub-hermes.mjs");
  // The child goes silent for longer than the inactivity timeout: only the poller can save it.
  fs.writeFileSync(
    bin,
    [
      'const emit = (value) => console.log(JSON.stringify(value));',
      'emit({ type: "system", session_id: "parent-run-1" });',
      'emit({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "call-delegate", name: "delegate_task", input: { tasks: [] } }] } });',
      'setTimeout(() => emit({ type: "result", result: "all subagents done", exit_code: 0 }), 1600);',
    ].join("\n"),
    "utf8",
  );
  const previousBin = process.env.HERMES_BIN;
  process.env.HERMES_BIN = bin;
  t.after(() => {
    if (previousBin === undefined) delete process.env.HERMES_BIN;
    else process.env.HERMES_BIN = previousBin;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const lines: string[] = [];
  let reads = 0;
  const outcome = await execHermes({
    args: [],
    cwd: dir,
    timeoutSeconds: 1,
    repoRoot: dir,
    env: process.env,
    log: { write: (batch) => void lines.push(...batch), close: async () => undefined },
    subagentPollMs: 100,
    subagentReadActivity: async (parentSessionId, sinceMessageId) => {
      reads += 1;
      const id = (sinceMessageId ?? 0) + 1;
      return {
        parentSessionId,
        baseline: sinceMessageId === null,
        cursor: id,
        children: [
          {
            id: "20260101_120000_abc123",
            title: "Subagent: audit the parser",
            startedAt: 1,
            done: false,
            endReason: null,
            messageCount: 1,
            toolCallCount: 1,
          },
        ],
        messages:
          sinceMessageId === null
            ? []
            : [
                {
                  id,
                  sessionId: "20260101_120000_abc123",
                  role: "assistant",
                  toolName: null,
                  preview: "step " + String(reads),
                },
              ],
      };
    },
  });

  assert.equal(outcome.timedOut, false, "a silent delegate_task window must not be killed as wedged");
  assert.equal(outcome.state.sessionId, "parent-run-1");
  assert.equal(reads > 1, true, "the poller repeated while the delegation was open");
  assert.equal(lines.includes("[Hermes:Subagent:abc123] started: audit the parser"), true);
  assert.equal(
    lines.filter((line) => line.startsWith("[Hermes:Subagent:abc123] step: ")).length >= 2,
    true,
    "every poll's new step reaches the run log",
  );

  const settledReads = reads;
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.equal(reads, settledReads, "a settled run leaves no poller behind");
});

test("an inherited core.hooksPath does not redirect the hook guard", async (t) => {
  const { repo } = await makeRepo(t);
  const sandboxHooks = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-worker-empty-hooks-"));
  t.after(() => fs.rmSync(sandboxHooks, { recursive: true, force: true }));

  // The worker points its own children at an empty hooks dir, and a nested run can inherit that.
  const previous = {
    GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
    GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0,
    GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0,
  };
  process.env.GIT_CONFIG_COUNT = "1";
  process.env.GIT_CONFIG_KEY_0 = "core.hooksPath";
  process.env.GIT_CONFIG_VALUE_0 = sandboxHooks;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  assert.equal(
    path.resolve(await resolveHooksDir(repo)),
    path.resolve(repo, ".git", "hooks"),
    "the guard must watch the repository's hooks, not the sandbox it hands its children",
  );
});

test("a delegation that starts before the session id lands on stderr still arms the poller", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-late-session-"));
  const bin = path.join(dir, "hermes-late.mjs");
  const previousBin = process.env.HERMES_BIN;
  const previousHome = process.env.HERMES_HOME;
  t.after(() => {
    if (previousBin === undefined) delete process.env.HERMES_BIN;
    else process.env.HERMES_BIN = previousBin;
    if (previousHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = previousHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(
    bin,
    [
      'process.stdout.write(JSON.stringify({ type: "tool_use", id: "del-1", name: "delegate_task", input: {} }) + "\\n");',
      'setTimeout(() => process.stderr.write("Session: parent-late\\n"), 30);',
      "setTimeout(() => {",
      '  process.stdout.write(JSON.stringify({ type: "result", result: "done", session_id: "parent-late" }) + "\\n");',
      "  process.exit(0);",
      "}, 2600);",
    ].join("\n"),
    "utf8",
  );
  process.env.HERMES_BIN = bin;
  process.env.HERMES_HOME = dir;

  let reads = 0;
  const outcome = await execHermes({
    args: [],
    cwd: dir,
    timeoutSeconds: 1,
    repoRoot: dir,
    env: process.env,
    subagentPollMs: 80,
    subagentReadActivity: async () => {
      reads += 1;
      return {
        parentSessionId: "parent-late",
        baseline: false,
        cursor: reads,
        children: [],
        messages: [
          {
            id: reads,
            sessionId: "20260101_120000_abc123",
            role: "assistant",
            toolName: null,
            preview: "step " + String(reads),
          },
        ],
      };
    },
  });

  assert.equal(reads > 0, true, "the poller must arm once the session id lands on stderr");
  assert.equal(outcome.timedOut, false, "subagent heartbeats must keep the inactivity timer alive");
  assert.equal(outcome.state.sessionId, "parent-late");
});

test("early CLI detach with open delegation skips verifyCommand and warns not to re-dispatch", async (t) => {
  const runId = `detach-${process.pid}-${Date.now().toString(36)}`;
  const { repo, home } = await makeDispatchRepo(t, { sessionId: "sess-detach" });
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-detach-stub-"));
  const prevHermesBin = process.env.HERMES_BIN;
  const verifyMarker = path.join(repo, "verify-ran.txt");

  const script = path.join(stubDir, "hermes.cjs");
  fs.writeFileSync(
    script,
    [
      'process.stderr.write("Session: sess-detach\\n");',
      'process.stdout.write(JSON.stringify({ type: "assistant", session_id: "sess-detach", message: { content: [{ type: "tool_use", id: "del-1", name: "delegate_task", input: {} }] } }) + "\\n");',
      // Exit abruptly without emitting a terminal `result` event or writing --usage-file.
      "process.exit(0);",
    ].join("\n"),
  );
  const bin = path.join(stubDir, process.platform === "win32" ? "hermes.cmd" : "hermes");
  fs.writeFileSync(
    bin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
  );
  if (process.platform !== "win32") fs.chmodSync(bin, 0o755);
  process.env.HERMES_BIN = bin;
  process.env.HERMES_HOME = home;
  t.after(() => {
    if (prevHermesBin === undefined) delete process.env.HERMES_BIN;
    else process.env.HERMES_BIN = prevHermesBin;
    fs.rmSync(stubDir, { recursive: true, force: true });
  });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Fan out work across subagents.",
    verifyCommand: `node -e "require('fs').writeFileSync('verify-ran.txt', 'yes')"`,
    runId,
    fastWaitSeconds: 120,
    sessionProbe: async () => ({
      reasoning: null,
      model: DEFAULT_MODEL,
      provider: "opencode-go",
      fallbackActive: false,
      known: true,
      tipSessionId: "sess-detach",
      compactionCount: 0,
      compactionSummary: null,
      lastAssistantSummary: null,
      activeSubagents: 2,
    }),
  })) as DispatchResult;

  assert.equal(result.success, false);
  assert.equal(result.detached, true);
  assert.equal(result.activeSubagents, 2);
  assert.equal(result.verifyExitCode, null, "verifyCommand must not run while gateway subagents are still active");
  assert.equal(fs.existsSync(verifyMarker), false, "verifyCommand must not execute at all on early detach");
  assert.match(result.message, /detached early/i);
  assert.match(result.message, /2 subagent\(s\)/i);
  assert.match(result.message, /Do NOT re-dispatch/i);
});

test("a previous turn's usage ledger is not read as the next turn's detach proof", async (t) => {
  const runId = `detach-turn2-${process.pid}-${Date.now().toString(36)}`;
  const { repo, home } = await makeDispatchRepo(t, { sessionId: "sess-detach-turn2" });
  const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-detach-turn2-stub-"));
  const prevHermesBin = process.env.HERMES_BIN;
  const marker = path.join(home, "turn-marker");
  const verifyCount = path.join(home, "verify-count");

  const script = path.join(stubDir, "hermes.cjs");
  fs.writeFileSync(
    script,
    [
      'const fs = require("node:fs");',
      'const argv = process.argv.slice(2);',
      'const usageFile = argv[argv.indexOf("--usage-file") + 1];',
      `const marker = ${JSON.stringify(marker)};`,
      "const first = !fs.existsSync(marker);",
      'if (first) fs.writeFileSync(marker, "1");',
      'process.stderr.write("Session: sess-detach-turn2\\n");',
      "if (first) {",
      '  fs.writeFileSync("out.txt", "bad\\n");',
      "  fs.writeFileSync(usageFile, JSON.stringify({ session_id: \"sess-detach-turn2\", model: " +
        JSON.stringify(DEFAULT_MODEL) +
        ", provider: \"opencode-go\", failed: false }));",
      "  process.stdout.write(JSON.stringify({ type: \"result\", result: \"wrote bad\", session_id: \"sess-detach-turn2\" }) + \"\\n\");",
      "} else {",
      "  // Turn 2 detaches after a tool call: no terminal result frame and no ledger of its own.",
      "  process.stdout.write(JSON.stringify({ type: \"tool_use\", id: \"c1\", name: \"terminal\", input: { command: \"echo hi\" } }) + \"\\n\");",
      "  process.exit(0);",
      "}",
    ].join("\n"),
  );
  const bin = path.join(stubDir, process.platform === "win32" ? "hermes.cmd" : "hermes");
  fs.writeFileSync(
    bin,
    process.platform === "win32"
      ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
  );
  if (process.platform !== "win32") fs.chmodSync(bin, 0o755);
  process.env.HERMES_BIN = bin;
  process.env.HERMES_HOME = home;
  t.after(() => {
    if (prevHermesBin === undefined) delete process.env.HERMES_BIN;
    else process.env.HERMES_BIN = prevHermesBin;
    fs.rmSync(stubDir, { recursive: true, force: true });
  });

  // Turn 1 fails verification; a second run would pass it, so only the detach verdict can fail this.
  fs.writeFileSync(
    path.join(repo, "verify.mjs"),
    [
      'import fs from "node:fs";',
      `const f = ${JSON.stringify(verifyCount)};`,
      'const n = fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0;',
      "fs.writeFileSync(f, String(n + 1));",
      "if (n === 0) process.exit(3);",
    ].join("\n"),
    "utf8",
  );
  await git(repo, ["add", "verify.mjs"]);
  await git(repo, ["commit", "-m", "add verify"]);

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Write out.txt.",
    verifyCommand: "node verify.mjs",
    maxTurns: 2,
    runId,
    fastWaitSeconds: 120,
    sessionProbe: async () => ({
      reasoning: null,
      model: DEFAULT_MODEL,
      provider: "opencode-go",
      fallbackActive: false,
      known: true,
      tipSessionId: "sess-detach-turn2",
      compactionCount: 0,
      compactionSummary: null,
      lastAssistantSummary: null,
      activeSubagents: 0,
    }),
  })) as DispatchResult;

  assert.equal(result.turns, 2, "the failed verification drove the second turn");
  assert.equal(result.detached, true, `turn 2 detached and must be reported: ${result.message}`);
  assert.equal(result.success, false);
  assert.match(result.warning ?? "", /detached early/i);
});

test("delegate_task tool_call_id is recorded and cleared on matching tool_result", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-tool-call-id-"));
  const bin = path.join(dir, "stub-hermes.mjs");
  fs.writeFileSync(
    bin,
    [
      'const emit = (value) => console.log(JSON.stringify(value));',
      'emit({ type: "system", session_id: "parent-call-id" });',
      'emit({ type: "tool_use", tool_call_id: "call_abc123", name: "delegate_task", input: { tasks: [] } });',
      'emit({ type: "tool_result", tool_call_id: "call_abc123", content: "done" });',
      'emit({ type: "result", result: "finished", exit_code: 0 });',
    ].join("\n"),
    "utf8",
  );
  const previousBin = process.env.HERMES_BIN;
  process.env.HERMES_BIN = bin;
  t.after(() => {
    if (previousBin === undefined) delete process.env.HERMES_BIN;
    else process.env.HERMES_BIN = previousBin;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const outcome = await execHermes({
    args: [],
    cwd: dir,
    timeoutSeconds: 10,
    repoRoot: dir,
    env: process.env,
    subagentPollMs: 100,
    subagentReadActivity: async () => {
      throw new Error("subagent poller should not stay armed after tool_result");
    },
  });

  assert.equal(outcome.state.delegations.size, 0, "matching tool_call_id result must clear the open delegation");
  assert.deepEqual(outcome.state.toolEvents, [
    { type: "tool_use", name: "delegate_task", detail: "call_abc123" },
  ]);
});
