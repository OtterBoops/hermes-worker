import test, { mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isWindows, run } from "../src/exec.js";
import {
  DEFAULT_MODEL,
  captureWorkingTreeSnapshot,
  clampedReasoningWarning,
  dispatchHermesTask,
  manageWorktree,
  parseGatewayRuntime,
  parseSessionIdLine,
  raceFastWait,
  runMetadata,
  sandboxedGitEnv,
  type DispatchResult,
} from "../src/hermes-cli.js";
import {
  clearRunState,
  formatFailedSentinel,
  isPidAlive,
  readRunState,
  runLogPath,
  runStatePath,
  writeRunState,
} from "../src/run-registry.js";
import {
  branchExists,
  flagOf,
  git,
  headSha,
  makeDispatchRepo,
  makeRepo,
  readStubCalls,
  rearmStub,
} from "./hermes-cli-fixture.js";

test("discard reverts a snapshot run to the tree it started from", async (t) => {
  const runId = `discard-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t);
  t.after(() => clearRunState(runId));

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(result.success, true, result.message);

  const discarded = await manageWorktree({ action: "discard", cwd: repo, runHandle: `agy-${runId}` });
  assert.equal(discarded.success, true, discarded.message);
  assert.match(discarded.message, /Discarded run/);
  assert.deepEqual(discarded.reverted, ["auto-applied.ts"]);
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), false, "the run's work is gone");
  assert.equal(await git(repo, ["status", "--porcelain"]), "", "the checkout is back to the baseline");
});

test("manageWorktree refuses handles that are not a run handle", async (t) => {
  const { repo } = await makeRepo(t);
  const head = await headSha(repo);
  await git(repo, ["branch", "hermes/other"]);
  await git(repo, ["branch", "committed-ref"]);

  // A user branch, a legacy branch name and a fabricated handle are not run handles this bridge
  // reported: reverting the checkout for any of them would destroy work the bridge never made.
  for (const forbidden of ["main", "hermes/other", "committed-ref", "hermes/agy-missing"]) {
    const result = await manageWorktree({ action: "discard", cwd: repo, runHandle: forbidden });
    assert.equal(result.success, false, `discard ${forbidden} must be refused`);
    assert.match(result.message, /Refusing to touch/);
  }
  for (const malformed of ["../evil", "hermes/agy-x;rm", "a/b/c", "agy-../evil"]) {
    const result = await manageWorktree({ action: "discard", cwd: repo, runHandle: malformed });
    assert.equal(result.success, false);
    assert.match(result.message, /Refusing to touch/);
  }

  assert.equal(await branchExists(repo, "main"), true, "main must survive");
  assert.equal(await branchExists(repo, "hermes/other"), true, "a foreign hermes/ branch must survive");
  assert.equal(await branchExists(repo, "committed-ref"), true);
  assert.equal(await headSha(repo), head);
});

test("a created session is named with the run id so a reused name cannot attach to an old session", async (t) => {
  const runId = `title-${process.pid}-${Date.now().toString(36)}`;
  const { repo, callsPath } = await makeDispatchRepo(t);
  t.after(() => clearRunState(runId));
  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts.",
    sessionName: "[AGY] same name",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(result.success, true, result.message);
  assert.equal(result.sessionName, "[AGY] same name", "the caller-facing name stays unchanged");
  const argv = readStubCalls(callsPath)[0].argv;
  assert.equal(flagOf(argv, "-c"), `[AGY] same name #${runId}`);
});

test("the run log records a start line and forwards stderr without the session framing", async (t) => {
  const runId = `loglines-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, {
    sleepMs: 350,
    stderrText: "WARN retrying after 429\nWARN retrying after 429\n",
  });
  t.after(() => clearRunState(runId));

  const outcome = await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts.",
    reasoning: "high",
    runId,
    fastWaitSeconds: 0.2,
  });
  assert.ok("waitCommand" in outcome);
  for (let attempt = 0; attempt < 100 && readRunState(runId)?.status !== "completed"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const log = fs.readFileSync(runLogPath(runId), "utf8");
  assert.match(log, /^\[Hermes:Start\] model=.* reasoning=high session=sess-auto-apply$/m);
  assert.match(log, /^\[Hermes:Stderr\] WARN retrying after 429$/m);
  assert.equal((log.match(/WARN retrying after 429/g) ?? []).length, 1, "a repeated stderr line collapses");
  assert.equal(/\[Hermes:Stderr\] Session:/.test(log), false, "the session line is framing, not stderr");
});

test("a clamped reasoning level is warned about in the log and the dispatch warning", async (t) => {
  const runId = `clamp-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, { sleepMs: 350 });
  t.after(() => clearRunState(runId));

  const outcome = await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts.",
    reasoning: "ultra",
    resumeSessionId: "sess-clamped",
    sessionProbe: async (sessionId) => ({
      reasoning: null,
      model: DEFAULT_MODEL,
      provider: "opencode-go",
      fallbackActive: false,
      known: true,
      tipSessionId: sessionId,
      compactionCount: 0,
      compactionSummary: null,
      lastAssistantSummary: null,
      reasoningEffort: "ultra",
      reasoningEffortWire: "xhigh",
    }),
    runId,
    fastWaitSeconds: 0.2,
  });
  assert.ok("waitCommand" in outcome);
  for (let attempt = 0; attempt < 100 && readRunState(runId)?.status !== "completed"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const settled = readRunState(runId)?.result as { warning?: string } | undefined;
  assert.match(settled?.warning ?? "", /reasoning 'ultra' is sent as 'xhigh'/);
  const log = fs.readFileSync(runLogPath(runId), "utf8");
  assert.match(log, /^\[Hermes:Warn\] reasoning 'ultra' is sent as 'xhigh'/m);
});

test("clampedReasoningWarning only fires when the provider changed the level", () => {
  assert.equal(clampedReasoningWarning("high", { model: "m", provider: "p", reasoningEffortWire: "high" }), null);
  assert.equal(clampedReasoningWarning("ultra", { model: "m", provider: "p", reasoningEffortWire: null }), null);
  assert.equal(
    clampedReasoningWarning("ultra", { model: "m", provider: "p", reasoningEffortWire: "xhigh" }),
    "reasoning 'ultra' is sent as 'xhigh' on m (p): the provider clamps the requested level.",
  );
});

test("a create-mode dispatch probes the session mid-run for a clamped reasoning warning", async (t) => {
  const runId = `clamp-create-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, { sleepMs: 350 });
  t.after(() => clearRunState(runId));
  let probed = 0;

  const outcome = await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts.",
    reasoning: "ultra",
    sessionProbe: async (sessionId) => {
      probed += 1;
      return {
        reasoning: null,
        model: DEFAULT_MODEL,
        provider: "opencode-go",
        fallbackActive: false,
        known: true,
        tipSessionId: sessionId,
        compactionCount: 0,
        compactionSummary: null,
        lastAssistantSummary: null,
        activeSubagents: 0,
        reasoningEffort: "ultra",
        reasoningEffortWire: "xhigh",
      };
    },
    runId,
    fastWaitSeconds: 0.2,
  });
  assert.ok("waitCommand" in outcome);
  for (let attempt = 0; attempt < 100 && readRunState(runId)?.status !== "completed"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const settled = readRunState(runId)?.result as { warning?: string } | undefined;
  assert.equal(probed >= 1, true, "the mid-run probe must use the injected sessionProbe");
  assert.match(settled?.warning ?? "", /reasoning 'ultra' is sent as 'xhigh'/);
  const log = fs.readFileSync(runLogPath(runId), "utf8");
  assert.match(log, /^\[Hermes:Warn\] reasoning 'ultra' is sent as 'xhigh'/m);
});

test("a resumed session's own reasoning level is not compared against the default", async (t) => {
  const runId = `clamp-resume-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t);

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts.",
    resumeSessionId: "sess-medium",
    sessionProbe: async (sessionId) => ({
      reasoning: null,
      model: DEFAULT_MODEL,
      provider: "opencode-go",
      fallbackActive: false,
      known: true,
      tipSessionId: sessionId,
      compactionCount: 0,
      compactionSummary: null,
      lastAssistantSummary: null,
      activeSubagents: 0,
      reasoningEffort: "medium",
      reasoningEffortWire: "medium",
    }),
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, true, result.message);
  assert.equal(result.warning, null, `a session at its own level is not clamped: ${result.warning}`);
});

test("an unverified attribution keeps the warning it already carried", async (t) => {
  const runId = `unverified-warn-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, { usage: null });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts.",
    resumeSessionId: "sess-unverified-warn",
    sessionProbe: async (sessionId) => ({
      reasoning: null,
      model: DEFAULT_MODEL,
      provider: "opencode-go",
      fallbackActive: false,
      known: true,
      tipSessionId: sessionId,
      compactionCount: 0,
      compactionSummary: null,
      lastAssistantSummary: null,
      activeSubagents: 0,
      reasoningEffort: "ultra",
      reasoningEffortWire: "xhigh",
    }),
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, false);
  assert.match(result.warning ?? "", /Could not verify which model answered/);
  assert.match(result.warning ?? "", /reasoning 'ultra' is sent as 'xhigh'/);
  assert.match(result.message, /Dispatch unverified/);
});

test("the wait command returned by a source run actually tails the run", async (t) => {
  const runId = `waitcmd-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, { sleepMs: 500 });
  t.after(() => clearRunState(runId));

  const outcome = await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 0.2,
  });
  assert.ok("waitCommand" in outcome, "a slow run answers with a running descriptor");
  const waitCommand = (outcome as { waitCommand: string }).waitCommand;
  // Run the exact command string through the platform shell: a batch or sh file avoids the test
  // runner re-quoting a command that already carries its own quotes.
  const scriptFile = path.join(
    os.tmpdir(),
    `hermes-waitcmd-${process.pid}-${Date.now().toString(36)}${isWindows ? ".cmd" : ".sh"}`,
  );
  fs.writeFileSync(
    scriptFile,
    isWindows ? `@echo off\r\n${waitCommand}\r\n` : `#!/bin/sh\n${waitCommand}\n`,
    "utf8",
  );
  if (!isWindows) fs.chmodSync(scriptFile, 0o755);
  t.after(() => fs.rmSync(scriptFile, { force: true }));
  const waited = await run(scriptFile, [], { timeoutMs: 30_000 });

  assert.equal(waited.code, 0, waited.stderr || waited.stdout);
  assert.match(waited.stdout, new RegExp(`<<<HERMES_DISPATCH_COMPLETE:${runId}>>>`));
});

test("a dispatch publishes its worker and child pids while the run is going", async (t) => {
  const runId = `pid-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, { sleepMs: 1_000 });
  t.after(() => clearRunState(runId));

  const outcome = await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 0.5,
  });
  assert.ok("waitCommand" in outcome, "the slow run must answer with a running descriptor");
  assert.equal(outcome.runHandle, `agy-${runId}`);
  assert.equal(outcome.repoRoot, path.resolve(repo));
  assert.equal(outcome.baselineTreeSha.length, 40, "the running answer names the boundary as well");

  const state = readRunState(runId);
  assert.equal(state?.status, "running");
  assert.equal(state?.workerPid, process.pid, "the dispatcher pid is what proves the run is alive");
  assert.equal(typeof state?.childPid, "number", "the runner's pid is what cancel has to kill");
  assert.equal(state?.baselineTreeSha, outcome.baselineTreeSha);
  assert.equal(state?.initialTreeSha, outcome.baselineTreeSha);

  // Let the run finish so the fixture repo is not torn down mid-flight.
  for (let attempt = 0; attempt < 60 && readRunState(runId)?.status === "running"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(readRunState(runId)?.status, "completed");
});

test("cancel kills the run's child, settles the record and reverts the checkout", async (t) => {
  const runId = `cancel-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, { sleepMs: 30_000 });
  t.after(() => clearRunState(runId));

  const outcome = await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 0.5,
  });
  assert.ok("waitCommand" in outcome);
  const childPid = readRunState(runId)?.childPid;
  assert.equal(typeof childPid, "number");

  const startedAt = Date.now();
  const cancelled = await manageWorktree({ action: "cancel", cwd: repo, runHandle: `agy-${runId}` });
  const elapsed = Date.now() - startedAt;

  assert.equal(cancelled.success, true, cancelled.message);
  assert.equal(isPidAlive(childPid), false, "the child tree must be dead");
  assert.match(cancelled.message, /Cancelled/);
  // Bounded teardown, not a 30s wait for the child's own sleep to elapse.
  assert.ok(elapsed < 20_000, `cancel must not wait out the child, took ${elapsed}ms`);
  // The revert is a tree restore, not a worktree removal: the checkout goes back to the baseline.
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), false, "the killed run's work is reverted");
  assert.equal(await git(repo, ["status", "--porcelain"]), "");
  // The dispatcher itself must survive: cancel kills the child, never the bridge that reports it.
  assert.equal(isPidAlive(process.pid), true);

  // The cancelled pipeline unwinds on its own: it must not republish the run once that record has
  // already told the waiter the run is over.
  const settledRecord = readRunState(runId);
  assert.equal(settledRecord?.status, "completed");
  assert.equal((settledRecord?.result as { cancelled?: unknown } | undefined)?.cancelled, true);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const after = readRunState(runId);
  assert.equal((after?.result as { cancelled?: unknown } | undefined)?.cancelled, true);
  assert.deepEqual(after?.result, settledRecord?.result, "the pipeline must not overwrite the record");
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), false);
});

test("cancel deletes a blocked file the killed run created", async (t) => {
  const runId = `cancel-secret-${process.pid}-${Date.now().toString(36)}`;
  const { repo, home } = await makeDispatchRepo(t, { sessionId: "sess-cancel-secret" });
  t.after(() => clearRunState(runId));
  rearmStub({
    sessionId: "sess-cancel-secret",
    writeUsage: { session_id: "sess-cancel-secret", model: DEFAULT_MODEL, provider: "opencode-go", failed: false },
    payload: {
      first: { file: ".env", content: "TOKEN=leaked\n" },
      later: { file: ".env", content: "TOKEN=leaked\n" },
      marker: path.join(home, "cancel-secret-marker"),
    },
    writeAutoApplied: true,
    sleepMs: 30_000,
  });
  process.env.HERMES_HOME = home;
  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), ".env\n", "utf8");

  const outcome = await dispatchHermesTask({
    cwd: repo,
    prompt: "Write the env file.",
    runId,
    fastWaitSeconds: 0.5,
  });
  assert.ok("waitCommand" in outcome);
  for (let attempt = 0; attempt < 100 && !fs.existsSync(path.join(repo, ".env")); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(fs.existsSync(path.join(repo, ".env")), true, "the run wrote the secret before the cancel");

  const cancelled = await manageWorktree({ action: "cancel", cwd: repo, runHandle: `agy-${runId}` });
  assert.equal(cancelled.success, true, cancelled.message);
  assert.equal(fs.existsSync(path.join(repo, ".env")), false, "the killed run's secret is deleted by the cancel revert");
});

test("a cancel landing while the session probe runs stops the next turn before it spawns", async (t) => {
  const runId = `cancel-probe-${process.pid}-${Date.now().toString(36)}`;
  const { repo, callsPath } = await makeDispatchRepo(t, { sessionId: "sess-cancel-probe" });
  t.after(() => clearRunState(runId));

  let cancelOk = false;
  let cancelMessage = "";
  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Do the work.",
    resumeSessionId: "sess-cancel-probe",
    runId,
    fastWaitSeconds: 120,
    sessionProbe: async () => {
      // Wait until the dispatch has published its running record, then cancel from another call.
      for (let attempt = 0; attempt < 200 && readRunState(runId) === null; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const cancelOutcome = await manageWorktree({ action: "cancel", cwd: repo, runHandle: `agy-${runId}` });
      cancelOk = cancelOutcome.success;
      cancelMessage = cancelOutcome.message;
      return {
        reasoning: null,
        model: DEFAULT_MODEL,
        provider: "opencode-go",
        fallbackActive: false,
        known: true,
        tipSessionId: "sess-cancel-probe",
        compactionCount: 0,
        compactionSummary: null,
        lastAssistantSummary: null,
        activeSubagents: 0,
      };
    },
  })) as DispatchResult;

  assert.equal(cancelOk, true, cancelMessage);
  assert.equal(readStubCalls(callsPath).length, 0, "no turn may spawn into a checkout the cancel reverted");
  assert.equal(result.cancelled, true);
});

/**
 * The verification command is a child of this process too, and it holds the checkout for minutes. If
 * it is not published as the run's child, a cancel kills the Hermes turn's pid instead: a process
 * that has already exited: then reverts underneath the verification. The loop also has to stop
 * spawning: without a gate it starts a retry turn into the checkout the cancel just reverted.
 */
test("cancel kills a running verification and leaves no post-cancel edit behind", async (t) => {
  const runId = `cancel-verify-${process.pid}-${Date.now().toString(36)}`;
  const { repo, callsPath } = await makeDispatchRepo(t);
  t.after(() => clearRunState(runId));

  // Relative names only: `runVerifyCommand` hands the command to `cmd /d /c`, which eats the quotes
  // around an absolute path. The probe is ignored so it is not part of the run's change set.
  const startedFile = path.join(repo, "verify-started.txt");
  const lateFile = path.join(repo, "verify-late.txt");
  const probe = path.join(repo, "verify-probe.cjs");
  fs.writeFileSync(
    probe,
    [
      'const fs = require("node:fs");',
      'fs.writeFileSync("verify-started.txt", "started");',
      // A long sleep keeps the verification running while the cancel lands, and the write after it is
      // the edit that must never reach a checkout the cancel has already reverted.
      'setTimeout(() => fs.writeFileSync("verify-late.txt", "late"), 20000);',
    ].join(String.fromCharCode(10)),
    "utf8",
  );
  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), "verify-probe.cjs\n", "utf8");

  const outcome = await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    verifyCommand: "node verify-probe.cjs",
    fastWaitSeconds: 0.5,
  });
  assert.ok("waitCommand" in outcome, "the verification keeps the run going");

  // No verification has started until the probe writes its marker, so there is nothing to cancel yet.
  for (let attempt = 0; attempt < 300 && !fs.existsSync(startedFile); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(fs.existsSync(startedFile), true, "the verification never started");

  const verifyPid = readRunState(runId)?.childPid;
  assert.equal(typeof verifyPid, "number", "the verification child has to be published as the run's child");
  assert.equal(isPidAlive(verifyPid), true, `the published child must be the live verification (pid ${verifyPid})`);

  const cancelled = await manageWorktree({ action: "cancel", cwd: repo, runHandle: `agy-${runId}` });
  assert.equal(cancelled.success, true, cancelled.message);
  assert.equal(isPidAlive(verifyPid), false, "the verification process tree must be dead before the revert");

  // Room for the unwound pipeline to finish and for any post-cancel spawn or write to show up.
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(fs.existsSync(lateFile), false, "a killed verification must not write after the cancel");
  assert.equal(readStubCalls(callsPath).length, 1, "a cancelled run must not start another turn");
  assert.equal(await git(repo, ["status", "--porcelain"]), "", "no post-cancel edit may survive in the checkout");
});

test("cancel aborts without touching the checkout when the Gateway session is not idle, then a retry reverts it", async (t) => {
  const runId = `cancel-gw-${process.pid}-${Date.now().toString(36)}`;
  const sessionId = "sess-cancel-gw";
  const { repo, bridgeScenarioPath } = await makeDispatchRepo(t, { sessionId });
  t.after(() => clearRunState(runId));

  const baselineTreeSha = (await captureWorkingTreeSnapshot(repo)).treeSha;
  fs.writeFileSync(path.join(repo, "auto-applied.ts"), "export const autoApplied = true;\n", "utf8");
  await writeRunState({
    status: "running",
    runId,
    sessionName: "s",
    repoRoot: repo,
    baselineTreeSha,
    sessionId,
    startedAt: Date.now(),
    workerPid: process.pid,
  });
  fs.writeFileSync(
    bridgeScenarioPath,
    JSON.stringify({
      interrupt_session: { sessionId, gateway: "online", interrupted: false, idle: false, reason: "still_running" },
    }),
    "utf8",
  );

  const first = await manageWorktree({ action: "cancel", cwd: repo, runHandle: `agy-${runId}` });
  assert.equal(first.success, false, first.message);
  assert.match(first.message, /did not go idle \(still_running\)/);
  assert.match(first.message, /left untouched/);
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), true, "a failed cancel must not revert");
  const kept = readRunState(runId);
  assert.equal(kept?.baselineTreeSha, baselineTreeSha, "the run record survives for the retry");
  assert.equal(kept?.sessionId, sessionId, "the session id survives for the retry");

  fs.writeFileSync(
    bridgeScenarioPath,
    JSON.stringify({
      interrupt_session: { sessionId, gateway: "online", interrupted: true, idle: true, reason: "interrupted" },
    }),
    "utf8",
  );

  const retry = await manageWorktree({ action: "cancel", cwd: repo, runHandle: `agy-${runId}` });
  assert.equal(retry.success, true, retry.message);
  assert.match(retry.message, /Cancelled run/);
  assert.match(retry.message, new RegExp(`Interrupted Gateway session ${sessionId}\\.`));
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), false, "the retry reverts the checkout");
  assert.equal(await git(repo, ["status", "--porcelain"]), "");
});

test("cancel reports the Gateway session it interrupted and reverts the checkout", async (t) => {
  const runId = `cancel-gw-ok-${process.pid}-${Date.now().toString(36)}`;
  const sessionId = "sess-cancel-gw-ok";
  const { repo, bridgeScenarioPath } = await makeDispatchRepo(t, { sessionId });
  t.after(() => clearRunState(runId));

  const baselineTreeSha = (await captureWorkingTreeSnapshot(repo)).treeSha;
  fs.writeFileSync(path.join(repo, "auto-applied.ts"), "export const autoApplied = true;\n", "utf8");
  await writeRunState({
    status: "running",
    runId,
    sessionName: "s",
    repoRoot: repo,
    baselineTreeSha,
    sessionId,
    startedAt: Date.now(),
    workerPid: process.pid,
  });
  fs.writeFileSync(
    bridgeScenarioPath,
    JSON.stringify({
      interrupt_session: { sessionId, gateway: "online", interrupted: true, idle: true, reason: "interrupted" },
    }),
    "utf8",
  );

  const cancelled = await manageWorktree({ action: "cancel", cwd: repo, runHandle: `agy-${runId}` });
  assert.equal(cancelled.success, true, cancelled.message);
  assert.match(cancelled.message, new RegExp(`Interrupted Gateway session ${sessionId}\\.`));
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), false, "the cancelled run's work is reverted");
  assert.equal(await git(repo, ["status", "--porcelain"]), "");
});

test("the wait CLI leaves a cancelled run record in place for a cancel retry", async (t) => {
  const runId = `wait-cancel-${process.pid}-${Date.now().toString(36)}`;
  t.after(() => clearRunState(runId));

  await writeRunState({
    status: "completed",
    runId,
    sessionName: "s",
    repoRoot: "/repo",
    baselineTreeSha: "tree-baseline",
    sessionId: "sess-wait-cancel",
    startedAt: Date.now() - 1_000,
    result: {
      success: false,
      cancelled: true,
      message: "Cancelled: the run's process tree was stopped.",
      timedOut: false,
    },
  });

  const output = await run(process.execPath, ["--import", "tsx", "src/wait.ts", runId], {
    cwd: path.resolve(import.meta.dirname, ".."),
    timeoutMs: 20_000,
  });
  assert.equal(output.code, 1, output.stderr);
  assert.ok(output.stdout.includes(formatFailedSentinel(runId)), output.stdout);
  assert.match(output.stdout, /Cancelled: the run's process tree was stopped\./);
  const kept = readRunState(runId);
  assert.ok(kept, "the cancelled record must survive the waiter");
  assert.equal(kept.baselineTreeSha, "tree-baseline");
  assert.equal(kept.sessionId, "sess-wait-cancel");
});

test("discard still refuses a live run, naming cancel as the way out", async (t) => {
  const runId = `live-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeRepo(t);
  t.after(() => clearRunState(runId));

  await writeRunState({
    status: "running",
    runId,
    sessionName: "s",
    repoRoot: repo,
    baselineTreeSha: "tree",
    startedAt: Date.now(),
    workerPid: process.pid,
  });

  const refused = await manageWorktree({ action: "discard", cwd: repo, runHandle: `agy-${runId}` });
  assert.equal(refused.success, false, "discard must not touch a live run");
  assert.match(refused.message, /still actively executing/);
  assert.match(refused.message, /cancel/);
});

test("a crashed run is still discardable, because its worker pid no longer answers", async (t) => {
  const runId = `abandoned-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeRepo(t);
  t.after(() => clearRunState(runId));

  const baselineTreeSha = (await captureWorkingTreeSnapshot(repo)).treeSha;
  await writeRunState({
    status: "running",
    runId,
    sessionName: "s",
    repoRoot: repo,
    baselineTreeSha,
    startedAt: Date.now(),
    workerPid: 2_147_483_647,
  });
  // Work the crashed run left behind: the discard is what has to remove it.
  fs.writeFileSync(path.join(repo, "crashed-write.ts"), "export const x = 1;\n", "utf8");

  const discarded = await manageWorktree({ action: "discard", cwd: repo, runHandle: `agy-${runId}` });
  assert.equal(discarded.success, true, discarded.message);
  assert.equal(fs.existsSync(path.join(repo, "crashed-write.ts")), false, "the crashed run's work is reverted");
});

test("inspect returns read-only state for kept runs and recomputes missing diffStats", async (t) => {
  const runId = `inspect-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t);
  t.after(() => clearRunState(runId));

  const dispatched = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(dispatched.success, true, dispatched.message);
  assert.equal(dispatched.changesKept, true);
  assert.equal(dispatched.diffStats?.totals.files, 1);

  const inspected = await manageWorktree({ action: "inspect", cwd: repo, runHandle: `agy-${runId}` });
  assert.equal(inspected.success, true, inspected.message);
  assert.equal(inspected.runId, runId);
  assert.equal(inspected.status, "completed");
  assert.equal(inspected.baselineTreeSha, dispatched.baselineTreeSha);
  assert.equal(inspected.afterTreeSha, dispatched.afterTreeSha);
  assert.equal(inspected.changesKept, true);
  assert.deepEqual(inspected.diffStats, dispatched.diffStats);
  assert.equal(inspected.verification, null);
  assert.ok(readRunState(runId), "inspect must leave the run state intact");

  // Simulate an older run record written before diffStats existed: inspect recomputes it from trees.
  const oldRunId = `inspect-old-${process.pid}-${Date.now().toString(36)}`;
  t.after(() => clearRunState(oldRunId));
  await writeRunState({
    status: "completed",
    runId: oldRunId,
    sessionName: "old",
    repoRoot: path.resolve(repo),
    baselineTreeSha: dispatched.baselineTreeSha,
    startedAt: Date.now() - 1000,
    result: {
      success: true,
      afterTreeSha: dispatched.afterTreeSha,
      changesKept: true,
      verification: { command: "npm test", exitCode: 0, timedOut: false, passed: true, turns: 1 },
    },
  });
  const recomputed = await manageWorktree({ action: "inspect", cwd: repo, activeRunId: oldRunId });
  assert.equal(recomputed.success, true, recomputed.message);
  assert.equal(recomputed.diffStats?.totals.files, 1);
  assert.equal(recomputed.verification?.passed, true);
  assert.match(recomputed.message, /Verification: passed\./);

  // Wrong repoRoot is refused even for read-only inspect.
  const { repo: otherRepo } = await makeRepo(t);
  const wrongRepo = await manageWorktree({ action: "inspect", cwd: otherRepo, runHandle: `agy-${runId}` });
  assert.equal(wrongRepo.success, false);
  assert.match(wrongRepo.message, /Refusing to inspect/);

  // Missing run record returns success: false cleanly.
  const missing = await manageWorktree({ action: "inspect", cwd: repo, runHandle: "agy-does-not-exist" });
  assert.equal(missing.success, false);
  assert.match(missing.message, /No run record found/);
});

test("list returns classified runs for the repository without requiring runHandle", async (t) => {
  const { repo } = await makeRepo(t);
  const { repo: otherRepo } = await makeRepo(t);
  const tag = `${process.pid}-${Date.now().toString(36)}`;
  const liveId = `list-live-${tag}`;
  const abandonedId = `list-abandoned-${tag}`;
  const completedId = `list-completed-${tag}`;
  const cancelledId = `list-cancelled-${tag}`;
  const otherId = `list-other-${tag}`;

  t.after(async () => {
    for (const runId of [liveId, abandonedId, completedId, cancelledId, otherId]) {
      await clearRunState(runId);
    }
  });

  // Empty repo lists cleanly.
  const empty = await manageWorktree({ action: "list", cwd: repo });
  assert.equal(empty.success, true, empty.message);
  assert.deepEqual(empty.runs, []);
  assert.match(empty.message, /No runs found/);

  await writeRunState({
    status: "running",
    runId: liveId,
    sessionName: "live-task",
    repoRoot: repo,
    sessionId: "sess-live",
    startedAt: 4_000,
    workerPid: process.pid,
  });
  await writeRunState({
    status: "running",
    runId: abandonedId,
    sessionName: "crashed-task",
    repoRoot: repo,
    sessionId: "sess-abandoned",
    startedAt: 3_000,
    workerPid: 2_147_483_647,
  });
  await writeRunState({
    status: "completed",
    runId: completedId,
    sessionName: "kept-task",
    repoRoot: repo,
    sessionId: "sess-kept",
    startedAt: 2_000,
    result: {
      success: true,
      changesKept: true,
      diffStats: {
        files: [{ path: "a.ts", status: "M", added: 10, removed: 2 }],
        totals: { files: 1, added: 10, removed: 2 },
      },
      verification: { command: "npm test", exitCode: 0, timedOut: false, passed: true, turns: 1 },
    },
  });
  await writeRunState({
    status: "completed",
    runId: cancelledId,
    sessionName: "cancelled-task",
    repoRoot: repo,
    sessionId: "sess-cancelled",
    startedAt: 1_000,
    result: {
      success: false,
      cancelled: true,
      changesKept: false,
    },
  });
  await writeRunState({
    status: "running",
    runId: otherId,
    sessionName: "other-repo-task",
    repoRoot: otherRepo,
    startedAt: 5_000,
    workerPid: process.pid,
  });

  // Works from a subdirectory of the repo too.
  const subdir = path.join(repo, "nested");
  fs.mkdirSync(subdir, { recursive: true });

  const listed = await manageWorktree({ action: "list", cwd: subdir });
  assert.equal(listed.success, true, listed.message);
  assert.equal(listed.repoRoot, path.resolve(repo));
  assert.equal(listed.runs?.length, 4);

  const [live, abandoned, completed, cancelled] = listed.runs ?? [];
  assert.equal(live.runId, liveId);
  assert.equal(live.runHandle, `agy-${liveId}`);
  assert.equal(live.status, "running");
  assert.equal(live.abandoned, false);
  assert.equal(live.sessionId, "sess-live");
  assert.equal(live.sessionName, "live-task");
  assert.equal(live.startedAt, 4_000);
  assert.equal(live.changesKept, false);
  assert.equal(live.diffStats, undefined);
  assert.equal(live.verification, undefined);
  assert.ok(live.waitCommand?.includes(liveId), "live runs include a waitCommand");

  assert.equal(abandoned.runId, abandonedId);
  assert.equal(abandoned.status, "abandoned");
  assert.equal(abandoned.abandoned, true);
  assert.equal(abandoned.waitCommand, undefined, "abandoned runs omit waitCommand");

  assert.equal(completed.runId, completedId);
  assert.equal(completed.runHandle, `agy-${completedId}`);
  assert.equal(completed.status, "completed");
  assert.equal(completed.abandoned, false);
  assert.equal(completed.changesKept, true);
  assert.deepEqual(completed.diffStats, { totals: { files: 1, added: 10, removed: 2 } });
  assert.deepEqual(completed.verification, { passed: true });
  assert.equal(completed.waitCommand, undefined);

  assert.equal(cancelled.runId, cancelledId);
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.abandoned, false);
  assert.equal(cancelled.changesKept, false);
  assert.equal(cancelled.waitCommand, undefined);

  // includeCompleted: false returns only running and abandoned runs.
  const activeOnly = await manageWorktree({ action: "list", cwd: repo, includeCompleted: false });
  assert.equal(activeOnly.success, true, activeOnly.message);
  assert.deepEqual(
    activeOnly.runs?.map((entry) => entry.runId),
    [liveId, abandonedId],
  );

  // Non-git directory fails cleanly.
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-nongit-"));
  t.after(() => fs.rmSync(nonGitDir, { recursive: true, force: true }));
  const badCwd = await manageWorktree({ action: "list", cwd: nonGitDir });
  assert.equal(badCwd.success, false);
  assert.match(badCwd.message, /not a git repository/);
});

test("inspect returns summary and on-demand isolated diff with optional paths", async (t) => {
  const runId = `inspect-diff-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeRepo(t);
  t.after(() => clearRunState(runId));

  fs.writeFileSync(path.join(repo, "keep.ts"), "export const keep = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "other.ts"), "export const other = 1;\n", "utf8");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "seed files for inspect diff"]);
  const baselineTreeSha = (await captureWorkingTreeSnapshot(repo)).treeSha;

  fs.writeFileSync(path.join(repo, "keep.ts"), "export const keep = 2;\n", "utf8");
  fs.writeFileSync(path.join(repo, "other.ts"), "export const other = 2;\n", "utf8");
  fs.writeFileSync(path.join(repo, "added.ts"), "export const added = 1;\n", "utf8");
  const afterTreeSha = (await captureWorkingTreeSnapshot(repo)).treeSha;

  // Post-run user edit in the working tree must NOT appear in the isolated baseline..after diff.
  fs.writeFileSync(path.join(repo, "user-edit.ts"), "export const user = true;\n", "utf8");

  await writeRunState({
    status: "completed",
    runId,
    sessionName: "inspect-diff",
    repoRoot: path.resolve(repo),
    baselineTreeSha,
    startedAt: Date.now() - 500,
    result: {
      success: true,
      afterTreeSha,
      changesKept: true,
      summary: "Updated keep.ts, other.ts, and added added.ts.",
    },
  });

  // Default inspect returns summary but omits diff body.
  const compact = await manageWorktree({ action: "inspect", cwd: repo, runHandle: `agy-${runId}` });
  assert.equal(compact.success, true, compact.message);
  assert.equal(compact.summary, "Updated keep.ts, other.ts, and added added.ts.");
  assert.equal(compact.diff, undefined);
  assert.equal(compact.diffStats?.totals.files, 3);

  // includeDiff: true returns full isolated baseline..after diff.
  const full = await manageWorktree({
    action: "inspect",
    cwd: repo,
    runHandle: `agy-${runId}`,
    includeDiff: true,
  });
  assert.equal(full.success, true, full.message);
  assert.equal(full.summary, "Updated keep.ts, other.ts, and added added.ts.");
  assert.equal(full.diffTruncated, false);
  assert.match(full.diff ?? "", /^diff --git a\/keep\.ts b\/keep\.ts$/m);
  assert.match(full.diff ?? "", /^diff --git a\/other\.ts b\/other\.ts$/m);
  assert.match(full.diff ?? "", /^diff --git a\/added\.ts b\/added\.ts$/m);
  assert.doesNotMatch(full.diff ?? "", /user-edit\.ts/, "post-run user edits stay outside the isolated patch");

  // includeDiff: true + paths returns only the requested files' diff.
  const scoped = await manageWorktree({
    action: "inspect",
    cwd: repo,
    runHandle: `agy-${runId}`,
    includeDiff: true,
    paths: ["keep.ts", "added.ts"],
  });
  assert.equal(scoped.success, true, scoped.message);
  assert.match(scoped.diff ?? "", /^diff --git a\/keep\.ts b\/keep\.ts$/m);
  assert.match(scoped.diff ?? "", /^diff --git a\/added\.ts b\/added\.ts$/m);
  assert.doesNotMatch(scoped.diff ?? "", /other\.ts/);

  // Escaping path is refused.
  const escaped = await manageWorktree({
    action: "inspect",
    cwd: repo,
    runHandle: `agy-${runId}`,
    includeDiff: true,
    paths: ["../outside.ts"],
  });
  assert.equal(escaped.success, false);
  assert.match(escaped.message, /Refusing to inspect invalid path/);
});

test("discard with paths surgically reverts selected files and refreshes retained run state", async (t) => {
  const runId = `partial-discard-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeRepo(t);
  t.after(() => clearRunState(runId));

  fs.writeFileSync(path.join(repo, "good.ts"), "export const good = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "bad.ts"), "export const bad = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "user.ts"), "export const user = 1;\n", "utf8");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "seed files for partial discard"]);
  const baselineTreeSha = (await captureWorkingTreeSnapshot(repo)).treeSha;

  fs.writeFileSync(path.join(repo, "good.ts"), "export const good = 2;\n", "utf8");
  fs.writeFileSync(path.join(repo, "bad.ts"), "export const bad = 2;\n", "utf8");
  fs.writeFileSync(path.join(repo, "bad-added.ts"), "export const badAdded = 1;\n", "utf8");
  const afterTreeSha = (await captureWorkingTreeSnapshot(repo)).treeSha;

  // User edits an unrelated file after the run finishes: must survive and must NOT leak into afterTreeSha.
  fs.writeFileSync(path.join(repo, "user.ts"), "export const user = 99;\n", "utf8");

  await writeRunState({
    status: "completed",
    runId,
    sessionName: "partial-discard",
    repoRoot: path.resolve(repo),
    baselineTreeSha,
    startedAt: Date.now() - 500,
    result: {
      success: true,
      afterTreeSha,
      changesKept: true,
      summary: "Edited good.ts, bad.ts and added bad-added.ts.",
    },
  });

  // Guardrails: empty paths, escaping paths, and paths on cancel are refused.
  const emptyPaths = await manageWorktree({
    action: "discard",
    cwd: repo,
    runHandle: `agy-${runId}`,
    paths: [],
  });
  assert.equal(emptyPaths.success, false);
  assert.match(emptyPaths.message, /empty paths list/);

  const escapingPath = await manageWorktree({
    action: "discard",
    cwd: repo,
    runHandle: `agy-${runId}`,
    paths: ["../outside.ts"],
  });
  assert.equal(escapingPath.success, false);
  assert.match(escapingPath.message, /Refusing to discard invalid path/);

  const cancelWithPaths = await manageWorktree({
    action: "cancel",
    cwd: repo,
    runHandle: `agy-${runId}`,
    paths: ["bad.ts"],
  });
  assert.equal(cancelWithPaths.success, false);
  assert.match(cancelWithPaths.message, /Refusing to cancel with paths/);

  // Discarding a file the run never touched reverts nothing and retains the run state.
  const noMatch = await manageWorktree({
    action: "discard",
    cwd: repo,
    runHandle: `agy-${runId}`,
    paths: ["user.ts"],
  });
  assert.equal(noMatch.success, true, noMatch.message);
  assert.deepEqual(noMatch.reverted, []);
  assert.equal(noMatch.changesKept, true);
  assert.equal(noMatch.diffStats?.totals.files, 3);
  assert.equal(fs.readFileSync(path.join(repo, "user.ts"), "utf8"), "export const user = 99;\n");

  // Surgically discard bad.ts and bad-added.ts while keeping good.ts.
  const partial = await manageWorktree({
    action: "discard",
    cwd: repo,
    runHandle: `agy-${runId}`,
    paths: ["bad.ts", "bad-added.ts"],
  });
  assert.equal(partial.success, true, partial.message);
  assert.deepEqual([...(partial.reverted ?? [])].sort(), ["bad-added.ts", "bad.ts"]);
  assert.equal(partial.changesKept, true);
  assert.notEqual(partial.afterTreeSha, afterTreeSha);
  assert.notEqual(partial.afterTreeSha, baselineTreeSha);
  assert.deepEqual(
    partial.diffStats?.files.map((file) => file.path),
    ["good.ts"],
    "diffStats must refresh to only the remaining run edit and exclude post-run user edits",
  );
  assert.equal(fs.readFileSync(path.join(repo, "bad.ts"), "utf8"), "export const bad = 1;\n");
  assert.equal(fs.existsSync(path.join(repo, "bad-added.ts")), false);
  assert.equal(fs.readFileSync(path.join(repo, "good.ts"), "utf8"), "export const good = 2;\n");
  assert.equal(fs.readFileSync(path.join(repo, "user.ts"), "utf8"), "export const user = 99;\n");

  // Retained run state reflects the refreshed afterTreeSha / diffStats, and inspect sees only good.ts.
  const inspected = await manageWorktree({
    action: "inspect",
    cwd: repo,
    runHandle: `agy-${runId}`,
    includeDiff: true,
  });
  assert.equal(inspected.success, true, inspected.message);
  assert.equal(inspected.afterTreeSha, partial.afterTreeSha);
  assert.equal(inspected.diffStats?.totals.files, 1);
  assert.match(inspected.diff ?? "", /^diff --git a\/good\.ts b\/good\.ts$/m);
  assert.doesNotMatch(inspected.diff ?? "", /bad\.ts|bad-added\.ts|user\.ts/);

  // Discarding the last remaining file via paths clears the run state cleanly.
  const finalDiscard = await manageWorktree({
    action: "discard",
    cwd: repo,
    runHandle: `agy-${runId}`,
    paths: ["good.ts"],
  });
  assert.equal(finalDiscard.success, true, finalDiscard.message);
  assert.deepEqual(finalDiscard.reverted, ["good.ts"]);
  assert.equal(finalDiscard.changesKept, false);
  assert.equal(finalDiscard.afterTreeSha, baselineTreeSha);
  assert.equal(finalDiscard.diffStats?.totals.files, 0);
  assert.equal(fs.readFileSync(path.join(repo, "good.ts"), "utf8"), "export const good = 1;\n");
  assert.equal(fs.readFileSync(path.join(repo, "user.ts"), "utf8"), "export const user = 99;\n");
  assert.equal(readRunState(runId), null, "run state is cleared once all run edits are discarded");
});

/**
 * 'close' waits for every holder of the child's stdout/stderr pipes, so a detached grandchild that
 * inherited them can keep it away forever. The exit event is the only proof the run itself is over.
 */
test("a run whose child leaves a grandchild on the stream still settles", async (t) => {
  const runId = `leak-${process.pid}-${Date.now().toString(36)}`;
  const pidFile = path.join(os.tmpdir(), `hermes-worker-leak-${runId}.pid`);
  const previousPidFile = process.env.HCLI_LEAK_PID_FILE;
  process.env.HCLI_LEAK_PID_FILE = pidFile;
  t.after(() => {
    if (previousPidFile === undefined) delete process.env.HCLI_LEAK_PID_FILE;
    else process.env.HCLI_LEAK_PID_FILE = previousPidFile;
    try {
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      if (Number.isFinite(pid) && pid > 0) process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
    fs.rmSync(pidFile, { force: true });
  });
  const { repo } = await makeDispatchRepo(t, { leakStdoutMs: 25_000 });

  const startedAt = Date.now();
  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  const elapsed = Date.now() - startedAt;

  assert.equal(result.success, true, result.message);
  assert.equal(result.changesKept, true);
  assert.ok(elapsed < 12_000, `the dispatch waited out the leaked stream handle (${elapsed}ms)`);
});

/**
 * A cancellation is a terminal record written from another process, so the dispatcher reads it
 * rather than remembering it. A `running` record queued before that write must not land after it:
 * the pipeline would then diff a checkout the cancel is reverting.
 */
test("a cancelled record is never downgraded by a late running publish", async (t) => {
  const runId = `downgrade-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, { sleepMs: 1_200 });
  t.after(() => clearRunState(runId));

  // What manageWorktree('cancel') writes: the run is settled from outside the dispatcher.
  const started = {
    status: "running" as const,
    runId,
    sessionName: "s",
    repoRoot: repo,
    baselineTreeSha: "tree",
    startedAt: Date.now(),
  };
  const terminal = {
    ...started,
    status: "completed" as const,
    result: { success: false, cancelled: true, message: "Cancelled: killed the run's process tree.", timedOut: false },
  };
  await writeRunState(started);

  const realWriteFile = fsp.writeFile.bind(fsp);
  const stateTarget = path.resolve(`${runStatePath(runId)}.tmp`);
  const handle = mock.method(fsp, "writeFile", async (target: unknown, data: unknown, options?: unknown) => {
    if (path.resolve(String(target)) === stateTarget && String(data).includes('"status":"running"')) {
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return realWriteFile(
      target as Parameters<typeof fsp.writeFile>[0],
      data as Parameters<typeof fsp.writeFile>[1],
      options as Parameters<typeof fsp.writeFile>[2],
    );
  });
  t.after(() => handle.mock.restore());

  const dispatched = dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 0.2,
  });
  // The dispatch's own `running` writes are still queued when the cancel record lands.
  await new Promise((resolve) => setTimeout(resolve, 250));
  await writeRunState(terminal);

  // Outlast the child, so the queued writes and the pipeline have both settled.
  await new Promise((resolve) => setTimeout(resolve, 1_600));
  const outcome = await dispatched;
  assert.equal(outcome.runId, runId);

  const after = readRunState(runId);
  assert.equal(after?.status, "completed", "a terminal record must never be downgraded to running");
  assert.equal(
    (after?.result as { cancelled?: unknown } | undefined)?.cancelled,
    true,
    "the cancel verdict must survive the queued running write",
  );
});

test("raceFastWait reports a timeout without leaving a timer behind", async () => {
  let settled = false;
  const pending = new Promise<string>((resolve) => {
    setTimeout(() => {
      settled = true;
      resolve("late");
    }, 5_000).unref();
  });

  const raced = await raceFastWait(pending, 0.05);
  assert.equal(raced.done, false);
  assert.equal(settled, false, "the slow promise must not have resolved");

  const immediate = await raceFastWait(Promise.resolve(42), 30);
  assert.deepEqual(immediate, { done: true, value: 42 });
});


test("runMetadata sums Hermes' bare token keys and pads every segment", () => {
  const bare = runMetadata({
    durationMs: 1_000,
    sessionId: null,
    tokens: { input: 50, output: 10, cache_read: 5 },
  });
  assert.equal(bare.brackets, " [tokens: 65]");

  // `total` short-circuits the parts, exactly as `total_tokens` does.
  const explicit = runMetadata({ durationMs: 0, sessionId: null, tokens: { total: 500, input: 1 } });
  assert.equal(explicit.brackets, " [tokens: 500]");

  const full = runMetadata({
    durationMs: 12_345,
    sessionId: "sess-1",
    tokens: { total_tokens: 987 },
  });
  assert.equal(full.duration, " in 12.3s");
  assert.equal(full.brackets, " [session: sess-1] [tokens: 987]");

  // Absent everything: no leading space, no empty brackets.
  assert.deepEqual(runMetadata({ durationMs: null, sessionId: null, tokens: null }), {
    duration: "",
    brackets: "",
  });

  // A zeroed or empty usage record is no count at all.
  assert.equal(
    runMetadata({ durationMs: null, sessionId: "s", tokens: { input_tokens: 0 } }).brackets,
    " [session: s]",
  );
});

test("the session id is parsed off stderr before the stream reports one", () => {
  assert.equal(parseSessionIdLine("Session: 20261113_173352_f15a8a"), "20261113_173352_f15a8a");
  assert.equal(parseSessionIdLine("  Session: abc123  "), "abc123");
  // The gateway prints "session_id: ..." after the turn: that line must not be mistaken for it.
  assert.equal(parseSessionIdLine("session_id: other"), null);
  assert.equal(parseSessionIdLine("Warning: Session: bogus"), null);
  assert.equal(parseSessionIdLine(""), null);
});

test("a silently downgraded model is detectable in the session row", () => {
  const fallback = parseGatewayRuntime(
    JSON.stringify({
      _usage_anchor: { prompt_tokens: 1 },
      gateway_runtime: { provider: "openrouter", base_url: "https://openrouter.ai/api/v1/", fallback_active: true },
    }),
  );
  assert.equal(fallback.provider, "openrouter");
  assert.equal(fallback.fallbackActive, true);

  const primary = parseGatewayRuntime(JSON.stringify({ gateway_runtime: { provider: "opencode-go" } }));
  assert.equal(primary.provider, "opencode-go");
  assert.equal(primary.fallbackActive, false);

  assert.deepEqual(parseGatewayRuntime(null), { provider: null, fallbackActive: false });
  assert.deepEqual(parseGatewayRuntime("{not json"), { provider: null, fallbackActive: false });
});

test("the hook sandbox and the repo bin directory travel in the child env", () => {
  const env = sandboxedGitEnv({ PATH: "/usr/bin" }, "C:\\temp\\hooks", "C:\\repo");
  assert.equal(env.GIT_CONFIG_COUNT, "1");
  assert.equal(env.GIT_CONFIG_KEY_0, "core.hooksPath");
  assert.equal(env.GIT_CONFIG_VALUE_0, "C:\\temp\\hooks");
  assert.equal(env.PATH, `C:\\repo\\node_modules\\.bin${path.delimiter}/usr/bin`);
  assert.equal(env["PATH ".trim()], env.PATH);

  // Windows passes Path, not PATH: appending to the wrong key would leave the bin dir invisible.
  const windows = sandboxedGitEnv({ Path: "C:\\Windows" }, "h", "C:\\repo");
  assert.equal(windows.Path, `C:\\repo\\node_modules\\.bin${path.delimiter}C:\\Windows`);
  assert.equal(windows.PATH, undefined);

  const empty = sandboxedGitEnv({}, "h", "C:\\repo");
  assert.equal(empty.PATH, `C:\\repo\\node_modules\\.bin`);
});

test("dispatchHermesTask fails fast when another live run already owns the same checkout", async (t) => {
  const activeRunId = `active-${process.pid}-${Date.now().toString(36)}`;
  const blockedRunId = `blocked-${process.pid}-${Date.now().toString(36)}`;
  const { repo, callsPath } = await makeDispatchRepo(t);
  const subDir = path.join(repo, "nested");
  fs.mkdirSync(subDir, { recursive: true });
  t.after(async () => {
    await clearRunState(activeRunId);
    await clearRunState(blockedRunId);
  });

  await writeRunState({
    status: "running",
    runId: activeRunId,
    sessionName: "[AGY] active",
    repoRoot: path.resolve(repo),
    startedAt: Date.now(),
    workerPid: process.pid,
    sessionId: "sess-conflict-42",
  });

  for (const targetCwd of [repo, subDir]) {
    await assert.rejects(
      () =>
        dispatchHermesTask({
          cwd: targetCwd,
          prompt: "Second overlapping dispatch.",
          runId: blockedRunId,
          fastWaitSeconds: 120,
        }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Refused to dispatch/);
        assert.match(error.message, new RegExp(activeRunId));
        assert.match(error.message, new RegExp(`agy-${activeRunId}`));
        assert.match(error.message, /sess-conflict-42/);
        assert.match(error.message, /wait\.(js|ts)/);
        assert.match(error.message, /action=cancel/);
        return true;
      },
    );
  }

  assert.equal(readStubCalls(callsPath).length, 0, "a refused overlapping dispatch must never spawn Hermes");
});

test("dispatchHermesTask ignores an abandoned run record for the same checkout", async (t) => {
  const abandonedRunId = `abandoned-${process.pid}-${Date.now().toString(36)}`;
  const freshRunId = `fresh-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t);
  t.after(async () => {
    await clearRunState(abandonedRunId);
    await clearRunState(freshRunId);
  });

  await writeRunState({
    status: "running",
    runId: abandonedRunId,
    sessionName: "[AGY] dead",
    repoRoot: path.resolve(repo),
    startedAt: Date.now() - 10_000,
    workerPid: 2_147_483_647,
    sessionId: "sess-dead",
  });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts.",
    runId: freshRunId,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(result.success, true, result.message);
});

test("simultaneous dispatches against the same checkout serialize via reservation and reject the overlap", async (t) => {
  const runA = `race-a-${process.pid}-${Date.now().toString(36)}`;
  const runB = `race-b-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, { sleepMs: 400 });
  t.after(async () => {
    await clearRunState(runA);
    await clearRunState(runB);
  });

  const [outcomeA, outcomeB] = await Promise.allSettled([
    dispatchHermesTask({
      cwd: repo,
      prompt: "First concurrent dispatch.",
      runId: runA,
      fastWaitSeconds: 0.1,
    }),
    dispatchHermesTask({
      cwd: repo,
      prompt: "Second concurrent dispatch.",
      runId: runB,
      fastWaitSeconds: 0.1,
    }),
  ]);

  const fulfilled = [outcomeA, outcomeB].filter((o) => o.status === "fulfilled");
  const rejected = [outcomeA, outcomeB].filter((o) => o.status === "rejected");
  assert.equal(fulfilled.length, 1, "exactly one simultaneous dispatch may acquire the checkout");
  assert.equal(rejected.length, 1, "the overlapping dispatch must be rejected");

  const winnerRunId = fulfilled[0].value.runId;
  const err = rejected[0].reason as Error;
  assert.match(err.message, /Refused to dispatch/);
  assert.match(err.message, new RegExp(winnerRunId));
  assert.match(err.message, new RegExp(`agy-${winnerRunId}`));
  assert.match(err.message, /action=cancel/);

  // Wait for the winning background run to finish so temp dirs clean up cleanly.
  for (let attempt = 0; attempt < 100 && readRunState(winnerRunId)?.status !== "completed"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});

test("concurrent dispatches against different checkouts do not block each other", async (t) => {
  const runA = `diff-a-${process.pid}-${Date.now().toString(36)}`;
  const runB = `diff-b-${process.pid}-${Date.now().toString(36)}`;
  const { repo: repoA } = await makeDispatchRepo(t, { sleepMs: 250 });
  const { repo: repoB } = await makeRepo(t);
  t.after(async () => {
    await clearRunState(runA);
    await clearRunState(runB);
  });

  const [resA, resB] = (await Promise.all([
    dispatchHermesTask({
      cwd: repoA,
      prompt: "Work in repoA.",
      runId: runA,
      fastWaitSeconds: 120,
    }),
    dispatchHermesTask({
      cwd: repoB,
      prompt: "Work in repoB.",
      runId: runB,
      fastWaitSeconds: 120,
    }),
  ])) as [DispatchResult, DispatchResult];

  assert.equal(resA.success, true, resA.message);
  assert.equal(resB.success, true, resB.message);
});
