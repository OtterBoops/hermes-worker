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

test("a dispatch edits the checkout itself and reports its tree boundary", async (t) => {
  const runId = `checkout-${process.pid}-${Date.now().toString(36)}`;
  const { repo, callsPath } = await makeDispatchRepo(t);
  t.after(() => clearRunState(runId));
  const baselineExpected = await captureWorkingTreeSnapshot(repo);
  const head = await headSha(repo);

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, true, result.message);
  assert.equal(result.runHandle, `agy-${runId}`);
  assert.equal(result.repoRoot, path.resolve(repo), "the answer names the checkout");
  assert.equal(result.sessionName.startsWith("[AGY] "), true);
  // The run's work is in the checkout: there is nothing to apply and no branch to keep.
  assert.equal(
    fs.readFileSync(path.join(repo, "auto-applied.ts"), "utf8"),
    "export const autoApplied = true;\n",
  );
  assert.equal(fs.existsSync(path.join(repo, ".worktrees")), false, "no worktree is created any more");
  assert.equal(await branchExists(repo, `hermes/agy-${runId}`), false, "no branch is created any more");
  assert.equal(await headSha(repo), head, "a dispatch never commits");

  // The review boundary is a pair of trees, and the baseline is the checkout as it was.
  assert.equal(result.baselineTreeSha, baselineExpected.treeSha);
  assert.equal(result.baselineTreeSha, await headTreeSha(repo), "a clean checkout baselines at HEAD's tree");
  assert.ok(result.afterTreeSha && result.afterTreeSha !== result.baselineTreeSha);
  assert.deepEqual(result.modifiedFiles, ["auto-applied.ts"]);
  assert.equal(result.changesKept, true);
  assert.match(result.diff, /^diff --git a\/auto-applied\.ts b\/auto-applied\.ts$/m);
  assert.equal(result.diffTruncated, false);
  assert.equal(result.turns, 1);
  assert.equal(result.verifyExitCode, null, "no verify command, no exit status");
  assert.equal(result.sessionRotated, false);
  assert.equal(result.cancelled, false);
  assert.equal(result.modelFallback, false);
  assert.match(result.message, /1 file\(s\) changed/);
  assert.match(result.message, /action=discard/);

  // The argv the stub saw is the create-mode form, placed in the checkout it was handed.
  const call = readStubCalls(callsPath)[0];
  assert.equal(call.argv[call.argv.indexOf("--in") + 1], result.repoRoot);
  assert.equal(call.argv.includes("--create-if-missing"), true);
  assert.equal(call.argv.includes("--resume"), false, "the first turn creates the session");
});

test("the caller's own uncommitted work is not attributed to the run", async (t) => {
  const runId = `dirty-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t);
  t.after(() => clearRunState(runId));
  fs.writeFileSync(path.join(repo, "README.md"), "# fixture\n\nlocal note\n", "utf8");
  fs.writeFileSync(path.join(repo, "caller.ts"), "export const caller = 1;\n", "utf8");

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, true, result.message);
  // The baseline already carries the caller's work, so only the run's own file is in the diff.
  assert.notEqual(result.baselineTreeSha, await headTreeSha(repo), "the dirty checkout moved the baseline");
  assert.deepEqual(result.modifiedFiles, ["auto-applied.ts"]);
  assert.equal(
    fs.readFileSync(path.join(repo, "README.md"), "utf8"),
    "# fixture\n\nlocal note\n",
    "the caller's edit is not the run's to revert or report",
  );
  assert.equal(fs.existsSync(path.join(repo, "caller.ts")), true);
});

test("includeDiff false withholds the diff body but keeps the file list", async (t) => {
  const runId = `nodiff-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t);

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    includeDiff: false,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, true, result.message);
  assert.equal(result.diff, "");
  assert.equal(result.diffTruncated, false);
  assert.equal(result.diffOmitted, true);
  assert.deepEqual(result.modifiedFiles, ["auto-applied.ts"], "the file list survives the omission");
  assert.equal(result.changesKept, true, "asking for no diff must not roll anything back");
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), true);

  // A returned diff is not an omitted one.
  const withDiff = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Touch the same file again.",
    runId: `withdiff-${runId}`,
    includeDiff: true,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(withDiff.diffOmitted, undefined);
});

test("a dispatch that changes nothing reports the checkout untouched", async (t) => {
  const runId = `nochange-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, { writeAutoApplied: false });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Look around but do not write anything.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, true, result.message);
  assert.deepEqual(result.modifiedFiles, []);
  assert.equal(result.changesKept, false);
  assert.equal(result.afterTreeSha, result.baselineTreeSha, "no change is the same tree twice");
  assert.equal(result.diff, "");
  assert.match(result.message, /No files were modified/);
});

test("an absent ledger and an unknown session is a failed, unverified dispatch", async (t) => {
  const runId = `unverified-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, { usage: null });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  // Nothing on disk names a model, so success would claim the pinned one answered.
  assert.equal(result.success, false);
  assert.equal(result.model, null);
  assert.equal(result.provider, null);
  assert.equal(result.modelFallback, false, "no fallback is reported because none can be proven");
  assert.match(result.message, /Dispatch unverified/);
  assert.match(result.warning ?? "", /Could not verify which model answered/);
});

test("the returned tool events name calls only, never a result payload", async (t) => {
  const runId = `tool-events-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, { emitToolCalls: true });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, true, result.message);
  const uses = result.toolEvents.filter((event) => event.type === "tool_use");
  assert.equal(uses.length, 1, "the read call is still counted");
  assert.equal(uses[0].name, "read_file");
  // The payload is the run log's job: copying it back bills the caller for text nothing reads.
  assert.equal(
    result.toolEvents.some((event) => event.type === "tool_result"),
    false,
    "no result payload may ride along in the dispatch answer",
  );
  assert.equal(JSON.stringify(result.toolEvents).includes("xxxxxxxxxx"), false);
});

test("the fast-wait default keeps a dispatch call short", () => {
  assert.equal(DEFAULT_FAST_WAIT_SECONDS, 1);
  assert.equal(DEFAULT_MAX_COMPACTS, 2, "a session may compact twice before the dispatch rotates");
});

test("a dispatch carrying a credential is refused before any work happens", async (t) => {
  const { repo } = await makeRepo(t);
  const statusBefore = await git(repo, ["status", "--porcelain"]);
  const headBefore = await headSha(repo);
  const runId = `refused-${process.pid}-${Date.now().toString(36)}`;
  t.after(() => clearRunState(runId));

  await assert.rejects(
    dispatchHermesTask({
      cwd: repo,
      runId,
      prompt: `use ghp_${"c".repeat(36)} to push`,
      fastWaitSeconds: 120,
    }),
    /Refused to dispatch: prompt contains what looks like a GitHub personal access token/,
  );

  // No trace, no snapshot and no run state: the refusal happens before the checkout is touched.
  assert.equal(await git(repo, ["status", "--porcelain"]), statusBefore, "the checkout is untouched");
  assert.equal(await headSha(repo), headBefore, "no commit and no tree object was made");
  assert.equal(fs.existsSync(path.join(repo, ".worktrees")), false);
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), false);
  assert.equal(readRunState(runId), null, "a refused dispatch publishes no run state");
});

test("a dispatch attributes the run from the native ledger", async (t) => {
  const runId = `ledger-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, {
    usage: {
      model: DEFAULT_MODEL,
      provider: "opencode-go",
      session_id: "sess-auto-apply",
      input_tokens: 210,
      output_tokens: 40,
      cache_read_tokens: 10,
      total_tokens: 260,
      completed: true,
      failed: false,
    },
  });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, true, result.message);
  assert.equal(result.model, DEFAULT_MODEL);
  assert.equal(result.provider, "opencode-go");
  assert.equal(result.modelFallback, false);
  // The stderr session line names the run before the stream does.
  assert.equal(result.sessionId, "sess-auto-apply");
  // The ledger's token counts win over a stream payload that reports none.
  assert.equal(result.tokens?.input, 210);
  assert.equal(result.tokens?.total, 260);
  // Cache tokens have to survive the merge: an unreconciled key silently drops out of every total.
  assert.equal(result.tokens?.cache_read, 10);
  assert.equal(runMetadata(result).brackets.includes("[tokens: 260]"), true);
});

test("a ledger's reasoning and cost survive without inflating the reported total", async (t) => {
  const runId = `ledger-cost-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, {
    usage: {
      model: DEFAULT_MODEL,
      provider: "opencode-go",
      session_id: "sess-auto-apply",
      input_tokens: 111,
      output_tokens: 22,
      cache_read_tokens: 7,
      reasoning_tokens: 11,
      estimated_cost_usd: 0.000312,
      cost_source: "estimated",
      total_tokens: 140,
      completed: true,
      failed: false,
    },
  });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, true, result.message);
  assert.equal(result.tokens?.reasoning, 11);
  assert.equal(result.costUsd, 0.000312, "the ledger's billed cost reaches the result");
  // Reasoning is already inside output: counting it again would report 151 tokens for a 140 run.
  assert.equal(runMetadata(result).brackets.includes("[tokens: 140]"), true);
});

test("a ledger reporting only cache_creation_input_tokens still carries the cache write", async (t) => {
  const runId = `ledger-cachewrite-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, {
    usage: {
      model: DEFAULT_MODEL,
      provider: "opencode-go",
      session_id: "sess-auto-apply",
      cache_creation_input_tokens: 30,
      completed: true,
      failed: false,
    },
  });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, true, result.message);
  assert.equal(result.tokens?.cache_write, 30, "the Anthropic spelling maps into cache_write");
  assert.notEqual(result.tokens, null, "a cache-write-only ledger is not an all-zero one");
});

test("an unknown cost stays null rather than reading as a free run", async (t) => {
  const runId = `ledger-nocost-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, {
    usage: {
      model: DEFAULT_MODEL,
      provider: "opencode-go",
      session_id: "sess-auto-apply",
      total_tokens: 50,
      estimated_cost_usd: null,
      completed: true,
      failed: false,
    },
  });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, true, result.message);
  assert.equal(result.costUsd, null, "0 would claim the run was free");
});

test("a ledger that spells the requested model without its provider prefix is not a fallback", async (t) => {
  const runId = `ledger-bare-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, {
    usage: {
      // The provider echoed only the model id: a string comparison against the configured
      // "provider/model" would read this as a fallback and hard-fail an otherwise clean run.
      model: DEFAULT_MODEL.split("/").pop() as string,
      provider: "opencode-go",
      session_id: "sess-auto-apply",
      total_tokens: 12,
      completed: true,
      failed: false,
    },
  });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, true, result.message);
  assert.equal(result.modelFallback, false, "the same model under a different spelling is not a fallback");
});

test("a ledger naming a different provider with the same final segment is a fallback", async (t) => {
  const runId = `ledger-fallback-ns-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, {
    usage: {
      model: "other-vendor/free",
      provider: "other-vendor",
      session_id: "sess-auto-apply",
      total_tokens: 10,
      completed: true,
      failed: false,
    },
  });

  const result = (await dispatchHermesTask({
    cwd: repo,
    model: "openrouter/free",
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, false, "a fallback to another provider's model must fail");
  assert.equal(result.modelFallback, true);
  assert.equal(result.model, "other-vendor/free");
  assert.match(result.message, /Dispatch refused: Go allowance exhausted/);
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), false, "the fallback's work is reverted");
});

test("a ledger naming a model nobody asked for is a fallback, and reverts the checkout", async (t) => {
  const runId = `ledger-fallback-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, {
    usage: {
      model: "openrouter/other",
      provider: "openrouter",
      session_id: "sess-auto-apply",
      total_tokens: 10,
      completed: true,
      failed: false,
    },
  });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, false, "a fallback model may never report success");
  assert.equal(result.modelFallback, true);
  assert.equal(result.model, "openrouter/other");
  assert.match(result.message, /Dispatch refused: Go allowance exhausted/);
  assert.deepEqual(result.modifiedFiles, [], "a fallback diff is not reviewable");
  assert.equal(result.changesKept, false);
  assert.equal(result.diff, "");
  assert.equal(result.afterTreeSha, result.baselineTreeSha, "the revert puts the after-tree back on the baseline");
  // The checkout is reverted rather than left for review: output nobody can review must not land.
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), false, "the fallback's work is reverted");
  assert.match(result.message, /checkout was reverted/);
});

test("a failed turn reports the ledger's failure and keeps its work for inspection", async (t) => {
  const runId = `ledger-failed-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, {
    exitCode: 1,
    usage: {
      model: DEFAULT_MODEL,
      provider: "opencode-go",
      session_id: "sess-auto-apply",
      failed: true,
      failure: "provider 429 after 3 retries",
    },
  });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, false, "a non-zero turn is not a success");
  assert.equal(result.error, "provider 429 after 3 retries", "the ledger's failure is the reason reported");
  assert.equal(result.exitCode, 1);
  assert.equal(result.modelFallback, false, "a failed turn is not a silent downgrade");
  // The work stays in the checkout: a failure the caller can inspect is worth more than a revert.
  assert.equal(result.changesKept, true);
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), true);
});

test("a ledger spelling cache reads the provider way still counts them", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-usage-cache-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  for (const key of ["cache_read_input_tokens", "cached_tokens", "prompt_cache_hit_tokens"]) {
    const file = path.join(dir, `${key}.json`);
    fs.writeFileSync(
      file,
      JSON.stringify({ input_tokens: 100, output_tokens: 20, [key]: 7 }),
      "utf8",
    );
    const report = readUsageReport(file);
    assert.equal(report?.tokens?.cache_read, 7, `${key} must land in the cache_read bucket`);
    const metadata = runMetadata({ durationMs: 1000, sessionId: null, tokens: report?.tokens ?? null });
    assert.match(metadata.brackets, /\[tokens: 127\]/, `${key} must count toward the reported total`);
  }
});

test("readUsageReport reads the native ledger and tolerates a partial one", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-usage-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const full = path.join(dir, "full.json");
  fs.writeFileSync(
    full,
    JSON.stringify({
      model: "deepseek-v4.1-flash",
      provider: "opencode-go",
      session_id: "sess-9",
      input_tokens: 100,
      output_tokens: 20,
      cache_read_tokens: 5,
      total_tokens: 125,
      estimated_cost_usd: 0.5,
      cost_source: "reported",
      failed: false,
    }),
    "utf8",
  );
  const report = readUsageReport(full);
  assert.equal(report?.model, "deepseek-v4.1-flash");
  assert.equal(report?.provider, "opencode-go");
  assert.equal(report?.sessionId, "sess-9");
  assert.deepEqual(report?.tokens, {
    input: 100,
    output: 20,
    cache_read: 5,
    reasoning: 0,
    cache_write: 0,
    total: 125,
  });
  assert.equal(report?.costUsd, 0.5);
  assert.equal(report?.costSource, "reported");
  assert.equal(report?.failed, false);

  // A failed run writes nulls rather than no file: it must still name its failure.
  const failed = path.join(dir, "failed.json");
  fs.writeFileSync(failed, JSON.stringify({ model: null, failed: true, failure: "boom" }), "utf8");
  const failedReport = readUsageReport(failed);
  assert.equal(failedReport?.model, null);
  assert.equal(failedReport?.tokens, null, "an all-zero ledger is no count at all");
  assert.equal(failedReport?.failed, true);
  assert.equal(failedReport?.failure, "boom");
  assert.equal(failedReport?.costUsd, null, "an absent cost is null, never 0");

  // Zero is a real number: a free run reports 0, and a missing one reports null.
  const free = path.join(dir, "free.json");
  fs.writeFileSync(free, JSON.stringify({ model: "m", estimated_cost_usd: 0 }), "utf8");
  assert.equal(readUsageReport(free)?.costUsd, 0);

  assert.equal(readUsageReport(null), null);
  assert.equal(readUsageReport(path.join(dir, "missing.json")), null);
  const corrupt = path.join(dir, "corrupt.json");
  fs.writeFileSync(corrupt, "{not json", "utf8");
  assert.equal(readUsageReport(corrupt), null);
  const array = path.join(dir, "array.json");
  fs.writeFileSync(array, "[]", "utf8");
  assert.equal(readUsageReport(array), null, "a JSON array is not a report");
});

test("a create-mode dispatch pins the model, the reasoning effort and a supported source", () => {
  const args = buildChatArgs({
    promptFile: "C:\\Temp\\prompt.txt",
    repoRoot: "C:\\repo",
    sessionName: "[AGY] test",
    model: "openrouter/free",
    reasoning: "low",
    skills: ["github", "docx"],
    usageFile: "C:\\Temp\\usage.json",
  });

  assert.deepEqual(
    args,
    [
      "--usage-file",
      "C:\\Temp\\usage.json",
      "chat",
      "--query-file",
      "C:\\Temp\\prompt.txt",
      "--format",
      "stream-json",
      "--in",
      "C:\\repo",
      "-c",
      "[AGY] test",
      "--create-if-missing",
      "--yolo",
      "--source",
      "gui",
      "--provider",
      "opencode-go",
      "--model",
      "openrouter/free",
      "--reasoning",
      "low",
      "--skills",
      "github,docx",
    ],
    "the create argv is a contract: --in places the session in the checkout",
  );
  // The gateway refuses any source outside its SURFACES list, and a worktree flag would re-anchor cwd.
  assert.equal(args.includes("--worktree"), false);
  assert.equal(args.includes("--run-budget"), false);
});

test("a create-mode dispatch defaults the model and reasoning", () => {
  const args = buildChatArgs({ promptFile: "p.txt", repoRoot: "w", sessionName: "s" });
  assert.equal(flagOf(args, "--model"), DEFAULT_MODEL);
  assert.equal(flagOf(args, "--reasoning"), DEFAULT_REASONING);
  assert.equal(args.includes("--skills"), false, "no skills given, no skills flag");
  assert.equal(args.includes("--usage-file"), false, "no ledger given, no ledger flag");
  assert.equal(args[0], "chat", "with no ledger flag the subcommand leads");
});

test("a create-mode dispatch trims model and reasoning and falls back on whitespace-only values", () => {
  const blank = buildChatArgs({
    promptFile: "p.txt",
    repoRoot: "w",
    sessionName: "s",
    model: "   ",
    reasoning: " \t ",
  });
  assert.equal(flagOf(blank, "--model"), DEFAULT_MODEL);
  assert.equal(flagOf(blank, "--reasoning"), DEFAULT_REASONING);

  const padded = buildChatArgs({
    promptFile: "p.txt",
    repoRoot: "w",
    sessionName: "s",
    model: "  openrouter/free  ",
    reasoning: "  high  ",
  });
  assert.equal(flagOf(padded, "--model"), "openrouter/free");
  assert.equal(flagOf(padded, "--reasoning"), "high");
});

test("uniqueSessionTitle makes a create-mode title unique and stays inside the gateway limit", () => {
  const title = uniqueSessionTitle("[AGY] test", "20261220000824-sw0a");
  assert.equal(title, "[AGY] test #20261220000824-sw0a");
  assert.notEqual(uniqueSessionTitle("[AGY] test", "run-a"), uniqueSessionTitle("[AGY] test", "run-b"));
  const long = uniqueSessionTitle("x".repeat(200), "run-a");
  assert.ok(long.length <= 100, `title was ${long.length} chars`);
  assert.ok(long.endsWith(" #run-a"));
  assert.equal(uniqueSessionTitle("", "run-a"), "#run-a", "a blank base must not leave a leading space");
  assert.equal(uniqueSessionTitle("   ", "run-a"), "#run-a");
  const longRun = uniqueSessionTitle("base", "r".repeat(200));
  assert.ok(longRun.length <= 100, `title was ${longRun.length} chars`);
  assert.equal(longRun.startsWith(" "), false, "no leading space even when the suffix fills the budget");
  const longEmpty = uniqueSessionTitle("", "r".repeat(200));
  assert.ok(longEmpty.length <= 100, `title was ${longEmpty.length} chars`);
});

test("a resume-mode dispatch carries only what a resumed session can still accept", () => {
  const args = buildChatArgs({
    promptFile: "p.txt",
    repoRoot: "C:\\repo",
    sessionName: "[AGY] test",
    model: "openrouter/free",
    reasoning: "low",
    skills: ["github"],
    usageFile: "C:\\Temp\\usage.json",
    resumeSessionId: "sess-1",
  });

  assert.deepEqual(
    args,
    [
      "--usage-file",
      "C:\\Temp\\usage.json",
      "chat",
      "--query-file",
      "p.txt",
      "--format",
      "stream-json",
      "--resume",
      "sess-1",
      "--yolo",
      "--source",
      "gui",
    ],
    "a resumed session owns its model, provider, skills and cwd",
  );
  for (const forbidden of ["--model", "--provider", "--skills", "--in", "-c", "--create-if-missing"]) {
    assert.equal(args.includes(forbidden), false, `${forbidden} would re-pin a resumed session`);
  }
});

test("the usage-file flag is top-level and no gateway-rejected flag is emitted", () => {
  const args = buildChatArgs({
    promptFile: "p.txt",
    repoRoot: "w",
    sessionName: "s",
    usageFile: "C:\\Temp\\usage.json",
  });

  // argparse refuses --usage-file after the subcommand, so a later edit that appends it to the
  // chat argument list breaks every dispatch instead of failing one option.
  assert.ok(args.indexOf("--usage-file") < args.indexOf("chat"), "the ledger flag must precede chat");
  assert.equal(flagOf(args, "--usage-file"), "C:\\Temp\\usage.json");
  // The gateway CLI refuses --run-budget with exit 2 and no session, so emitting it makes every
  // dispatch fail before the provider is reached. The process timeout is the only real budget.
  assert.equal(args.includes("--run-budget"), false);
});
