import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_FAST_WAIT_SECONDS,
  DEFAULT_MAX_COMPACTS,
  DEFAULT_MODEL,
  DEFAULT_REASONING,
  buildChatArgs,
  captureWorkingTreeSnapshot,
  dispatchHermesTask,
  priorSessionHandoffPrompt,
  readUsageReport,
  runMetadata,
  runVerifyCommand,
  uniqueSessionTitle,
  verificationRetryPrompt,
  workspaceDeltaPrompt,
  type DispatchOptions,
  type DispatchResult,
} from "../src/hermes-cli.js";
import {
  clearConversationSession,
  clearRunState,
  readConversationSession,
  readRunState,
  writeConversationSession,
} from "../src/run-registry.js";
import {
  branchExists,
  flagOf,
  git,
  headSha,
  headTreeSha,
  makeDispatchRepo,
  makeRepo,
  readStubCalls,
  rearmStub,
  type StubOptions,
  type StubPayload,
} from "./hermes-cli-fixture.js";

const turnPayload = (home: string): StubPayload => ({
  first: { file: "turn-1.ts", content: "export const turn = 1;\n" },
  later: { file: "turn-2.ts", content: "export const turn = 2;\n" },
  marker: path.join(home, "turn-marker"),
});

const turnStub = (sessionId: string, home: string, callsPath: string): StubOptions => ({
  sessionId,
  writeUsage: { session_id: sessionId, model: DEFAULT_MODEL, provider: "opencode-go", failed: false },
  payload: turnPayload(home),
  argvLog: callsPath,
});

test("a second turn on one conversation resumes the remembered session", async (t) => {
  const stamp = `${process.pid}-${Date.now().toString(36)}`;
  const conversationId = `conv-resume-${stamp}`;
  const { repo, home, callsPath } = await makeDispatchRepo(t, { sessionId: "sess-turn" });
  rearmStub(turnStub("sess-turn", home, callsPath));
  process.env.HERMES_HOME = home;
  t.after(() => clearConversationSession(conversationId, repo));

  const first = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Create turn-1.ts.",
    conversationId,
    runId: `mt1-${stamp}`,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(first.success, true, first.message);
  assert.deepEqual(first.modifiedFiles, ["turn-1.ts"]);

  const remembered = await readConversationSession(conversationId, repo);
  assert.equal(remembered?.sessionId, "sess-turn");
  assert.equal(remembered?.initialTreeSha, first.baselineTreeSha);
  assert.equal(remembered?.lastAfterTreeSha, first.afterTreeSha);

  const second = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Now create turn-2.ts.",
    conversationId,
    runId: `mt2-${stamp}`,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(second.success, true, second.message);
  assert.deepEqual(second.modifiedFiles, ["turn-2.ts"], "the second turn's own work only");
  assert.equal(second.baselineTreeSha, first.afterTreeSha, "the checkout carries the first turn's work");
  assert.equal(second.sessionId, "sess-turn");

  const calls = readStubCalls(callsPath);
  assert.equal(calls.length, 2);
  const resumeArgv = calls[1].argv;
  assert.equal(flagOf(resumeArgv, "--resume"), "sess-turn", "the remembered session is resumed");
  for (const forbidden of ["--model", "--provider", "-c", "--create-if-missing"]) {
    assert.equal(resumeArgv.includes(forbidden), false, `${forbidden} must not travel on a resume`);
  }
  // The checkout did not move between the turns, so there is no delta to announce.
  assert.equal(
    calls[1].prompt?.includes("[WORKSPACE DELTA SINCE LAST TURN]") ?? false,
    false,
    "an unchanged checkout needs no delta prompt",
  );
});

test("a changed checkout since the last turn is announced in the delta prompt", async (t) => {
  const stamp = `${process.pid}-${Date.now().toString(36)}`;
  const conversationId = `conv-delta-${stamp}`;
  const { repo, home, callsPath } = await makeDispatchRepo(t, { sessionId: "sess-delta" });
  rearmStub(turnStub("sess-delta", home, callsPath));
  process.env.HERMES_HOME = home;
  t.after(() => clearConversationSession(conversationId, repo));

  const first = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Create turn-1.ts.",
    conversationId,
    runId: `delta1-${stamp}`,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(first.success, true, first.message);

  // The user keeps working in the checkout while the agent is between turns.
  fs.writeFileSync(path.join(repo, "README.md"), "# fixture\n\nmoved while you were away\n", "utf8");
  fs.writeFileSync(path.join(repo, "between-turns.ts"), "export const between = 1;\n", "utf8");

  const second = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Now create turn-2.ts.",
    conversationId,
    runId: `delta2-${stamp}`,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(second.success, true, second.message);

  const prompt = readStubCalls(callsPath)[1].prompt ?? "";
  assert.equal(
    prompt.startsWith("[WORKSPACE DELTA SINCE LAST TURN]"),
    true,
    `the second turn must open with the delta, got:\n${prompt.slice(0, 400)}`,
  );
  assert.match(prompt, /- README\.md/, "the changed tracked file is named");
  assert.match(prompt, /- between-turns\.ts/, "the file that appeared is named");
  assert.match(prompt, /Now create turn-2\.ts\./, "the caller's prompt still follows the delta");
});

test("newSession ignores the remembered binding and creates a fresh session", async (t) => {
  const stamp = `${process.pid}-${Date.now().toString(36)}`;
  const conversationId = `conv-new-${stamp}`;
  const { repo, home, callsPath } = await makeDispatchRepo(t, { sessionId: "sess-fresh" });
  rearmStub(turnStub("sess-fresh", home, callsPath));
  process.env.HERMES_HOME = home;
  t.after(() => clearConversationSession(conversationId, repo));

  const first = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Create turn-1.ts.",
    conversationId,
    sessionName: "[AGY] shared title",
    runId: `new1-${stamp}`,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(first.success, true, first.message);

  const second = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Start over and create turn-2.ts.",
    conversationId,
    newSession: true,
    sessionName: "[AGY] shared title",
    runId: `new2-${stamp}`,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(second.success, true, second.message);

  const firstArgv = readStubCalls(callsPath)[0].argv;
  const freshArgv = readStubCalls(callsPath)[1].argv;
  assert.equal(freshArgv.includes("--resume"), false, "a fresh session must not resume the old one");
  assert.equal(freshArgv.includes("--create-if-missing"), true);
  assert.equal(freshArgv.includes("--model"), true, "a created session is pinned to the model again");
  assert.equal(freshArgv.includes("-c"), true, "a created session is named");
  assert.notEqual(
    flagOf(freshArgv, "-c"),
    flagOf(firstArgv, "-c"),
    "the same sessionName must not resolve to the session the previous run created",
  );
  assert.ok(String(flagOf(freshArgv, "-c")).endsWith(`#new2-${stamp}`), String(flagOf(freshArgv, "-c")));

  // The binding is replaced by the fresh session, not left pointing at the abandoned one. With the
  // old record ignored, the new conversation starts at this dispatch's own baseline.
  const rebound = await readConversationSession(conversationId, repo);
  assert.equal(rebound?.sessionId, "sess-fresh");
  assert.equal(rebound?.initialTreeSha, second.baselineTreeSha);
  assert.equal(rebound?.lastAfterTreeSha, second.afterTreeSha);
});

type SessionProbe = NonNullable<DispatchOptions["sessionProbe"]>;

/** A probe that reports how far past the budget a session already is. */
const compactionProbe = (compactionCount: number, summary: string | null = null): SessionProbe =>
  async (sessionId) => ({
    reasoning: null,
    model: DEFAULT_MODEL,
    provider: "opencode-go",
    fallbackActive: false,
    known: true,
    tipSessionId: sessionId,
    compactionCount,
    compactionSummary: summary,
    lastAssistantSummary: null,
  });

test("a session at the compaction budget rotates into a fresh one with a handoff", async (t) => {
  const runId = `rotate-${process.pid}-${Date.now().toString(36)}`;
  const { repo, callsPath } = await makeDispatchRepo(t);

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Finish the refactor.",
    resumeSessionId: "sess-compacted",
    sessionProbe: compactionProbe(2, "Refactored the loader and left the tests failing."),
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.sessionRotated, true, `a compacted session must rotate: ${result.message}`);
  const argv = readStubCalls(callsPath)[0].argv;
  assert.equal(argv.includes("--resume"), false, "the compacted session must not be resumed");
  assert.equal(argv.includes("--create-if-missing"), true, "a fresh session is created");
  const name = flagOf(argv, "-c");
  assert.ok(name, "a created session needs a name");
  assert.match(name as string, /\(cont\. 1\) #/, "the rotated session needs a name no earlier turn used");
  assert.ok((name as string).endsWith(`#${runId}`), `a fresh create title is unique to the run: ${name}`);

  const prompt = readStubCalls(callsPath)[0].prompt ?? "";
  assert.equal(prompt.startsWith("[PRIOR SESSION HANDOFF]"), true, `got:\n${prompt.slice(0, 400)}`);
  assert.match(prompt, /previous session: sess-compacted/);
  assert.match(prompt, /compacted 2 time\(s\)/);
  assert.match(prompt, /Refactored the loader and left the tests failing\./);
  assert.match(prompt, /Finish the refactor\./, "the caller's prompt still follows the handoff");
  assert.equal(result.success, true, result.message);
});

test("a session under the budget is resumed, and HERMES_MAX_COMPACTS sets the budget", async (t) => {
  const stamp = `${process.pid}-${Date.now().toString(36)}`;
  const previous = process.env.HERMES_MAX_COMPACTS;
  process.env.HERMES_MAX_COMPACTS = "3";
  t.after(() => {
    if (previous === undefined) delete process.env.HERMES_MAX_COMPACTS;
    else process.env.HERMES_MAX_COMPACTS = previous;
  });
  const { repo, callsPath } = await makeDispatchRepo(t);

  const under = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Keep going.",
    resumeSessionId: "sess-ok",
    sessionProbe: compactionProbe(2),
    runId: `under-${stamp}`,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(under.sessionRotated, false, "two compactions is under a budget of three");
  assert.equal(flagOf(readStubCalls(callsPath)[0].argv, "--resume"), "sess-ok");

  // The option wins over the environment.
  const over = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Keep going.",
    resumeSessionId: "sess-ok",
    maxCompacts: 1,
    sessionProbe: compactionProbe(2),
    runId: `over-${stamp}`,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(over.sessionRotated, true, "maxCompacts on the call outranks the environment");
  assert.equal(readStubCalls(callsPath)[1].argv.includes("--resume"), false);
});

/** A verify script that fails until `out.txt` holds the expected word. */
const writeVerifyScript = (repo: string): void => {
  fs.writeFileSync(
    path.join(repo, "verify.mjs"),
    [
      'import fs from "node:fs";',
      'let got = "";',
      'try { got = fs.readFileSync(new URL("./out.txt", import.meta.url), "utf8").trim(); } catch {}',
      'if (got !== "good") {',
      '  process.stdout.write("out.txt is " + JSON.stringify(got) + ", expected \\"good\\"\\n");',
      "  process.exit(3);",
      "}",
      'process.stdout.write("verification ok\\n");',
    ].join("\n"),
    "utf8",
  );
};

const verifyPayload = (home: string): StubPayload => ({
  first: { file: "out.txt", content: "bad\n" },
  later: { file: "out.txt", content: "good\n" },
  marker: path.join(home, "verify-marker"),
});

test("a failing verify command drives another turn and the run passes once it holds", async (t) => {
  const runId = `verify-${process.pid}-${Date.now().toString(36)}`;
  const { repo, home, callsPath } = await makeDispatchRepo(t, { sessionId: "sess-verify" });
  rearmStub({
    sessionId: "sess-verify",
    writeUsage: { session_id: "sess-verify", model: DEFAULT_MODEL, provider: "opencode-go", failed: false },
    payload: verifyPayload(home),
    argvLog: callsPath,
  });
  process.env.HERMES_HOME = home;
  writeVerifyScript(repo);

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Write out.txt so that the verification passes.",
    verifyCommand: "node verify.mjs",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, true, result.message);
  assert.equal(result.turns, 2, "the failed verification bought exactly one more turn");
  assert.equal(result.verifyExitCode, 0, "the last verification passed");
  assert.equal(result.verification?.command, "node verify.mjs");
  assert.equal(result.verification?.exitCode, 0);
  assert.equal(result.verification?.timedOut, false);
  assert.equal(result.verification?.passed, true);
  assert.equal(result.verification?.turns, 2);
  assert.match(result.verification?.summary ?? "", /verification ok/);
  assert.equal(result.diffStats?.totals.files, result.modifiedFiles.length);
  assert.equal(result.changesKept, true);
  assert.equal(fs.readFileSync(path.join(repo, "out.txt"), "utf8"), "good\n");

  const calls = readStubCalls(callsPath);
  assert.equal(calls.length, 2);
  assert.equal(flagOf(calls[1].argv, "--resume"), "sess-verify", "the retry resumes the same session");
  const retry = calls[1].prompt ?? "";
  assert.equal(retry.startsWith("[VERIFICATION FAILED]"), true, `got:\n${retry.slice(0, 400)}`);
  assert.match(retry, /`node verify\.mjs` exited 3 after turn 1 of 3\./);
  assert.match(retry, /out\.txt is "bad", expected "good"/, "the command's output is the reproduction");
});

test("a verifyCommand that fails to spawn is a failed dispatch, not a pass", async (t) => {
  const runId = `verify-null-${process.pid}-${Date.now().toString(36)}`;
  const { repo, home } = await makeDispatchRepo(t, { sessionId: "sess-verify-null" });
  process.env.HERMES_HOME = home;
  const previousComSpec = process.env.ComSpec;
  if (process.platform === "win32") process.env.ComSpec = path.join(repo, "missing-cmd.exe");
  t.after(() => {
    if (previousComSpec === undefined) delete process.env.ComSpec;
    else process.env.ComSpec = previousComSpec;
  });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Write a file, then the verification fails to spawn.",
    verifyCommand: process.platform === "win32" ? "echo unreachable" : "kill -9 $$",
    maxTurns: 1,
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.verifyExitCode, null);
  assert.equal(result.verifyTimedOut, false);
  assert.equal(result.success, false, "a configured verification that did not exit 0 must fail the dispatch");
  assert.match(result.message, /Verification .* exited unknown after 1 turn\(s\)/);
});

test("a verification that never holds fails the dispatch and leaves the work in place", async (t) => {
  const runId = `verify-stuck-${process.pid}-${Date.now().toString(36)}`;
  const { repo, home } = await makeDispatchRepo(t, { sessionId: "sess-stuck" });
  rearmStub({
    sessionId: "sess-stuck",
    writeUsage: { session_id: "sess-stuck", model: DEFAULT_MODEL, provider: "opencode-go", failed: false },
    // Every turn writes a value the command refuses, so it can never pass.
    payload: { ...verifyPayload(home), later: { file: "out.txt", content: "worse\n" } },
  });
  process.env.HERMES_HOME = home;
  writeVerifyScript(repo);

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Write out.txt so that the verification passes.",
    verifyCommand: "node verify.mjs",
    maxTurns: 2,
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, false, "a command that never passed is not a successful dispatch");
  assert.equal(result.turns, 2, "the turn budget is the ceiling");
  assert.equal(result.verifyExitCode, 3);
  assert.equal(result.verification?.passed, false);
  assert.equal(result.verification?.exitCode, 3);
  assert.equal(result.verification?.turns, 2);
  assert.match(result.message, /Verification `node verify\.mjs` exited 3 after 2 turn\(s\)/);
  // The checkout is the only copy of the work: it stays for the caller to inspect.
  assert.equal(result.changesKept, true);
  assert.equal(fs.readFileSync(path.join(repo, "out.txt"), "utf8"), "worse\n");
});

test("the verify helpers render a delta, a handoff and a retry brief", () => {
  assert.equal(workspaceDeltaPrompt([]), "", "no change, no prompt");
  const delta = workspaceDeltaPrompt(["src/a.ts", "src/b.ts"]);
  assert.equal(delta.startsWith("[WORKSPACE DELTA SINCE LAST TURN]"), true);
  assert.match(delta, /- src\/a\.ts/);
  const capped = workspaceDeltaPrompt(["a", "b", "c"], 2);
  assert.match(capped, /- …and 1 more/, "a capped list says how much it withheld");

  const handoff = priorSessionHandoffPrompt({
    previousSessionId: "sess-old",
    compactionCount: 3,
    summary: "Half the loader is rewritten.",
    modifiedFiles: ["src/a.ts"],
  });
  assert.equal(handoff.startsWith("[PRIOR SESSION HANDOFF]"), true);
  assert.match(handoff, /previous session: sess-old/);
  assert.match(handoff, /compacted 3 time\(s\)/);
  assert.match(handoff, /where it left off: Half the loader is rewritten\./);
  assert.match(handoff, /files already changed in the checkout: src\/a\.ts/);
  const emptyHandoff = priorSessionHandoffPrompt({
    previousSessionId: "s",
    compactionCount: 1,
    summary: null,
    modifiedFiles: [],
  });
  assert.match(emptyHandoff, /no summary of the previous session was written/);
  assert.match(emptyHandoff, /no files have been changed in the checkout yet/);

  const retry = verificationRetryPrompt({
    command: "pnpm test",
    exitCode: 1,
    output: "1 failing\n",
    turn: 2,
    maxTurns: 3,
  });
  assert.equal(retry.startsWith("[VERIFICATION FAILED]"), true);
  assert.match(retry, /`pnpm test` exited 1 after turn 2 of 3\./);
  assert.match(retry, /Output:\n1 failing/);
  assert.match(
    verificationRetryPrompt({ command: "x", exitCode: null, output: "", turn: 1, maxTurns: 3 }),
    /exited unknown/,
    "a timed-out command has no exit status",
  );
});

test("runVerifyCommand reports the exit status and both output streams", async (t) => {
  const { repo } = await makeRepo(t);
  fs.writeFileSync(
    path.join(repo, "probe.mjs"),
    [
      'process.stdout.write("to stdout\\n");',
      'process.stderr.write("to stderr\\n");',
      "process.exit(Number(process.argv[2]));",
    ].join("\n"),
    "utf8",
  );

  const ok = await runVerifyCommand("node probe.mjs 0", repo, process.env);
  assert.equal(ok.code, 0);
  assert.match(ok.output, /to stdout/);

  const bad = await runVerifyCommand("node probe.mjs 7", repo, process.env);
  assert.equal(bad.code, 7, "a non-zero exit is the verdict");
  assert.equal(bad.timedOut, false, "a command that finished was never killed");
  assert.match(bad.output, /to stderr/, "both streams are part of the reproduction");
});


test("dispatchHermesTask quota gate is opt-in and can still be bypassed with ignoreQuotaPace", async (t) => {
  const previousCap = process.env.HERMES_MAX_MONTHLY_PACE_PCT;
  const previousGate = process.env.HERMES_QUOTA_GATE;
  delete process.env.HERMES_MAX_MONTHLY_PACE_PCT;
  delete process.env.HERMES_QUOTA_GATE;
  t.after(() => {
    if (previousCap === undefined) delete process.env.HERMES_MAX_MONTHLY_PACE_PCT;
    else process.env.HERMES_MAX_MONTHLY_PACE_PCT = previousCap;
    if (previousGate === undefined) delete process.env.HERMES_QUOTA_GATE;
    else process.env.HERMES_QUOTA_GATE = previousGate;
  });

  const resetsAt = new Date(Date.now() + 21 * 24 * 60 * 60 * 1000).toISOString();
  const hotProbe = async () => ({
    windows: [{ window: "monthly", usedPercent: 51, resetsAt }],
  });

  const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), "hw-pace-opt-in-"));
  t.after(() => fs.rmSync(notARepo, { recursive: true, force: true }));

  // Default (opt-in off): hot probe does not block dispatch.
  await assert.rejects(
    () =>
      dispatchHermesTask({
        cwd: notARepo,
        prompt: "Refactor foo.",
        quotaProbe: hotProbe,
      }),
    /not (?:inside )?a git repository/i,
  );

  // Explicit opt-in refuses before touching git.
  await assert.rejects(
    () =>
      dispatchHermesTask({
        cwd: notARepo,
        prompt: "Refactor foo.",
        enforceQuotaGate: true,
        quotaProbe: hotProbe,
      }),
    /Refused to dispatch: OpenCode Go monthly pace is 170%.*cap is 110%/,
  );

  // Explicit bypass still wins even when opt-in is enabled.
  await assert.rejects(
    () =>
      dispatchHermesTask({
        cwd: notARepo,
        prompt: "Refactor foo.",
        enforceQuotaGate: true,
        ignoreQuotaPace: true,
        quotaProbe: hotProbe,
      }),
    /not (?:inside )?a git repository/i,
  );
});

test("dispatchHermesTask rejects malformed allowedPaths globs before touching git or Hermes", async (t) => {
  const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), "hw-bad-glob-"));
  t.after(() => fs.rmSync(notARepo, { recursive: true, force: true }));

  await assert.rejects(
    () =>
      dispatchHermesTask({
        cwd: notARepo,
        prompt: "Edit src.",
        allowedPaths: ["src/[z-a].ts"],
      }),
    /Refused to dispatch: invalid allowedPaths pattern\(s\): src\/\[z-a\]\.ts/,
  );
});

test("passing options.model on a resumed session or whitespace model on a fresh session does not false-flag fallback", async (t) => {
  const stamp = `${process.pid}-${Date.now().toString(36)}`;
  const conversationId = `conv-model-resume-${stamp}`;
  const run1 = `mres1-${stamp}`;
  const run2 = `mres2-${stamp}`;
  const run3 = `mws-${stamp}`;
  const { repo, home, callsPath } = await makeDispatchRepo(t, { sessionId: "sess-mres" });
  rearmStub(turnStub("sess-mres", home, callsPath));
  process.env.HERMES_HOME = home;
  t.after(async () => {
    await clearConversationSession(conversationId, repo);
    await clearRunState(run1);
    await clearRunState(run2);
    await clearRunState(run3);
  });

  const first = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Create turn-1.ts.",
    conversationId,
    runId: run1,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(first.success, true, first.message);

  // Resuming with a different options.model must not falsely trigger fallback (resume ignores --model).
  const second = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Create turn-2.ts.",
    conversationId,
    model: "some-other-model",
    runId: run2,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(second.success, true, second.message);
  assert.equal(second.modelFallback, false);
  assert.deepEqual(second.modifiedFiles, ["turn-2.ts"]);

  // Whitespace-only model on a fresh session trims to DEFAULT_MODEL without false fallback.
  const fresh = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Fresh run with whitespace model.",
    model: "   ",
    runId: run3,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(fresh.success, true, fresh.message);
  assert.equal(fresh.modelFallback, false);
});

test("multi-turn verifyCommand accumulates toolEvents, tokens, durationMs and costUsd across turns", async (t) => {
  const stamp = `${process.pid}-${Date.now().toString(36)}`;
  const runId = `accum-${stamp}`;
  const { repo, home, callsPath } = await makeDispatchRepo(t, { sessionId: "sess-accum" });
  rearmStub({
    sessionId: "sess-accum",
    emitToolCalls: true,
    writeUsage: {
      session_id: "sess-accum",
      model: DEFAULT_MODEL,
      provider: "opencode-go",
      input_tokens: 100,
      output_tokens: 20,
      total_tokens: 120,
      estimated_cost_usd: 0.001,
      failed: false,
    },
    payload: verifyPayload(home),
    argvLog: callsPath,
  });
  process.env.HERMES_HOME = home;
  writeVerifyScript(repo);
  t.after(() => clearRunState(runId));

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Write out.txt so that the verification passes.",
    verifyCommand: "node verify.mjs",
    maxTurns: 3,
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, true, result.message);
  assert.equal(result.turns, 2);
  assert.equal(result.toolEvents.length, 2, "toolEvents from both turns are preserved");
  assert.equal((result.tokens as Record<string, number> | null)?.total, 240, "tokens sum across both turns");
  assert.equal(result.costUsd, 0.002, "costUsd sums across both turns");
});
