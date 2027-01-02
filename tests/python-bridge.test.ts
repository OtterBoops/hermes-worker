import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/exec.js";
import {
  BRIDGE_SCRIPT,
  interruptHermesSession,
  runBridge,
  type InterruptSessionResult,
  type SubagentActivity,
} from "../src/python-bridge.js";
import { managePendingWrites, type PendingWritesResult, type SalvageOutcome } from "../src/memory-manager.js";
import { resolveHermesPython } from "../src/hermes-paths.js";
import { DatabaseSync } from "node:sqlite";
import { makeBridgeHome } from "./bridge-home.js";

const DELIMITER = "\n§\n";
const ALPHA = "Alpha topic: the widget lives in src/widget.ts and is covered by tests.";
const BETA = "Beta topic: deployment uses a self-hosted runner named runner-host.";

interface Sandbox {
  home: string;
  pending: string;
  write: (id: string, payload: Record<string, unknown>) => void;
  writeRaw: (id: string, raw: string) => void;
}

/**
 * The interpreter probe resolves against the real install, which is gone once HERMES_HOME moves, so
 * it runs once with the real env and is then pinned through HERMES_PYTHON.
 */
let resolvedPythonPath: string | null = null;

const interpreterPath = async (): Promise<string> => {
  resolvedPythonPath ??= await resolveHermesPython();
  return resolvedPythonPath;
};

const makeSandbox = async (t: TestContext): Promise<Sandbox> => {
  const python = await interpreterPath();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-bridge-home-"));
  const memories = path.join(home, "memories");
  const pending = path.join(home, "pending", "memory");
  fs.mkdirSync(memories, { recursive: true });
  fs.mkdirSync(pending, { recursive: true });
  fs.mkdirSync(path.join(home, "pending", "skills"), { recursive: true });
  fs.writeFileSync(path.join(memories, "MEMORY.md"), [ALPHA, BETA].join(DELIMITER), "utf8");
  fs.writeFileSync(path.join(memories, "USER.md"), "User profile entry.", "utf8");

  const previousHome = process.env.HERMES_HOME;
  const previousPython = process.env.HERMES_PYTHON;
  process.env.HERMES_PYTHON = python;
  process.env.HERMES_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = previousHome;
    if (previousPython === undefined) delete process.env.HERMES_PYTHON;
    else process.env.HERMES_PYTHON = previousPython;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const write = (id: string, payload: Record<string, unknown>): void => {
    fs.writeFileSync(
      path.join(pending, `${id}.json`),
      JSON.stringify({
        id,
        subsystem: "memory",
        action: payload.action ?? "batch",
        summary: `test record ${id}`,
        origin: "background_review",
        created_at: 1_700_000_000,
        payload,
      }),
      "utf8",
    );
  };

  const writeRaw = (id: string, raw: string): void => {
    fs.writeFileSync(path.join(pending, `${id}.json`), raw, "utf8");
  };

  return { home, pending, write, writeRaw };
};

const withPrivateTmp = (t: TestContext): string => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-bridge-tmp-"));
  const previous = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  process.env.TMPDIR = scratch;
  process.env.TEMP = scratch;
  process.env.TMP = scratch;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  return scratch;
};

test("the bridge script is rewritten after its temp dir disappears", async (t) => {
  const scratch = withPrivateTmp(t);
  const sandbox = await makeSandbox(t);

  const first = await runBridge<{ hermes_home: string }>({ op: "inspect" });
  assert.equal(path.resolve(first.hermes_home), path.resolve(sandbox.home));

  const scriptDirs = fs.readdirSync(scratch).filter((name) => name.startsWith("hermes-worker-script-"));
  assert.equal(scriptDirs.length, 1, "the bridge script lives in its own temp dir");
  fs.rmSync(path.join(scratch, scriptDirs[0]), { recursive: true, force: true });

  // A scratch cleaner can delete os.tmpdir() contents under a long-lived MCP process.
  const second = await runBridge<{ hermes_home: string }>({ op: "inspect" });
  assert.equal(path.resolve(second.hermes_home), path.resolve(sandbox.home));
});

test("a timeout is reported as a timeout, not as a non-zero exit", async (t) => {
  await makeSandbox(t);
  await assert.rejects(
    runBridge({ op: "inspect" }, { timeoutMs: 1 }),
    (error: Error) => {
      assert.match(error.message, /timed out after 1ms/);
      assert.doesNotMatch(error.message, /exited/);
      return true;
    },
  );
});

test("one unreadable record does not fail the whole listing", async (t) => {
  const sandbox = await makeSandbox(t);
  sandbox.writeRaw(
    "bad00001",
    JSON.stringify({
      id: "bad00001",
      subsystem: "memory",
      origin: "background_review",
      summary: "record with a corrupt payload",
      created_at: 1_700_000_001,
      payload: "not-an-object",
    }),
  );
  sandbox.write("0a000001", { action: "add", target: "memory", content: "A staged addition." });

  const listed = (await managePendingWrites({ action: "list", subsystem: "memory" })) as Extract<
    PendingWritesResult,
    { action: "list" | "preview" }
  >;
  assert.equal(listed.count, 2, "both records are reported");

  const bad = listed.records.find((record) => record.id === "bad00001");
  assert.ok(bad, "the unreadable record is still surfaced by id");
  assert.match(bad.summary, /unreadable/);
  assert.deepEqual(bad.ops, []);

  const ok = listed.records.find((record) => record.id === "0a000001");
  assert.ok(ok, "the readable record still lists its operations");
  assert.equal(ok.ops?.[0].content, "A staged addition.");
});

test("one unreadable record does not fail the whole diagnosis", async (t) => {
  const sandbox = await makeSandbox(t);
  sandbox.writeRaw(
    "bad00002",
    JSON.stringify({
      id: "bad00002",
      subsystem: "memory",
      origin: "background_review",
      summary: "record with a corrupt payload",
      created_at: 1_700_000_002,
      payload: ["not", "an", "object"],
    }),
  );
  sandbox.write("0a000002", { action: "add", target: "memory", content: "Another staged addition." });

  const diagnosis = await managePendingWrites({ action: "diagnose", subsystem: "memory" });
  assert.ok("counts" in diagnosis);
  assert.equal(diagnosis.records.length, 2);
  const bad = diagnosis.records.find((record) => record.id === "bad00002");
  assert.ok(bad);
  assert.match(bad.note ?? "", /unreadable/);
  assert.equal(diagnosis.counts.VALID, 1, "the readable record is still classified");
});

test("salvage never writes through a record id that is not a bare token", async (t) => {
  const sandbox = await makeSandbox(t);
  sandbox.writeRaw(
    "e0110001",
    JSON.stringify({
      id: "../escaped",
      subsystem: "memory",
      action: "batch",
      summary: "record whose id is a path",
      origin: "background_review",
      created_at: 1_700_000_003,
      payload: {
        action: "batch",
        target: "memory",
        operations: [
          {
            action: "patch",
            old_text: "self-hosted runner",
            content: "deployment runs behind Caddy",
            matched_entry: "Beta topic: stale copy of this entry.",
          },
        ],
      },
    }),
  );
  sandbox.write("a00d0001", {
    action: "batch",
    target: "memory",
    operations: [
      {
        action: "patch",
        old_text: "self-hosted runner",
        content: "deployment is behind Caddy",
        matched_entry: "Beta topic: stale copy of this entry.",
      },
    ],
  });

  const salvage = (await managePendingWrites({ action: "salvage", id: "all" })) as {
    outcomes: SalvageOutcome[];
  };
  assert.equal(
    fs.existsSync(path.join(sandbox.home, "pending", "escaped.json")),
    false,
    "an id read back from disk must never become a path outside the pending dir",
  );

  const skipped = salvage.outcomes.find((outcome) => outcome.id === "../escaped");
  if (skipped) {
    assert.equal(skipped.outcome, "unchanged");
    assert.match(skipped.message, /id/);
  }

  const rewritten = salvage.outcomes.find((outcome) => outcome.id === "a00d0001");
  assert.ok(rewritten, "the rest of the batch is still salvaged");
  assert.equal(rewritten.outcome, "rewritten");
  const onDisk = JSON.parse(fs.readFileSync(path.join(sandbox.pending, "a00d0001.json"), "utf8")) as {
    payload: { operations: Array<Record<string, unknown>> };
  };
  assert.equal(onDisk.payload.operations[0].matched_entry, BETA);
});

const SUBAGENT_SCHEMA = `
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, parent_session_id TEXT, source TEXT, title TEXT,
  started_at REAL, ended_at REAL, end_reason TEXT, message_count INTEGER, tool_call_count INTEGER
);
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, tool_name TEXT, content TEXT
)`;

/** One write connection per call: the bridge opens its own read-only handle alongside. */
const seedStore = (home: string, statements: (db: DatabaseSync) => void): void => {
  const db = new DatabaseSync(path.join(home, "state.db"));
  statements(db);
  db.close();
};

test("subagent activity baselines, then reports only the children's new messages", async (t) => {
  const { home, available } = await makeBridgeHome(t);
  if (!available) return;

  seedStore(home, (db) => {
    db.exec(SUBAGENT_SCHEMA);
    const session = db.prepare(
      "INSERT INTO sessions (id, parent_session_id, source, title, started_at, ended_at, message_count, tool_call_count) VALUES (?,?,?,?,?,?,?,?)",
    );
    session.run("parent-1", null, "cli", "the run", 1, null, 2, 0);
    session.run("20260101_120000_aaaaaa", "parent-1", "subagent", "Subagent: audit the parser", 2, null, 1, 1);
    session.run("20260101_120000_bbbbbb", "parent-1", "subagent", "Subagent: write the docs", 3, 9, 1, 0);
    // A sibling run's child shares the store but not the parent: it must never be reported here.
    session.run("parent-2", null, "cli", "another run", 4, null, 1, 0);
    session.run("20260101_120000_cccccc", "parent-2", "subagent", "Subagent: unrelated", 5, null, 1, 0);

    const message = db.prepare("INSERT INTO messages (session_id, role, tool_name, content) VALUES (?,?,?,?)");
    message.run("parent-1", "assistant", null, "the parent's own step");
    message.run("20260101_120000_aaaaaa", "tool", "read_file", '{"content": "1|export"}');
  });

  const baseline = await runBridge<SubagentActivity>({ op: "subagent_activity", parentSessionId: "parent-1" });
  assert.equal(baseline.baseline, true);
  assert.deepEqual(baseline.messages, [], "a baseline replays nothing");
  assert.equal(baseline.cursor > 0, true, "the baseline still hands back a cursor to poll from");
  assert.deepEqual(
    baseline.children.map((child) => [child.id, child.done, child.toolCallCount]).sort(),
    [
      ["20260101_120000_aaaaaa", false, 1],
      ["20260101_120000_bbbbbb", true, 0],
    ],
  );

  seedStore(home, (db) => {
    const message = db.prepare("INSERT INTO messages (session_id, role, tool_name, content) VALUES (?,?,?,?)");
    message.run("20260101_120000_aaaaaa", "assistant", null, "Found\ntwo candidates.");
    message.run("20260101_120000_cccccc", "tool", "terminal", "pnpm test");
  });

  const delta = await runBridge<SubagentActivity>({
    op: "subagent_activity",
    parentSessionId: "parent-1",
    sinceMessageId: baseline.cursor,
  });
  assert.equal(delta.baseline, false);
  assert.equal(delta.messages.length, 1, "only this parent's children are polled");
  assert.equal(delta.messages[0].sessionId, "20260101_120000_aaaaaa");
  assert.equal(delta.messages[0].preview, "Found two candidates.", "a tail line cannot carry newlines");
  assert.equal(delta.cursor > baseline.cursor, true);

  const idle = await runBridge<SubagentActivity>({
    op: "subagent_activity",
    parentSessionId: "parent-1",
    sinceMessageId: delta.cursor,
  });
  assert.deepEqual(idle.messages, []);
  assert.equal(idle.cursor, delta.cursor, "an idle poll must not move the cursor");

  // A resumed parent carries every earlier turn's children in this store: only this turn's count.
  const scoped = await runBridge<SubagentActivity>({
    op: "subagent_activity",
    parentSessionId: "parent-1",
    sinceMessageId: 0,
    sinceStartedAt: 2.5,
  });
  assert.deepEqual(
    scoped.children.map((child) => child.id),
    ["20260101_120000_bbbbbb"],
    "a child that started before the turn is never replayed",
  );
});

/** Runs the bridge script with the Gateway RPC modules stubbed in sys.modules, gateway "online". */
const runBridgeWithFakeGateway = async (
  t: TestContext,
  home: string,
  request: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  const python = await interpreterPath();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-bridge-fake-gw-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, "bridge.py");
  const launcher = path.join(dir, "launcher.py");
  const requestPath = path.join(dir, "request.json");
  const responsePath = path.join(dir, "response.json");
  fs.writeFileSync(script, BRIDGE_SCRIPT, "utf8");
  fs.writeFileSync(requestPath, JSON.stringify(request), "utf8");
  fs.writeFileSync(
    launcher,
    [
      "import runpy, sys, types",
      "rt = types.ModuleType('hermes_cli.gateway_runtime')",
      "rt.attachable = lambda discovery: True",
      "rt.discover_gateway_endpoint = lambda home, timeout=0.4: types.SimpleNamespace(endpoint='fake')",
      "gc = types.ModuleType('hermes_cli.gateway_client')",
      "class _Client:",
      "    async def __aenter__(self): return self",
      "    async def __aexit__(self, *args): return False",
      "    async def rpc(self, method, **kwargs):",
      "        if method == 'subagent.list':",
      "            return {'subagents': [{'subagent_id': 'gw-child-1', 'goal': 'gateway child', 'started_at': 2, 'status': 'running', 'tool_count': 2}]}",
      "        return {}",
      "gc.connect_gateway = lambda endpoint: _Client()",
      "sys.modules['hermes_cli.gateway_runtime'] = rt",
      "sys.modules['hermes_cli.gateway_client'] = gc",
      "target, request, response = sys.argv[1], sys.argv[2], sys.argv[3]",
      "sys.argv = [target, request, response]",
      "runpy.run_path(target, run_name='__main__')",
    ].join("\n"),
    "utf8",
  );
  const result = await run(
    python,
    ["-I", "-X", "utf8", launcher, script, requestPath, responsePath],
    {
      env: {
        ...process.env,
        HERMES_HOME: home,
        HERMES_AGENT_ROOT: path.join(home, "hermes-agent"),
        PYTHONIOENCODING: "utf-8",
        PYTHONUTF8: "1",
      },
      timeoutMs: 60_000,
    },
  );
  assert.equal(result.code, 0, result.stderr || result.stdout);
  return JSON.parse(fs.readFileSync(responsePath, "utf8")) as Record<string, unknown>;
};

type ScriptedGatewayError = string | { message: string; code?: string | number };

interface GatewayScenario {
  /** `session.resume` answers in order; a string or `{ raise }` raises instead of answering. */
  resume: Array<Record<string, unknown> | string | { raise: ScriptedGatewayError }>;
  interrupt?: Record<string, unknown> | string | { raise: ScriptedGatewayError };
  sessionInfo?: Record<string, unknown>;
  /** Raises from the fake client's `__aenter__`, after `attachable()` already said online. */
  connectError?: ScriptedGatewayError;
}

/**
 * Runs the bridge with a scripted fake Gateway: `resume` answers are consumed in order (a string
 * raises that reason), `interrupt` answers from the scenario, and every RPC is recorded.
 */
const runBridgeWithGatewayScenario = async (
  t: TestContext,
  home: string,
  request: Record<string, unknown>,
  scenario: GatewayScenario,
): Promise<{ response: Record<string, unknown>; calls: Array<{ method: string; params: Record<string, unknown> }> }> => {
  const python = await interpreterPath();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-bridge-gw-scenario-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, "bridge.py");
  const launcher = path.join(dir, "launcher.py");
  const requestPath = path.join(dir, "request.json");
  const responsePath = path.join(dir, "response.json");
  const scenarioPath = path.join(dir, "scenario.json");
  const callsPath = path.join(dir, "calls.jsonl");
  fs.writeFileSync(script, BRIDGE_SCRIPT, "utf8");
  fs.writeFileSync(requestPath, JSON.stringify(request), "utf8");
  fs.writeFileSync(scenarioPath, JSON.stringify(scenario), "utf8");
  fs.writeFileSync(
    launcher,
    [
      "import json, runpy, sys, types",
      "scenario = json.loads(open(sys.argv[4], encoding='utf-8').read())",
      "calls_log = sys.argv[5]",
      "def record(name, params):",
      "    with open(calls_log, 'a', encoding='utf-8') as f:",
      "        f.write(json.dumps({'method': name, 'params': {k: v for k, v in params.items() if k != 'omit_messages'}}) + '\\n')",
      "class _RPCError(Exception):",
      "    def __init__(self, message='', code=None):",
      "        super().__init__(message)",
      "        self.code = code",
      "def _scripted_error(value):",
      "    if isinstance(value, dict):",
      "        return _RPCError(str(value.get('message', '')), value.get('code'))",
      "    return _RPCError(str(value))",
      "def _raise_if_scripted(item):",
      "    if isinstance(item, str): raise _RPCError(item)",
      "    if isinstance(item, dict) and 'raise' in item: raise _scripted_error(item['raise'])",
      "class _Client:",
      "    resumes = 0",
      "    async def __aenter__(self):",
      "        if scenario.get('connectError'): raise _scripted_error(scenario['connectError'])",
      "        return self",
      "    async def __aexit__(self, *args): return False",
      "    async def rpc(self, method, **kwargs):",
      "        record(method, kwargs)",
      "        if method == 'session.resume':",
      "            items = scenario['resume']",
      "            idx = min(_Client.resumes, len(items) - 1)",
      "            _Client.resumes += 1",
      "            item = items[idx]",
      "            _raise_if_scripted(item)",
      "            return item",
      "        if method == 'session.info': return scenario.get('sessionInfo', {})",
      "        if method == 'session.interrupt':",
      "            item = scenario.get('interrupt', {})",
      "            _raise_if_scripted(item)",
      "            return item",
      "        if method == 'session.detach': return {'detached': True}",
      "        return {}",
      "rt = types.ModuleType('hermes_cli.gateway_runtime')",
      "rt.attachable = lambda discovery: True",
      "rt.discover_gateway_endpoint = lambda home, timeout=0.4: types.SimpleNamespace(endpoint='fake')",
      "gc = types.ModuleType('hermes_cli.gateway_client')",
      "gc.connect_gateway = lambda endpoint: _Client()",
      "sys.modules['hermes_cli.gateway_runtime'] = rt",
      "sys.modules['hermes_cli.gateway_client'] = gc",
      "target, request = sys.argv[1], sys.argv[2]",
      "sys.argv = [target, request, sys.argv[3]]",
      "runpy.run_path(target, run_name='__main__')",
    ].join("\n"),
    "utf8",
  );
  const result = await run(
    python,
    ["-I", "-X", "utf8", launcher, script, requestPath, responsePath, scenarioPath, callsPath],
    {
      env: {
        ...process.env,
        HERMES_HOME: home,
        HERMES_AGENT_ROOT: path.join(home, "hermes-agent"),
        PYTHONIOENCODING: "utf-8",
        PYTHONUTF8: "1",
      },
      timeoutMs: 60_000,
    },
  );
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const calls = fs.existsSync(callsPath)
    ? fs
        .readFileSync(callsPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> })
    : [];
  return { response: JSON.parse(fs.readFileSync(responsePath, "utf8")) as Record<string, unknown>, calls };
};

test("session_info reports the requested and the wire reasoning level from the gateway", async (t) => {
  const { home, available } = await makeBridgeHome(t);
  if (!available) return;

  const { response } = await runBridgeWithGatewayScenario(
    t,
    home,
    { op: "session_info", sessionId: "sess-effort" },
    {
      resume: [{}],
      sessionInfo: {
        model: "deepseek-v4.1-flash",
        provider: "opencode-go",
        reasoning_effort: "ultra",
        reasoning_effort_wire: "xhigh",
      },
    },
  );
  assert.equal(response.ok, true, JSON.stringify(response));
  const info = response.result as { reasoningEffort?: string; reasoningEffortWire?: string };
  assert.equal(info.reasoningEffort, "ultra");
  assert.equal(info.reasoningEffortWire, "xhigh");
});

test("interrupt_session stops a running gateway turn only after it goes idle", async (t) => {
  const { home, available } = await makeBridgeHome(t);
  if (!available) return;

  const { response, calls } = await runBridgeWithGatewayScenario(
    t,
    home,
    { op: "interrupt_session", sessionId: "sess-running" },
    {
      resume: [
        { running: true, execution_generation: 7, subscription_id: "sub-1" },
        { running: false, execution_generation: 7, subscription_id: "sub-2" },
      ],
      interrupt: { execution_state: "idle" },
    },
  );

  assert.equal(response.ok, true, JSON.stringify(response));
  const result = response.result as InterruptSessionResult;
  assert.equal(result.gateway, "online");
  assert.equal(result.interrupted, true);
  assert.equal(result.idle, true);
  assert.equal(result.reason, "interrupted");
  const interrupt = calls.find((call) => call.method === "session.interrupt");
  assert.equal(interrupt?.params.execution_generation, 7, "the interrupt names the generation it stopped");
  assert.equal(calls.some((call) => call.method === "session.detach"), true, "the probe detaches its subscription");
});

test("interrupt_session treats an idle or unknown session as nothing to stop", async (t) => {
  const { home, available } = await makeBridgeHome(t);
  if (!available) return;

  const idle = await runBridgeWithGatewayScenario(
    t,
    home,
    { op: "interrupt_session", sessionId: "sess-idle" },
    { resume: [{ running: false, execution_generation: 1, subscription_id: "sub-idle" }] },
  );
  assert.equal(idle.response.ok, true, JSON.stringify(idle.response));
  const idleResult = idle.response.result as InterruptSessionResult;
  assert.equal(idleResult.interrupted, false);
  assert.equal(idleResult.idle, true);
  assert.equal(idle.calls.some((call) => call.method === "session.interrupt"), false, "an idle session is not interrupted");

  const missing = await runBridgeWithGatewayScenario(
    t,
    home,
    { op: "interrupt_session", sessionId: "sess-missing" },
    { resume: ["not_found"] },
  );
  const missingResult = missing.response.result as InterruptSessionResult;
  assert.equal(missingResult.gateway, "online");
  assert.equal(missingResult.idle, true, "a session the gateway has no live route for is not running");
});

test("interrupt_session reports a gateway that refused the interrupt as not idle", async (t) => {
  const { home, available } = await makeBridgeHome(t);
  if (!available) return;

  const { response } = await runBridgeWithGatewayScenario(
    t,
    home,
    { op: "interrupt_session", sessionId: "sess-refused" },
    {
      resume: [{ running: true, execution_generation: 3, subscription_id: "sub-3" }],
      interrupt: "stale_generation",
    },
  );
  assert.equal(response.ok, true, JSON.stringify(response));
  const result = response.result as InterruptSessionResult;
  assert.equal(result.gateway, "online");
  assert.equal(result.interrupted, false);
  assert.equal(result.idle, false, "a refused interrupt leaves the turn running");
  assert.equal(result.reason, "stale_generation");
});

test("interrupt_session treats a missing gateway as unavailable and safe to revert", async (t) => {
  const { home, available } = await makeBridgeHome(t);
  if (!available) return;

  // With no runtime descriptor under this throwaway home, the gateway cannot be attached.
  const result = await runBridge<InterruptSessionResult>({ op: "interrupt_session", sessionId: "sess-no-gateway" });
  assert.equal(result.gateway, "unavailable", JSON.stringify(result));
  assert.equal(result.idle, true);
});

test("interrupt_session reports a failure after attach as online and not idle", async (t) => {
  const { home, available } = await makeBridgeHome(t);
  if (!available) return;

  const { response } = await runBridgeWithGatewayScenario(
    t,
    home,
    { op: "interrupt_session", sessionId: "sess-connect-fail" },
    {
      resume: [{}],
      connectError: "gateway connection refused",
    },
  );
  assert.equal(response.ok, true, JSON.stringify(response));
  const result = response.result as InterruptSessionResult;
  assert.equal(result.gateway, "online");
  assert.equal(result.interrupted, false);
  assert.equal(result.idle, false, "an attached gateway that fails later is never reported idle");
  assert.match(result.reason, /gateway connection refused/);
});

test("interrupt_session treats formatted not_found RPC errors as idle", async (t) => {
  const { home, available } = await makeBridgeHome(t);
  if (!available) return;

  const formatted = await runBridgeWithGatewayScenario(
    t,
    home,
    { op: "interrupt_session", sessionId: "sess-missing-formatted" },
    {
      resume: [{ raise: "RPCError(code='not_found', message='session has no live route')" }],
    },
  );
  assert.equal(formatted.response.ok, true, JSON.stringify(formatted.response));
  const formattedResult = formatted.response.result as InterruptSessionResult;
  assert.equal(formattedResult.gateway, "online");
  assert.equal(formattedResult.interrupted, false);
  assert.equal(formattedResult.idle, true, "a formatted RPC not_found means nothing is running");

  const coded = await runBridgeWithGatewayScenario(
    t,
    home,
    { op: "interrupt_session", sessionId: "sess-missing-coded" },
    {
      resume: [{ raise: { message: "session has no live route", code: "not_found" } }],
    },
  );
  assert.equal(coded.response.ok, true, JSON.stringify(coded.response));
  const codedResult = coded.response.result as InterruptSessionResult;
  assert.equal(codedResult.gateway, "online");
  assert.equal(codedResult.interrupted, false);
  assert.equal(codedResult.idle, true, "an exception whose .code names not_found means nothing is running");
});

test("interrupt_session detaches every subscription id minted by resume", async (t) => {
  const { home, available } = await makeBridgeHome(t);
  if (!available) return;

  const { response, calls } = await runBridgeWithGatewayScenario(
    t,
    home,
    { op: "interrupt_session", sessionId: "sess-multi-sub" },
    {
      resume: [
        { running: true, execution_generation: 4, subscription_id: "sub-1" },
        { running: false, execution_generation: 4, subscription_id: "sub-2" },
      ],
      interrupt: {},
    },
  );
  assert.equal(response.ok, true, JSON.stringify(response));
  const result = response.result as InterruptSessionResult;
  assert.equal(result.interrupted, true);
  assert.equal(result.idle, true);
  const detached = calls
    .filter((call) => call.method === "session.detach")
    .map((call) => call.params.subscription_id);
  assert.ok(detached.includes("sub-1"), `sub-1 was not detached: ${JSON.stringify(detached)}`);
  assert.ok(detached.includes("sub-2"), `sub-2 was not detached: ${JSON.stringify(detached)}`);
});

test("interruptHermesSession fails closed when the bridge cannot resolve an interpreter", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-bridge-no-python-"));
  const previousHome = process.env.HERMES_HOME;
  const previousPython = process.env.HERMES_PYTHON;
  process.env.HERMES_HOME = home;
  delete process.env.HERMES_PYTHON;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = previousHome;
    if (previousPython === undefined) delete process.env.HERMES_PYTHON;
    else process.env.HERMES_PYTHON = previousPython;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const result = await interruptHermesSession("sess-no-bridge");
  assert.equal(result.gateway, "unavailable");
  assert.equal(result.interrupted, false);
  assert.equal(result.idle, false, "a bridge failure must not masquerade as idle");
  assert.equal(result.reason.length > 0, true, "the failure reason is reported");
});

test("gateway subagent children do not suppress the message cursor", async (t) => {
  const { home, available } = await makeBridgeHome(t);
  if (!available) return;

  seedStore(home, (db) => {
    db.exec(SUBAGENT_SCHEMA);
    const session = db.prepare(
      "INSERT INTO sessions (id, parent_session_id, source, title, started_at, ended_at, message_count, tool_call_count) VALUES (?,?,?,?,?,?,?,?)",
    );
    session.run("parent-gw", null, "cli", "the run", 1, null, 1, 0);
    session.run("child-gw", "parent-gw", "subagent", "Subagent: child", 2, null, 1, 1);
    db.prepare("INSERT INTO messages (session_id, role, tool_name, content) VALUES (?,?,?,?)").run(
      "child-gw",
      "assistant",
      null,
      "step one",
    );
  });

  const response = await runBridgeWithFakeGateway(t, home, {
    op: "subagent_activity",
    parentSessionId: "parent-gw",
    sinceMessageId: 0,
  });
  assert.equal(response.ok, true, JSON.stringify(response));
  const activity = response.result as SubagentActivity;
  assert.equal(
    activity.children.some((child) => child.id === "gw-child-1"),
    true,
    "the gateway child list is still reported",
  );
  assert.equal(activity.messages.length, 1, "the message tail is read from the store even with a gateway");
  assert.equal(activity.cursor > 0, true, "the cursor advances from the store's message ids");
});

test("subagent polling returns an empty batch when there is no session store", async (t) => {
  const { home, available } = await makeBridgeHome(t);
  if (!available) return;
  assert.equal(fs.existsSync(path.join(home, "state.db")), false, "the fixture starts empty");

  const activity = await runBridge<SubagentActivity>({ op: "subagent_activity", parentSessionId: "parent-1" });
  assert.deepEqual(activity.children, []);
  assert.deepEqual(activity.messages, []);
  assert.equal(activity.baseline, true);
  assert.equal(
    fs.existsSync(path.join(home, "state.db")),
    false,
    "a read must never create the store it could not find",
  );
});

test("ID_PATTERN anchors the true end of string so trailing newlines are rejected", async () => {
  const patternLine = BRIDGE_SCRIPT.split("\n").find((line) => line.startsWith("ID_PATTERN = "));
  assert.equal(
    patternLine,
    String.raw`ID_PATTERN = re.compile(r"\A[A-Za-z0-9_-]+\Z")`,
    "Python re '$' matches before a trailing newline; use \\A and \\Z",
  );

  let python: string;
  try {
    python = await interpreterPath();
  } catch {
    return;
  }

  const checkIdStart = BRIDGE_SCRIPT.indexOf("def _check_id(value):");
  const checkIdEnd = BRIDGE_SCRIPT.indexOf("\n\ndef _ops(");
  const safeIdStart = BRIDGE_SCRIPT.indexOf("def _safe_record_id(rec):");
  const safeIdEnd = BRIDGE_SCRIPT.indexOf("\n\ndef _unreadable(");
  assert.ok(checkIdStart !== -1 && checkIdEnd > checkIdStart);
  assert.ok(safeIdStart !== -1 && safeIdEnd > safeIdStart);

  const snippet = [
    "import re",
    patternLine,
    BRIDGE_SCRIPT.slice(checkIdStart, checkIdEnd),
    BRIDGE_SCRIPT.slice(safeIdStart, safeIdEnd),
    'assert _check_id("abc") == "abc"',
    'assert _check_id("a_b-1") == "a_b-1"',
    'assert _check_id("all") == "all"',
    'assert _safe_record_id({"id": "abc"}) == "abc"',
    'assert _safe_record_id({"id": "all"}) is None',
    'assert _safe_record_id({"id": "abc\\n"}) is None',
    'assert _safe_record_id({"id": "\\nabc"}) is None',
    'assert _safe_record_id({"id": "../escaped"}) is None',
    "try:",
    '    _check_id("abc\\n")',
    '    raise AssertionError("_check_id accepted trailing newline")',
    "except ValueError:",
    "    pass",
  ].join("\n");

  const res = await run(python, ["-c", snippet], { timeoutMs: 10_000 });
  assert.equal(res.code, 0, res.stderr || res.stdout);
});
