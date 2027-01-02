import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { run } from "../src/exec.js";
import {
  HERMES_DISPATCH_FAILED_PREFIX,
  RUN_STATE_DIR,
  clearRunState,
  formatDispatchSentinel,
  formatFailedSentinel,
  readRunState,
  runLogPath,
  runStatePath,
  writeRunState,
} from "../src/run-registry.js";
import {
  buildDetailBlock,
  missingRecordGraceMs,
  recheckAbandoned,
  renderTelemetryTable,
  readTokens,
  type Telemetry,
} from "../src/wait.js";
import {
  NOISY_RESULT_TOOLS,
  createStreamFormatter,
  formatStreamLine,
  openRunLog,
} from "../src/run-log.js";

const D = "\u00b7";

/** The CLI as a caller runs it: a real child process, so exit codes and stream order are real too. */
const waitFor = (runId: string, env?: NodeJS.ProcessEnv): ReturnType<typeof run> =>
  run(process.execPath, ["--import", "tsx", "src/wait.ts", runId], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: env ? { ...process.env, ...env } : undefined,
    timeoutMs: 20_000,
  });

const baseTelemetry = (overrides: Partial<Telemetry> = {}): Telemetry => ({
  runId: "20261108234625-4u18",
  status: "SUCCESS",
  durationSeconds: "22.4",
  toolsCalled: 2,
  subagentsSpawned: 1,
  tokens: { input: 0, output: 0, cacheRead: 0, reasoning: 0, cacheWrite: 0, total: 0 },
  model: "",
  provider: "",
  modelFallback: false,
  costUsd: null,
  opencode: null,
  agyQuota: null,
  ...overrides,
});

const toolUse = (id: string, name: string, input: unknown): string =>
  JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name, input }] },
  });

const toolResult = (id: string, content: string): string =>
  JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
  });

test("the telemetry table is byte-exact for a fully populated record", () => {
  const table = renderTelemetryTable(
    baseTelemetry({
      tokens: { input: 111, output: 22, cacheRead: 7, reasoning: 0, cacheWrite: 3, total: 140 },
      model: "cline-pass/deepseek-v4.1-flash-1017",
      provider: "clinepass",
      costUsd: 0.000312,
      opencode: `ok ${D} 7 requests ${D} last ok 18:38`,
      agyQuota: `gemini-weekly 16% @ 2026-11-14T10:12:32Z ${D} gemini-5h 70% @ 2026-11-13T19:14:19Z`,
    }),
  );

  assert.deepEqual(table, [
    "[Hermes Dispatch Telemetry] SUCCESS",
    "| field | value |",
    "| --- | --- |",
    "| run | 20261108234625-4u18 |",
    "| duration | 22.4s |",
    "| tools | 2 |",
    "| subagents | 1 |",
    "| model | cline-pass/deepseek-v4.1-flash-1017 (clinepass) |",
    `| tokens | input 111 ${D} output 22 ${D} cache_read 7 ${D} reasoning 0 ${D} total 140 |`,
    "| cost_usd | 0.000312 |",
    `| opencode | ok ${D} 7 requests ${D} last ok 18:38 |`,
    `| agy_quota | gemini-weekly 16% @ 2026-11-14T10:12:32Z ${D} gemini-5h 70% @ 2026-11-13T19:14:19Z |`,
  ]);
});

test("a minimal record omits every optional row and keeps no legacy bullets", () => {
  const table = renderTelemetryTable(
    baseTelemetry({ runId: "run-min", durationSeconds: "0.0", toolsCalled: 0, subagentsSpawned: 0 }),
  );

  assert.deepEqual(table, [
    "[Hermes Dispatch Telemetry] SUCCESS",
    "| field | value |",
    "| --- | --- |",
    "| run | run-min |",
    "| duration | 0.0s |",
    "| tools | 0 |",
    "| subagents | 0 |",
    `| tokens | input 0 ${D} output 0 ${D} cache_read 0 ${D} reasoning 0 ${D} total 0 |`,
  ]);
  assert.equal(table.some((line) => line.startsWith("- ")), false, "no hyphen bullets remain");
  assert.equal(table.some((line) => /^=+$/.test(line)), false, "no rule separators remain");
  assert.equal(table.some((line) => /unavailable|n\/a/i.test(line)), false, "absent data prints no row");
});

test("FALLBACK and a half-known model still render one model row", () => {
  const table = renderTelemetryTable(baseTelemetry({ model: "m", modelFallback: true }));
  assert.ok(table.includes("| model | m (unknown) FALLBACK |"));
  assert.equal(table.filter((line) => line.startsWith("| model |")).length, 1);
});

test("a reported total wins and reasoning or cache_write never inflate it", () => {
  const reported = readTokens({ input: 10, output: 5, cache_read: 2, total: 999 });
  assert.equal(reported.total, 999);

  const derived = readTokens({
    input: 10,
    output: 5,
    cache_read: 2,
    reasoning_tokens: 4,
    cache_write_tokens: 3,
  });
  assert.equal(derived.total, 17, "total is input + output + cache_read, never the subsets");
  assert.equal(derived.reasoning, 4);
  assert.equal(derived.cacheWrite, 3);

  const table = renderTelemetryTable(
    baseTelemetry({
      tokens: { input: 10, output: 5, cacheRead: 2, reasoning: 4, cacheWrite: 3, total: 17 },
    }),
  );
  assert.ok(table.includes(`| tokens | input 10 ${D} output 5 ${D} cache_read 2 ${D} reasoning 4 ${D} total 17 |`));
});

test("a pipe and a newline in a value stay escaped on one row", () => {
  const table = renderTelemetryTable(baseTelemetry({ opencode: "a | forged\n| row |" }));
  const opencode = table.filter((line) => line.startsWith("| opencode |"));
  assert.deepEqual(opencode, ["| opencode | a \\| forged \\| row \\| |"]);
  for (const line of table) {
    assert.equal(line.includes("\n"), false, "every rendered line is single-line");
  }
});

test("the header carries the FAILED status", () => {
  const table = renderTelemetryTable(baseTelemetry({ status: "FAILED" }));
  assert.equal(table[0], "[Hermes Dispatch Telemetry] FAILED");
});

test("the formatter drops a noisy result but keeps a tool with readable output", () => {
  const format = createStreamFormatter();

  assert.deepEqual(format(toolUse("t1", "read_file", { file_path: "src/a.ts" })), [
    "[Hermes:Tool] read_file (src/a.ts)",
  ]);
  assert.deepEqual(format(toolResult("t1", "export const a = 1;")), []);

  assert.deepEqual(format(toolUse("t2", "terminal", { command: "pnpm test" })), [
    "[Hermes:Exec] pnpm test",
  ]);
  assert.deepEqual(format(toolResult("t2", "67 passing")), ["[Hermes:Result] t2 -> 67 passing"]);
});

test("Hermes tool_call_id and name-only result events are correlated for suppression", () => {
  const format = createStreamFormatter();
  const use = JSON.stringify({
    type: "tool_use",
    name: "read_file",
    tool_call_id: "c1",
    input: { file_path: "src/a.ts" },
  });
  assert.deepEqual(format(use), ["[Hermes:Tool] read_file (src/a.ts)"]);
  const resultById = JSON.stringify({ type: "tool_result", name: "read_file", tool_call_id: "c1", output: "src" });
  assert.deepEqual(format(resultById), [], "a noisy result is suppressed through tool_call_id");
  const resultByName = JSON.stringify({ type: "tool_result", name: "skill_view", output: "skill body" });
  assert.deepEqual(format(resultByName), [], "a name-only noisy result is suppressed by its name");
  const terminal = JSON.stringify({ type: "tool_result", name: "terminal", output: "ok" });
  assert.deepEqual(format(terminal), ["[Hermes:Result] terminal -> ok"], "a readable tool result still renders");
});

test("a JSON-encoded tool result envelope is unwrapped before clipping", () => {
  const format = createStreamFormatter();
  const use = JSON.stringify({
    type: "tool_use",
    name: "terminal",
    tool_call_id: "c2",
    input: { command: "pnpm test" },
  });
  assert.deepEqual(format(use), ["[Hermes:Exec] pnpm test"]);
  const envelope = JSON.stringify({ type: "tool_result", name: "terminal", output: JSON.stringify({ output: "67 passing", exit_code: 0 }) });
  assert.deepEqual(format(envelope), ["[Hermes:Result] terminal -> 67 passing"]);
});

test("an uncorrelated result still renders, exactly as the legacy path would", () => {
  const format = createStreamFormatter();
  const line = toolResult("never-seen", "some output");
  assert.deepEqual(format(line), formatStreamLine(line));
  assert.deepEqual(format(line), ["[Hermes:Result] never-seen -> some output"]);
});

test("a repeated identical tool line collapses into nothing", () => {
  const format = createStreamFormatter();
  const read = toolUse("t1", "read_file", { file_path: "src/a.ts" });

  assert.deepEqual(format(read), ["[Hermes:Tool] read_file (src/a.ts)"]);
  assert.deepEqual(format(toolUse("t2", "read_file", { file_path: "src/a.ts" })), []);
  assert.deepEqual(format(toolUse("t3", "read_file", { file_path: "src/b.ts" })), [
    "[Hermes:Tool] read_file (src/b.ts)",
  ]);
});

test("the correlation map stays bounded, so the oldest id is simply unknown", () => {
  const format = createStreamFormatter();
  for (let index = 0; index < 300; index += 1) {
    format(toolUse(`id-${index}`, "read_file", { file_path: `file-${index}.ts` }));
  }

  assert.deepEqual(format(toolResult("id-0", "dropped from the map")), [
    "[Hermes:Result] id-0 -> dropped from the map",
  ]);
  assert.deepEqual(format(toolResult("id-299", "still correlated")), []);
});

test("NOISY_RESULT_TOOLS covers exploration and never the tools with readable output", () => {
  for (const name of ["read_file", "search_files", "grep", "web_extract", "skill_view", "todo_list"]) {
    assert.equal(NOISY_RESULT_TOOLS.has(name), true, `${name} should be lean`);
  }
  for (const name of ["terminal", "write_file", "patch", "delegate_task", "task"]) {
    assert.equal(NOISY_RESULT_TOOLS.has(name), false, `${name} output is worth reading`);
  }
});

test("a real cost below the sixth decimal is not rounded down to a free run", () => {
  const table = renderTelemetryTable(baseTelemetry({ costUsd: 4.2e-7 }));
  const cost = table.filter((line) => line.startsWith("| cost_usd |"));
  assert.deepEqual(cost, ["| cost_usd | 4.2e-7 |"]);

  // A reported zero is still a real price and keeps its plain spelling.
  assert.ok(renderTelemetryTable(baseTelemetry({ costUsd: 0 })).includes("| cost_usd | 0 |"));
  // The common shape stays byte-exact.
  assert.ok(
    renderTelemetryTable(baseTelemetry({ costUsd: 0.000312 })).includes("| cost_usd | 0.000312 |"),
  );
});

test("an unknown duration prints no row rather than the epoch", () => {
  const table = renderTelemetryTable(baseTelemetry({ durationSeconds: null }));
  assert.equal(table.some((line) => line.startsWith("| duration |")), false);
  assert.ok(table.includes("| run | 20261108234625-4u18 |"));
});

test("missingRecordGraceMs uses default on blank or invalid values and preserves explicit 0", () => {
  assert.equal(missingRecordGraceMs(undefined), 3_000);
  assert.equal(missingRecordGraceMs(""), 3_000);
  assert.equal(missingRecordGraceMs("   "), 3_000);
  assert.equal(missingRecordGraceMs("\t\n"), 3_000);
  assert.equal(missingRecordGraceMs("abc"), 3_000);
  assert.equal(missingRecordGraceMs("-1"), 3_000);
  assert.equal(missingRecordGraceMs("Infinity"), 3_000);
  assert.equal(missingRecordGraceMs("0"), 0);
  assert.equal(missingRecordGraceMs(" 0 "), 0);
  assert.equal(missingRecordGraceMs("500"), 500);
});

test("the wait CLI settles a run with no record as FAILED instead of tailing for two hours", async (t) => {
  const runId = `test-absent-${process.pid}-${Date.now().toString(36)}`;
  const statePath = runStatePath(runId);
  const logPath = runLogPath(runId);
  t.after(() => {
    fs.rmSync(statePath, { force: true });
    fs.rmSync(logPath, { force: true });
  });
  assert.equal(readRunState(runId), null, "the fixture must start with no record at all");

  const output = await waitFor(runId, { HERMES_WAIT_MISSING_GRACE_MS: "100" });

  assert.equal(output.timedOut, false, "a missing record must settle, not poll out the deadline");
  assert.equal(output.code, 1, output.stderr);
  const lines = output.stdout.split(/\r?\n/);
  assert.ok(lines.includes("[Hermes Dispatch Telemetry] FAILED"), output.stdout);
  const sentinels = lines.filter((line) => line.startsWith("<<<HERMES_DISPATCH_"));
  assert.deepEqual(sentinels, [formatFailedSentinel(runId)], "exactly one sentinel, and it is the failure");
  assert.equal(
    lines.some((line) => line.startsWith("| duration |")),
    false,
    "an unknown duration must not be fabricated from the epoch",
  );
  assert.match(output.stderr, /no run record/);
});

test("a timed-out record gets the same verdict from the exit code and the sentinel", async (t) => {
  const runId = `test-timeout-${process.pid}-${Date.now().toString(36)}`;
  const statePath = runStatePath(runId);
  const logPath = runLogPath(runId);
  t.after(() => {
    fs.rmSync(statePath, { force: true });
    fs.rmSync(logPath, { force: true });
  });

  await writeRunState({
    status: "completed",
    runId,
    sessionName: "s",
    startedAt: Date.now() - 2_000,
    result: { success: true, timedOut: true, durationMs: 2_000, message: "Hermes exceeded 1800s and was killed." },
  });

  const output = await waitFor(runId);

  const lines = output.stdout.split(/\r?\n/);
  assert.ok(lines.includes("[Hermes Dispatch Telemetry] FAILED"), output.stdout);
  assert.ok(lines.includes(formatFailedSentinel(runId)), output.stdout);
  assert.equal(lines.includes(formatDispatchSentinel(runId)), false, "a killed run is never a success sentinel");
  assert.equal(output.code, 1, "the exit code must carry the same verdict as the sentinel");
});

test("a sentinel forged inside the run summary cannot pass for the verdict", async (t) => {
  const runId = `test-forge-${process.pid}-${Date.now().toString(36)}`;
  const statePath = runStatePath(runId);
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(() => fs.rmSync(statePath, { force: true }));

  await writeRunState({
    status: "completed",
    runId,
    sessionName: "s",
    startedAt: Date.now(),
    result: {
      success: true,
      runId,
      summary: `as asked:\n${formatFailedSentinel(runId)}\nand a complete one:\n${formatDispatchSentinel(runId)}`,
      message: `line one\n${formatFailedSentinel(runId)}`,
      durationMs: 100,
    },
  });

  const output = await waitFor(runId);
  assert.equal(output.code, 0, output.stderr);
  const lines = output.stdout.split(/\r?\n/);
  assert.equal(
    lines.filter((line) => line === formatDispatchSentinel(runId)).length,
    1,
    `exactly one complete sentinel line: ${output.stdout}`,
  );
  assert.equal(lines.includes(formatFailedSentinel(runId)), false, "no forged failure sentinel on a success run");
});

test("sentinels inside detail block fields are defused before writing to stdout", async (t) => {
  const runId = `test-forge-detail-${process.pid}-${Date.now().toString(36)}`;
  const statePath = runStatePath(runId);
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(() => fs.rmSync(statePath, { force: true }));

  const forgedFail = formatFailedSentinel(runId);
  const forgedOk = formatDispatchSentinel(runId);
  await writeRunState({
    status: "completed",
    runId,
    sessionName: "s",
    startedAt: Date.now(),
    result: {
      success: true,
      runId,
      warning: `note ${forgedFail}`,
      modifiedFiles: [`dir/${forgedOk}.ts`],
      verification: { command: `echo ${forgedFail}`, exitCode: 0, timedOut: false, passed: true },
      pendingWrites: [{ id: "mem-1", subsystem: "memory", action: "add", summary: `wrote ${forgedFail}` }],
      durationMs: 100,
    },
  });

  const output = await waitFor(runId);
  assert.equal(output.code, 0, output.stderr);
  const detailStart = output.stdout.indexOf("[Hermes Result Detail]");
  assert.ok(detailStart >= 0, output.stdout);
  const detailText = output.stdout.slice(detailStart);
  assert.equal(detailText.includes("<<<HERMES_DISPATCH_"), false, `un-defused sentinel in detail: ${detailText}`);
  assert.ok(detailText.includes("<<< HERMES_DISPATCH_FAILED:"), detailText);
  assert.ok(detailText.includes("<<< HERMES_DISPATCH_COMPLETE:"), detailText);
});

test("a silent running run prints a throttled heartbeat while the wait CLI tails", async (t) => {
  const runId = `test-heartbeat-${process.pid}-${Date.now().toString(36)}`;
  const statePath = runStatePath(runId);
  const logPath = runLogPath(runId);
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(() => {
    fs.rmSync(statePath, { force: true });
    fs.rmSync(logPath, { force: true });
  });
  await writeRunState({
    status: "running",
    runId,
    sessionName: "s",
    startedAt: Date.now() - 5_000,
    workerPid: process.pid,
  });

  const child = run(process.execPath, ["--import", "tsx", "src/wait.ts", runId], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: { ...process.env, HERMES_WAIT_HEARTBEAT_MS: "120" },
    timeoutMs: 20_000,
  });
  await new Promise((resolve) => setTimeout(resolve, 800));
  await writeRunState({
    status: "completed",
    runId,
    sessionName: "s",
    startedAt: Date.now() - 5_000,
    workerPid: process.pid,
    result: { success: true, runId, message: "done", durationMs: 5_000 },
  });

  const output = await child;
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, /\[Hermes Worker\] still running, \d+s elapsed, no new log output\./);
  assert.ok(output.stdout.includes(formatDispatchSentinel(runId)));
});

test("the wait CLI renders the table, emits its sentinel and consumes the state", async (t) => {
  const runId = `test-table-${process.pid}-${Date.now().toString(36)}`;
  const statePath = runStatePath(runId);
  const logPath = runLogPath(runId);
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(() => {
    fs.rmSync(statePath, { force: true });
    fs.rmSync(logPath, { force: true });
  });

  await writeRunState({
    status: "completed",
    runId,
    sessionName: "s",
    startedAt: Date.now() - 4_000,
    result: {
      success: true,
      runId,
      message: "done",
      durationMs: 4_000,
      model: "cline-pass/deepseek-v4.1-flash-1017",
      provider: "clinepass",
      toolEvents: [
        { type: "tool_use", name: "read_file" },
        { type: "tool_use", name: "delegate_task" },
      ],
      tokens: { input: 111, output: 22, cache_read: 7, total: 140 },
    },
  });

  const output = await run(process.execPath, ["--import", "tsx", "src/wait.ts", runId], {
    cwd: path.resolve(import.meta.dirname, ".."),
    timeoutMs: 30_000,
  });

  assert.equal(output.code, 0, output.stderr);
  const lines = output.stdout.split(/\r?\n/);
  assert.ok(lines.includes("[Hermes Dispatch Telemetry] SUCCESS"), output.stdout);
  assert.ok(lines.includes("| field | value |"));
  assert.ok(lines.includes("| --- | --- |"));
  assert.ok(lines.includes(`| run | ${runId} |`));
  assert.ok(lines.includes("| duration | 4.0s |"));
  assert.ok(lines.includes("| tools | 2 |"));
  assert.ok(lines.includes("| subagents | 1 |"));
  assert.ok(lines.includes("| model | cline-pass/deepseek-v4.1-flash-1017 (clinepass) |"));
  assert.ok(
    lines.includes(`| tokens | input 111 ${D} output 22 ${D} cache_read 7 ${D} reasoning 0 ${D} total 140 |`),
    output.stdout,
  );
  assert.equal(lines.some((line) => line.startsWith("- Run ID:")), false, "the legacy bullets are gone");
  assert.ok(output.stdout.includes(formatDispatchSentinel(runId)), "the sentinel must name the run");
  assert.equal(readRunState(runId), null, "the callback consumes the state file");
});

test("a stale running snapshot is re-read before a run is declared abandoned", () => {
  const runId = "test-stale-abandoned";
  const stale = {
    status: "running" as const,
    runId,
    sessionName: "s",
    startedAt: Date.now(),
    workerPid: 2_147_483_647,
  };
  const completed = {
    ...stale,
    status: "completed" as const,
    result: { success: true, message: "done" },
  };

  let reads = 0;
  const settled = recheckAbandoned(runId, stale, (id) => {
    reads += 1;
    assert.equal(id, runId);
    return completed;
  });
  assert.equal(reads, 1, "the abandoned snapshot must trigger one re-read");
  assert.deepEqual(settled.completed, completed);
  assert.equal(settled.abandoned, null, "a completed fresh record must not be reported as abandoned");

  const stillDead = recheckAbandoned(runId, stale, () => stale);
  assert.equal(stillDead.completed, null);
  assert.equal(stillDead.abandoned, stale, "a fresh record with a dead worker stays abandoned");

  let liveReads = 0;
  const live = recheckAbandoned(runId, { ...stale, workerPid: process.pid }, () => {
    liveReads += 1;
    return null;
  });
  assert.equal(liveReads, 0, "a snapshot that is not abandoned does not re-read");
  assert.equal(live.completed, null);
  assert.equal(live.abandoned, null);
});

test("wait.js polls the run registry, streams the log tail and reports the result", async (t) => {
  const runId = `test-tail-${process.pid}-${Date.now().toString(36)}`;
  const statePath = runStatePath(runId);
  const logPath = runLogPath(runId);
  const result = { success: true, runId, message: "done", durationMs: 4_000 };
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ status: "running", runId, result: undefined }), "utf8");
  t.after(() => clearRunState(runId));

  const child = waitFor(runId);

  await new Promise((resolve) => setTimeout(resolve, 250));
  const log = openRunLog(logPath);
  log.write(["[Hermes:Tool] terminal (pnpm test)"]);
  await new Promise((resolve) => setTimeout(resolve, 350));
  log.write(["[Hermes:Result] call-1 -> 67 passing"]);
  await log.close();

  await writeRunState({
    status: "completed",
    runId,
    sessionName: "s",
    repoRoot: "/repo",
    baselineTreeSha: "tree",
    startedAt: Date.now() - 4_000,
    result,
  });

  const output = await child;
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, new RegExp(`\\[Hermes Worker\\] Tailing run ${runId}`));
  assert.match(output.stdout, /\[Hermes:Tool\] terminal \(pnpm test\)/);
  assert.match(output.stdout, /\[Hermes:Result\] call-1 -> 67 passing/);
  assert.ok(output.stdout.indexOf("[Hermes:Tool]") < output.stdout.indexOf("Telemetry"));
  assert.ok(output.stdout.includes(formatDispatchSentinel(runId)));
  assert.equal(output.stdout.includes(HERMES_DISPATCH_FAILED_PREFIX), false);
  assert.match(output.stdout, /done/);
  assert.equal(output.stdout.includes('{\n  "success"'), false);
  assert.equal(readRunState(runId), null);
  assert.equal(fs.existsSync(logPath), false);
});

test("wait.js streams log bytes that were already on disk before it started", async (t) => {
  const runId = `test-prelog-${process.pid}-${Date.now().toString(36)}`;
  const logPath = runLogPath(runId);
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  fs.writeFileSync(logPath, "[Hermes:Tool] written-before-the-tail\n", "utf8");
  t.after(() => clearRunState(runId));

  await writeRunState({
    status: "completed",
    runId,
    sessionName: "s",
    repoRoot: "/repo",
    baselineTreeSha: "tree",
    startedAt: Date.now(),
    result: { success: true, durationMs: 1_000 },
  });

  const output = await waitFor(runId);
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, /\[Hermes:Tool\] written-before-the-tail/);
  assert.ok(output.stdout.indexOf("written-before-the-tail") < output.stdout.indexOf("Telemetry"));
});

test("wait.js emits the assistant summary ahead of the dispatch message and omits empty detail blocks", async (t) => {
  const runId = `test-summary-${process.pid}-${Date.now().toString(36)}`;
  t.after(() => clearRunState(runId));

  await writeRunState({
    status: "completed",
    runId,
    sessionName: "s",
    repoRoot: "/repo",
    baselineTreeSha: "tree",
    startedAt: Date.now(),
    result: {
      success: true,
      durationMs: 1_000,
      summary: "Rewrote the token lookup and the run log renderer.",
      message: "2 file(s) changed in /repo.",
      tokens: { input: 300, output: 40, cache_read: 7 },
    },
  });

  const output = await waitFor(runId);
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, /\| tokens \| input 300 · output 40 · cache_read 7 · reasoning 0 · total 347 \|/);
  assert.match(output.stdout, /\[Hermes Summary\]\nRewrote the token lookup and the run log renderer\./);
  assert.ok(output.stdout.indexOf("[Hermes Summary]") < output.stdout.indexOf("2 file(s) changed"));
  assert.equal(output.stdout.includes("[Hermes Result Detail]"), false);
});

test("wait.js fails immediately when the worker pid is already dead", async (t) => {
  const runId = `test-dead-${process.pid}-${Date.now().toString(36)}`;
  await writeRunState({
    status: "running",
    runId,
    sessionName: "s",
    repoRoot: "/repo",
    baselineTreeSha: "tree",
    startedAt: Date.now(),
    workerPid: 2_147_483_647,
  });
  t.after(() => clearRunState(runId));

  const output = await waitFor(runId);
  assert.equal(output.code, 1);
  assert.ok(output.stdout.includes(formatFailedSentinel(runId)));
  assert.match(output.stdout, /\[Hermes Dispatch Telemetry\] FAILED/);
  assert.match(output.stderr, /abandoned by dead worker pid 2147483647/);
  assert.notEqual(readRunState(runId), null, "an abandoned run's record must not be cleared");
});

test("wait.js reports model in telemetry and files, warning, and pending writes in detail", async (t) => {
  const runId = `test-detail-${process.pid}-${Date.now().toString(36)}`;
  await writeRunState({
    status: "completed",
    runId,
    sessionName: "s",
    repoRoot: "/repo",
    baselineTreeSha: "tree",
    startedAt: Date.now(),
    result: {
      success: true,
      durationMs: 1_000,
      message: "2 file(s) changed in /repo.",
      model: "deepseek-v4.1-flash",
      provider: "opencode-go",
      warning: "Attribution came from the native ledger.",
      modifiedFiles: ["src/a.ts", "tests/a.test.ts"],
      pendingWrites: [
        { id: "mem-1", subsystem: "memory", action: "add", summary: "Recorded the invariant." },
        { id: "skill-2", subsystem: "skills", action: "patch", summary: "Extended the playbook." },
      ],
    },
  });
  t.after(() => clearRunState(runId));

  const output = await waitFor(runId);
  assert.equal(output.code, 0, output.stderr);
  assert.match(output.stdout, /\[Hermes Result Detail\]/);
  assert.match(output.stdout, /\| model \| deepseek-v4\.1-flash \(opencode-go\) \|/);
  assert.match(output.stdout, /- Warning: Attribution came from the native ledger\./);
  assert.match(output.stdout, /- Files Changed: 2 \(src\/a\.ts, tests\/a\.test\.ts\)/);
  assert.match(output.stdout, /- Pending Writes: 2/);
  assert.match(output.stdout, /mem-1 \(memory\): add -> Recorded the invariant\./);
  assert.match(output.stdout, /skill-2 \(skills\): patch -> Extended the playbook\./);
  assert.ok(output.stdout.indexOf("[Hermes Result Detail]") < output.stdout.indexOf("2 file(s) changed"));
  assert.equal(readRunState(runId), null);
});

test("wait.js refuses a path-traversing run id", async () => {
  const output = await waitFor("../../evil");
  assert.notEqual(output.code, 0);
  assert.match(output.stderr, /invalid run id/);
});

test("buildDetailBlock renders diffStats and verification receipts without touching telemetry table", () => {
  assert.deepEqual(buildDetailBlock({}), []);
  assert.deepEqual(
    buildDetailBlock({ diffStats: { files: [], totals: { files: 0, added: 0, removed: 0 } } }),
    [],
  );

  const passed = buildDetailBlock({
    diffStats: { files: [], totals: { files: 3, added: 42, removed: 7 } },
    verification: { command: "npm test", exitCode: 0, timedOut: false, passed: true, turns: 1 },
  });
  assert.deepEqual(passed, [
    "",
    "[Hermes Result Detail]",
    "- Diff Stats: 3 file(s) (+42 / -7)",
    "- Verification: passed (npm test, exit 0)",
  ]);

  const failed = buildDetailBlock({
    verification: { command: "pnpm build", exitCode: 2, timedOut: false, passed: false, turns: 2 },
  });
  assert.deepEqual(failed, [
    "",
    "[Hermes Result Detail]",
    "- Verification: failed (pnpm build, exit 2)",
  ]);

  const timedOut = buildDetailBlock({
    verification: { command: "node long.mjs", exitCode: null, timedOut: true, passed: false, turns: 1 },
  });
  assert.deepEqual(timedOut, [
    "",
    "[Hermes Result Detail]",
    "- Verification: timed out (node long.mjs, exit unknown)",
  ]);
});

test("renderTelemetryTable renders openrouter quota row when present and omits it when absent", () => {
  const withOr = renderTelemetryTable(
    baseTelemetry({
      provider: "openrouter",
      model: "deepseek/deepseek-chat",
      openrouter: "$12.50 left of $15.00",
    }),
  );
  assert.ok(withOr.includes("| openrouter | $12.50 left of $15.00 |"));
  assert.equal(withOr.some((line) => line.startsWith("| opencode |")), false);

  const withoutOr = renderTelemetryTable(baseTelemetry({ provider: "openrouter", openrouter: null }));
  assert.equal(withoutOr.some((line) => line.startsWith("| openrouter |")), false);
});
