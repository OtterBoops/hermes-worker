import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  CONVERSATION_LOCK_FILE,
  CONVERSATION_SESSIONS_FILE,
  HERMES_DISPATCH_FAILED_PREFIX,
  HERMES_DISPATCH_SENTINEL_PREFIX,
  RUN_STATE_DIR,
  acquireRepoReservation,
  classifyRunState,
  clearConversationSession,
  clearRunState,
  formatDispatchSentinel,
  formatFailedSentinel,
  isPidAlive,
  isRunAbandoned,
  listActiveRuns,
  listRunStates,
  pruneStaleRuns,
  readConversationSession,
  readRunState,
  releaseConversationLock,
  repoReservationPath,
  runLogPath,
  runStatePath,
  updateRunState,
  writeConversationSession,
  writeRunState,
  type ConversationSessionRecord,
  type RunState,
} from "../src/run-registry.js";

/** Every id this suite creates is unique to the process and to the run, so no cleanup can cross runs. */
const uniqueId = (tag: string): string =>
  `${tag}-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

const DEAD_PID = 2_147_483_647;

const backdate = (file: string, hours: number): void => {
  const stamp = new Date(Date.now() - hours * 60 * 60 * 1000);
  fs.utimesSync(file, stamp, stamp);
};

const tempFilesFor = (runId: string): string[] => {
  const prefix = `${runId}.json.`;
  return fs.readdirSync(RUN_STATE_DIR).filter((entry) => entry.startsWith(prefix) && entry.endsWith(".tmp"));
};

const runningState = (runId: string, overrides: Partial<RunState> = {}): RunState => ({
  status: "running",
  runId,
  sessionName: "s",
  startedAt: 1_000,
  ...overrides,
});

test("pruneStaleRuns never removes a record whose worker pid still answers", async (t) => {
  const liveId = uniqueId("prune-live");
  const deadId = uniqueId("prune-dead");
  const doneId = uniqueId("prune-done");
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(async () => {
    for (const runId of [liveId, deadId, doneId]) await clearRunState(runId);
  });

  await writeRunState(runningState(liveId, { workerPid: process.pid }));
  await writeRunState(runningState(deadId, { workerPid: DEAD_PID }));
  await writeRunState({ ...runningState(doneId), status: "completed", result: { success: true } });
  for (const runId of [liveId, deadId, doneId]) backdate(runStatePath(runId), 48);

  // The count is global to a directory every test process prunes, so only the outcomes are this
  // test's to assert.
  await pruneStaleRuns(60 * 60 * 1000);

  assert.equal(fs.existsSync(runStatePath(liveId)), true, "a live worker's record is the only evidence its run exists");
  assert.equal(readRunState(liveId)?.workerPid, process.pid, "the surviving record is still readable");
  assert.equal(fs.existsSync(runStatePath(deadId)), false, "an abandoned record must still be reaped");
  assert.equal(fs.existsSync(runStatePath(doneId)), false, "a finished record must still be reaped");
});

test("pruneStaleRuns keeps the log of a live worker alongside its record", async (t) => {
  const runId = uniqueId("prune-live-log");
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(async () => clearRunState(runId));

  await writeRunState(runningState(runId, { workerPid: process.pid }));
  fs.writeFileSync(runLogPath(runId), "line one\nline two\n", "utf8");
  backdate(runStatePath(runId), 48);
  backdate(runLogPath(runId), 48);

  await pruneStaleRuns(60 * 60 * 1000);

  assert.equal(fs.existsSync(runStatePath(runId)), true, "a live worker's record survives");
  assert.equal(fs.existsSync(runLogPath(runId)), true, "the log of a live worker is still its live tail");
  assert.equal(readRunState(runId)?.workerPid, process.pid, "the surviving record is still readable");
});

test("readRunState rejects a record that does not name its own run and status", (t) => {
  const noId = uniqueId("bad-noid");
  const wrongId = uniqueId("bad-wrongid");
  const badStatus = uniqueId("bad-status");
  const badPath = uniqueId("bad-path");
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(() => {
    for (const runId of [noId, wrongId, badStatus, badPath]) fs.rmSync(runStatePath(runId), { force: true });
  });

  fs.writeFileSync(runStatePath(noId), JSON.stringify({ status: "running" }), "utf8");
  fs.writeFileSync(runStatePath(wrongId), JSON.stringify(runningState("someone-else")), "utf8");
  fs.writeFileSync(runStatePath(badStatus), JSON.stringify({ ...runningState(badStatus), status: "halfway" }), "utf8");
  fs.writeFileSync(runStatePath(badPath), JSON.stringify({ ...runningState(badPath), repoRoot: 42 }), "utf8");

  for (const runId of [noId, wrongId, badStatus, badPath]) {
    assert.equal(readRunState(runId), null, `${runId} must not be read as a record`);
    assert.equal(listActiveRuns().some((state) => state.runId === runId), false, `${runId} must not be listed`);
  }
  assert.equal(
    listActiveRuns().some((state) => typeof state.runId !== "string"),
    false,
    "a listed record always names itself",
  );
  // Two unreadable records sharing a missing startedAt used to reach the sort comparator and throw.
  assert.doesNotThrow(() => listActiveRuns());
});

test("concurrent writes to one run never leave a partial record", async (t) => {
  const runId = uniqueId("race");
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(() => clearRunState(runId));

  for (let attempt = 0; attempt < 40; attempt += 1) {
    const big = {
      ...runningState(runId),
      status: "completed" as const,
      result: { payload: "x".repeat(20_000) },
    };
    const small = runningState(runId);
    await assert.doesNotReject(
      () => Promise.all([writeRunState(big), writeRunState(small)]),
      `concurrent writes must not fail on attempt ${attempt}`,
    );
    const raw = fs.readFileSync(runStatePath(runId), "utf8");
    const parsed = JSON.parse(raw) as RunState;
    assert.equal(parsed.runId, runId);
    assert.ok(parsed.status === "completed" || parsed.status === "running");
  }
  assert.deepEqual(tempFilesFor(runId), [], "no write may leave its temp behind");
});

test("clearRunState removes every artifact the run owns and nothing else", async (t) => {
  const runId = uniqueId("clear");
  const keeper = uniqueId("clear-keeper");
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(async () => {
    await clearRunState(runId);
    await clearRunState(keeper);
  });

  await writeRunState(runningState(runId, { workerPid: process.pid }));
  await writeRunState({ ...runningState(keeper), status: "completed", result: { success: true } });
  fs.writeFileSync(`${runStatePath(runId)}.tmp`, "legacy temp", "utf8");
  fs.writeFileSync(path.join(RUN_STATE_DIR, `${runId}.json.${process.pid}.abc123.tmp`), "stray", "utf8");
  fs.writeFileSync(runLogPath(runId), "log\n", "utf8");

  await clearRunState(runId);
  await clearRunState(runId);

  assert.equal(fs.existsSync(runStatePath(runId)), false, "the record is gone");
  assert.equal(fs.existsSync(runLogPath(runId)), false, "the log is gone");
  assert.equal(fs.existsSync(`${runStatePath(runId)}.tmp`), false, "a legacy temp is gone");
  assert.deepEqual(tempFilesFor(runId), [], "no per-write temp survives");
  assert.equal(readRunState(keeper)?.status, "completed", "another run's record is untouched");
});

test("clearRunState refuses an id that resolves outside the state directory", async (t) => {
  const name = uniqueId("victim");
  const victim = path.join(os.tmpdir(), `${name}.json`);
  fs.writeFileSync(victim, "not a run record", "utf8");
  t.after(() => fs.rmSync(victim, { force: true }));

  await clearRunState(`../${name}`);

  assert.equal(fs.existsSync(victim), true, "an id with a separator must never become a path to delete");
});

test("writeRunState refuses an id that does not match RUN_ID_PATTERN", async (t) => {
  const name = uniqueId("escape");
  const escaped = path.join(os.tmpdir(), `${name}.json`);
  t.after(() => fs.rmSync(escaped, { force: true }));

  await assert.rejects(
    () => writeRunState(runningState(`../${name}`)),
    /Invalid runId/,
    "an id with a separator must be rejected before touching disk",
  );
  await assert.rejects(() => writeRunState(runningState("")), /Invalid runId/);
  await assert.rejects(() => writeRunState(runningState("bad id")), /Invalid runId/);

  assert.equal(fs.existsSync(escaped), false, "no file may be written outside the state directory");
});

test("listActiveRuns sorts a malformed startedAt instead of returning arbitrary order", async (t) => {
  const noStamp = uniqueId("sort-none");
  const stamped = uniqueId("sort-stamp");
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(async () => {
    await clearRunState(noStamp);
    await clearRunState(stamped);
  });

  await fsp.mkdir(RUN_STATE_DIR, { recursive: true });
  const { status, runId, sessionName } = runningState(noStamp);
  await fsp.writeFile(
    runStatePath(noStamp),
    JSON.stringify({ status, runId, sessionName, workerPid: process.pid }),
    "utf8",
  );
  await writeRunState(runningState(stamped, { startedAt: Date.now(), workerPid: process.pid }));

  const listed = listActiveRuns().map((state) => state.runId);
  assert.ok(listed.indexOf(stamped) < listed.indexOf(noStamp), "a record without a start time sorts last");
});

const conversationsPath = (): string => path.join(RUN_STATE_DIR, CONVERSATION_SESSIONS_FILE);

const conversationRecord = (
  conversationId: string,
  repoRoot: string,
  overrides: Partial<ConversationSessionRecord> = {},
): ConversationSessionRecord => ({
  conversationId,
  repoRoot,
  sessionId: `sess-${conversationId}`,
  initialTreeSha: "a".repeat(40),
  lastAfterTreeSha: "b".repeat(40),
  updatedAt: Date.now(),
  ...overrides,
});

/** Reads the map the way the module writes it, so a test can assert on its on-disk shape. */
const readMap = (): { version: number; records: ConversationSessionRecord[] } =>
  JSON.parse(fs.readFileSync(conversationsPath(), "utf8")) as {
    version: number;
    records: ConversationSessionRecord[];
  };

test("a conversation session round-trips, and a rewrite replaces the same conversation and repo", async (t) => {
  const conversationId = uniqueId("conv-roundtrip");
  const repoRoot = path.join(os.tmpdir(), `hermes-conv-repo-${process.pid}`);
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(async () => clearConversationSession(conversationId));

  const first = conversationRecord(conversationId, repoRoot, { sessionId: "sess-first" });
  await writeConversationSession(first);
  assert.deepEqual(await readConversationSession(conversationId, repoRoot), first);

  const second = conversationRecord(conversationId, repoRoot, {
    sessionId: "sess-second",
    lastAfterTreeSha: "c".repeat(40),
    updatedAt: first.updatedAt + 1_000,
  });
  await writeConversationSession(second);
  assert.deepEqual(
    await readConversationSession(conversationId, repoRoot),
    second,
    "the newest turn's binding is the one a resumed dispatch resumes from",
  );

  const map = readMap();
  assert.equal(map.version, 1, "the map carries an explicit version");
  const mine = map.records.filter((record) => record.conversationId === conversationId);
  assert.equal(mine.length, 1, "a second write for the same pair replaces instead of appending");
  assert.equal(mine[0]?.sessionId, "sess-second");
});

test("two conversations across two repositories keep four independent records", async (t) => {
  const firstConversation = uniqueId("conv-multi-a");
  const secondConversation = uniqueId("conv-multi-b");
  const repoOne = path.join(os.tmpdir(), "hermes-conv-one");
  const repoTwo = path.join(os.tmpdir(), "hermes-conv-two");
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(async () => {
    await clearConversationSession(firstConversation);
    await clearConversationSession(secondConversation);
  });

  const records = [
    conversationRecord(firstConversation, repoOne, { sessionId: "a-one" }),
    conversationRecord(firstConversation, repoTwo, { sessionId: "a-two" }),
    conversationRecord(secondConversation, repoOne, { sessionId: "b-one" }),
    conversationRecord(secondConversation, repoTwo, { sessionId: "b-two" }),
  ];
  for (const record of records) await writeConversationSession(record);

  for (const record of records) {
    const found = await readConversationSession(record.conversationId, record.repoRoot);
    assert.equal(
      found?.sessionId,
      record.sessionId,
      `${record.conversationId} on ${record.repoRoot} must keep its own session`,
    );
  }

  // Without a repoRoot the lookup is conversation-wide: it answers for the thread, not the checkout.
  const wide = await readConversationSession(firstConversation);
  assert.equal(wide?.conversationId, firstConversation);
  assert.ok(
    wide?.sessionId === "a-one" || wide?.sessionId === "a-two",
    "a conversation-wide read returns one of that conversation's records",
  );
});

/**
 * Every mutation is a read-modify-write of one shared file, so two writers that read the same base
 * each land a map without the other's record: the loser's conversation silently starts over.
 */
test("concurrent conversation writes never lose a record", async (t) => {
  const conversations = Array.from({ length: 6 }, (_, index) => uniqueId(`conv-race-${index}`));
  const lockPath = path.join(RUN_STATE_DIR, CONVERSATION_LOCK_FILE);
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(async () => {
    for (const conversationId of conversations) await clearConversationSession(conversationId);
  });

  // The rename is the last step of a write, so holding it open puts every writer in the same window:
  // unserialized, each one replaces a map that lacked the records written before it.
  const realRename = fsp.rename.bind(fsp);
  const delayed = mock.method(
    fsp,
    "rename",
    async (from: Parameters<typeof fsp.rename>[0], to: Parameters<typeof fsp.rename>[1]) => {
      if (String(to).endsWith(CONVERSATION_SESSIONS_FILE)) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return realRename(from, to);
    },
  );
  t.after(() => delayed.mock.restore());

  await Promise.all(
    conversations.map((conversationId, index) =>
      writeConversationSession(
        conversationRecord(conversationId, path.join(os.tmpdir(), `hermes-conv-race-${index}`), {
          sessionId: `sess-race-${index}`,
        }),
      ),
    ),
  );

  for (const [index, conversationId] of conversations.entries()) {
    assert.equal(
      (await readConversationSession(conversationId))?.sessionId,
      `sess-race-${index}`,
      `${conversationId} lost its record to a concurrent writer`,
    );
  }
  assert.equal(fs.existsSync(lockPath), false, "every write releases the lock it took");
});

/**
 * A holder that died leaves its lock behind. Reading that as a live holder would make the map
 * unwritable for every later dispatch, so the pid the lock carries is what decides.
 */
test("a lock left by a dead holder is reaped instead of blocking the map", async (t) => {
  const conversationId = uniqueId("conv-stale-lock");
  const repoRoot = path.join(os.tmpdir(), "hermes-conv-stale-lock");
  const lockPath = path.join(RUN_STATE_DIR, CONVERSATION_LOCK_FILE);
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(async () => {
    await clearConversationSession(conversationId);
    fs.rmSync(lockPath, { force: true });
  });

  fs.writeFileSync(lockPath, String(DEAD_PID), "utf8");
  await writeConversationSession(conversationRecord(conversationId, repoRoot, { sessionId: "sess-after-reap" }));

  assert.equal(
    (await readConversationSession(conversationId, repoRoot))?.sessionId,
    "sess-after-reap",
    "a dead holder must not block the next write",
  );
  assert.equal(fs.existsSync(lockPath), false, "the reaped lock is released again");
});

/**
 * A crashed holder's pid can be recycled by an unrelated live process, so an old lock whose pid still
 * answers must still be reaped: age bounds a section that is only a read plus one rename.
 */
test("an aged lock whose pid was recycled is reaped instead of stalling every write", async (t) => {
  const conversationId = uniqueId("conv-recycled-lock");
  const repoRoot = path.join(os.tmpdir(), "hermes-conv-recycled-lock");
  const lockPath = path.join(RUN_STATE_DIR, CONVERSATION_LOCK_FILE);
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(async () => {
    await clearConversationSession(conversationId);
    fs.rmSync(lockPath, { force: true });
  });

  fs.writeFileSync(lockPath, String(process.pid), "utf8");
  const aged = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(lockPath, aged, aged);

  const started = Date.now();
  await writeConversationSession(conversationRecord(conversationId, repoRoot, { sessionId: "sess-after-age" }));
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 1_500, `an aged lock must not cost the full wait (took ${elapsed}ms)`);
  assert.equal(
    (await readConversationSession(conversationId, repoRoot))?.sessionId,
    "sess-after-age",
  );
  assert.equal(fs.existsSync(lockPath), false, "the reaped lock is released again");
});

test("releaseConversationLock removes the lock only for the exact owner that judged it", async (t) => {
  const lockPath = path.join(RUN_STATE_DIR, CONVERSATION_LOCK_FILE);
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(() => fs.rmSync(lockPath, { force: true }));

  fs.writeFileSync(lockPath, String(DEAD_PID), "utf8");
  const judged = fs.readFileSync(lockPath, "utf8");
  // A faster waiter judged the same dead lock and already took it over with its own pid.
  fs.writeFileSync(lockPath, String(process.pid), "utf8");

  assert.equal(
    await releaseConversationLock(judged),
    false,
    "a stale judgment must not delete the lock another waiter now owns",
  );
  assert.equal(fs.readFileSync(lockPath, "utf8"), String(process.pid), "the faster waiter's lock survives");

  assert.equal(await releaseConversationLock(String(process.pid)), true, "the current owner releases its own lock");
  assert.equal(fs.existsSync(lockPath), false, "the released lock is gone");
});

test("repoRoot matching ignores case and trailing separators exactly as the platform does", async (t) => {
  const windows = process.platform === "win32";
  const conversationId = uniqueId("conv-pathkey");
  // Purely string-compared by the registry, so the shape only has to be a path on this platform.
  const written = windows ? "D:\\HermesConv\\MixedCase\\" : "/tmp/hermes-conv/MixedCase/";
  const separatorVariant = windows ? "D:/HermesConv/MixedCase" : "/tmp/hermes-conv/MixedCase";
  const caseVariant = windows ? "d:\\hermesconv\\mixedcase" : "/tmp/hermes-conv/mixedcase";
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(async () => clearConversationSession(conversationId, written));

  await writeConversationSession(conversationRecord(conversationId, written, { sessionId: "sess-path" }));

  assert.equal(
    (await readConversationSession(conversationId, separatorVariant))?.sessionId,
    "sess-path",
    "a trailing separator or the other separator form must not split one repository into two records",
  );
  assert.equal((await readConversationSession(conversationId, written))?.sessionId, "sess-path");

  // Windows folds case, POSIX does not: the record has to follow the rule the code actually applies.
  assert.equal(
    (await readConversationSession(conversationId, caseVariant))?.sessionId ?? null,
    windows ? "sess-path" : null,
    `case folding must follow the platform (${process.platform})`,
  );
});

test("readConversationSession is null for an unknown conversation and for an unreadable map", async (t) => {
  const conversationId = uniqueId("conv-unknown");
  const repoRoot = path.join(os.tmpdir(), "hermes-conv-unknown");
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });

  assert.equal(await readConversationSession(uniqueId("conv-never-written")), null);
  assert.equal(
    await readConversationSession(conversationId, repoRoot),
    null,
    "an unwritten conversation has no binding to resume from",
  );

  // The map is shared with every other test file in this run, so its previous bytes are restored.
  const previous = fs.existsSync(conversationsPath())
    ? fs.readFileSync(conversationsPath(), "utf8")
    : null;
  t.after(() => {
    if (previous === null) fs.rmSync(conversationsPath(), { force: true });
    else fs.writeFileSync(conversationsPath(), previous, "utf8");
  });

  fs.writeFileSync(conversationsPath(), "{ this is not json", "utf8");
  assert.equal(await readConversationSession(conversationId), null, "a corrupt map reads as an empty one");

  fs.writeFileSync(
    conversationsPath(),
    JSON.stringify({ version: 1, records: [{ conversationId: 42 }, null, "nope", {}] }),
    "utf8",
  );
  assert.equal(
    await readConversationSession(conversationId),
    null,
    "a shape the module would never write is dropped instead of trusted",
  );

  fs.rmSync(conversationsPath(), { force: true });
  assert.equal(await readConversationSession(conversationId), null, "an absent map is an empty one");
});

test("clearConversationSession drops one repository, or every repository without one", async (t) => {
  const conversationId = uniqueId("conv-clear");
  const otherConversation = uniqueId("conv-clear-other");
  const repoOne = path.join(os.tmpdir(), "hermes-conv-clear-one");
  const repoTwo = path.join(os.tmpdir(), "hermes-conv-clear-two");
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(async () => {
    await clearConversationSession(conversationId);
    await clearConversationSession(otherConversation);
  });

  await writeConversationSession(conversationRecord(conversationId, repoOne, { sessionId: "one" }));
  await writeConversationSession(conversationRecord(conversationId, repoTwo, { sessionId: "two" }));
  await writeConversationSession(conversationRecord(otherConversation, repoOne, { sessionId: "other" }));

  await clearConversationSession(conversationId, repoOne);
  assert.equal(await readConversationSession(conversationId, repoOne), null, "the cleared checkout is forgotten");
  assert.equal(
    (await readConversationSession(conversationId, repoTwo))?.sessionId,
    "two",
    "another repository of the same conversation keeps its binding",
  );
  assert.equal(
    (await readConversationSession(otherConversation, repoOne))?.sessionId,
    "other",
    "another conversation in the same repository is untouched",
  );

  await clearConversationSession(conversationId);
  assert.equal(await readConversationSession(conversationId, repoTwo), null);
  assert.equal(await readConversationSession(conversationId), null, "no repoRoot clears every record of the thread");
  assert.equal(
    (await readConversationSession(otherConversation, repoOne))?.sessionId,
    "other",
    "a conversation-wide clear stays inside its own conversation",
  );

  // Nothing to drop is a no-op, not a write: the map must survive an unmatched clear.
  const before = readMap();
  await clearConversationSession(uniqueId("conv-absent"));
  assert.deepEqual(readMap(), before);
});

test("pruneStaleRuns keeps the conversation map, and listActiveRuns never reads it as a run", async (t) => {
  const conversationId = uniqueId("conv-prune");
  const runId = uniqueId("prune-with-conversation");
  const repoRoot = path.join(os.tmpdir(), "hermes-conv-prune");
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(async () => {
    await clearConversationSession(conversationId);
    await clearRunState(runId);
  });

  await writeConversationSession(conversationRecord(conversationId, repoRoot, { sessionId: "sess-prune" }));
  await writeRunState(runningState(runId, { workerPid: DEAD_PID }));
  // Both entries are older than the cutoff: only the run record is litter.
  backdate(conversationsPath(), 48);
  backdate(runStatePath(runId), 48);

  const mapBefore = fs.readFileSync(conversationsPath(), "utf8");
  assert.equal(
    readRunState(CONVERSATION_SESSIONS_FILE.replace(/\.json$/, "")),
    null,
    "the map is not a record readRunState will ever accept",
  );

  await pruneStaleRuns(60 * 60 * 1000);

  assert.equal(fs.existsSync(runStatePath(runId)), false, "a stale run record is still reaped");
  assert.equal(fs.existsSync(conversationsPath()), true, "the map outlives the runs it describes");
  assert.equal(fs.readFileSync(conversationsPath(), "utf8"), mapBefore, "a prune must not rewrite the map");
  assert.equal(
    (await readConversationSession(conversationId, repoRoot))?.sessionId,
    "sess-prune",
    "the binding survives a prune even when the file is older than the cutoff",
  );
  assert.equal(
    listActiveRuns().some((state) => state.runId === CONVERSATION_SESSIONS_FILE.replace(/\.json$/, "")),
    false,
    "the map must never be listed as an active run",
  );
});

test("pruneStaleRuns removes only run files past the age cutoff", async (t) => {
  const stamp = `${process.pid}-${Date.now().toString(36)}`;
  const staleId = `test-stale-${stamp}`;
  const freshId = `test-fresh-${stamp}`;
  const staleLog = runLogPath(staleId);
  const freshState = runStatePath(freshId);
  const staleTmp = `${runStatePath(staleId)}.tmp`;
  const unrelated = path.join(RUN_STATE_DIR, `keep-${stamp}.txt`);
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  fs.writeFileSync(staleTmp, "partial", "utf8");
  fs.writeFileSync(staleLog, "abandoned\n", "utf8");
  fs.writeFileSync(freshState, "{}", "utf8");
  fs.writeFileSync(unrelated, "not a run artifact", "utf8");
  t.after(() => {
    for (const file of [staleTmp, staleLog, freshState, unrelated]) fs.rmSync(file, { force: true });
  });

  const eightHoursAgo = new Date(Date.now() - 8 * 60 * 60 * 1000);
  fs.utimesSync(staleTmp, eightHoursAgo, eightHoursAgo);
  fs.utimesSync(staleLog, eightHoursAgo, eightHoursAgo);

  await pruneStaleRuns(60 * 60 * 1000);
  assert.equal(fs.existsSync(staleTmp), false, "a stale .tmp must be removed");
  assert.equal(fs.existsSync(staleLog), false, "a stale .log must be removed");
  assert.equal(fs.existsSync(freshState), true, "a fresh state file must survive");
  assert.equal(fs.existsSync(unrelated), true, "a non-run suffix must never be touched");
});

test("listActiveRuns reports only running records newest first and drops abandoned ones", async (t) => {
  const stamp = `${process.pid}-${Date.now().toString(36)}`;
  const newer = `active-new-${stamp}`;
  const older = `active-old-${stamp}`;
  const finished = `active-done-${stamp}`;
  const corrupt = `active-bad-${stamp}`;
  const abandoned = `active-dead-${stamp}`;
  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  const logNoise = runLogPath(newer);
  t.after(async () => {
    for (const runId of [newer, older, finished, corrupt, abandoned]) await clearRunState(runId);
    fs.rmSync(logNoise, { force: true });
  });

  await writeRunState(runningState(older, { baselineTreeSha: "tree-old", startedAt: 1_000 }));
  await writeRunState(runningState(newer, { baselineTreeSha: "tree-new", startedAt: 2_000 }));
  await writeRunState({ ...runningState(finished), status: "completed", startedAt: 3_000, result: { success: true } });
  await writeRunState(runningState(abandoned, { startedAt: 4_000, workerPid: DEAD_PID }));
  fs.writeFileSync(runStatePath(corrupt), '{"status":"running"', "utf8");
  fs.writeFileSync(logNoise, "[Hermes:Tool] not a state record\n", "utf8");

  const listed = listActiveRuns().filter((state) => state.runId.endsWith(stamp));
  assert.deepEqual(
    listed.map((state) => state.runId),
    [newer, older],
    `only live or pid-less running records, newest first; got ${JSON.stringify(listed.map((state) => state.runId))}`,
  );
  assert.equal(listed[0].baselineTreeSha, "tree-new");
});

test("isPidAlive proves a live pid and rejects a dead or absent one", async () => {
  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(null), false);
  assert.equal(isPidAlive(undefined), false);
  assert.equal(isPidAlive(0), false);
  assert.equal(isPidAlive(-1), false);
  assert.equal(isPidAlive(Number.NaN), false);
  assert.equal(isPidAlive(DEAD_PID), false);

  const exited = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const exitedPid = exited.pid;
  await new Promise((resolve) => exited.on("exit", resolve));
  assert.equal(isPidAlive(exitedPid), false, "an exited child's pid is not a live run");
});

test("a running record whose worker pid is dead is abandoned, and one with no pid is not", () => {
  const base = runningState("r");
  assert.equal(isRunAbandoned({ ...base, workerPid: DEAD_PID }), true);
  assert.equal(isRunAbandoned(base), false, "a record written before liveness must stay live");
  assert.equal(isRunAbandoned({ ...base, workerPid: process.pid }), false);
  assert.equal(isRunAbandoned({ ...base, status: "completed", workerPid: DEAD_PID }), false);
});

test("sentinel helpers name the run and use the documented prefixes", () => {
  assert.equal(HERMES_DISPATCH_SENTINEL_PREFIX, "<<<HERMES_DISPATCH_COMPLETE:");
  assert.equal(HERMES_DISPATCH_FAILED_PREFIX, "<<<HERMES_DISPATCH_FAILED:");
  assert.equal(formatDispatchSentinel("abc-123"), "<<<HERMES_DISPATCH_COMPLETE:abc-123>>>");
  assert.equal(formatFailedSentinel("abc-123"), "<<<HERMES_DISPATCH_FAILED:abc-123>>>");
});

test("listRunStates classifies running, abandoned, completed, and cancelled runs and filters by repoRoot", async (t) => {
  const repoA = path.join(os.tmpdir(), uniqueId("list-repo-a"));
  const repoB = path.join(os.tmpdir(), uniqueId("list-repo-b"));
  const liveId = uniqueId("list-live");
  const abandonedId = uniqueId("list-abandoned");
  const completedId = uniqueId("list-completed");
  const cancelledId = uniqueId("list-cancelled");
  const otherRepoId = uniqueId("list-other");
  const noRepoId = uniqueId("list-norepo");

  fs.mkdirSync(RUN_STATE_DIR, { recursive: true });
  t.after(async () => {
    for (const runId of [liveId, abandonedId, completedId, cancelledId, otherRepoId, noRepoId]) {
      await clearRunState(runId);
    }
  });

  await writeRunState(runningState(liveId, { repoRoot: repoA, startedAt: 4_000, workerPid: process.pid }));
  await writeRunState(runningState(abandonedId, { repoRoot: repoA, startedAt: 3_000, workerPid: DEAD_PID }));
  await writeRunState({
    ...runningState(completedId, { repoRoot: repoA, startedAt: 2_000 }),
    status: "completed",
    result: { success: true, changesKept: true },
  });
  await writeRunState({
    ...runningState(cancelledId, { repoRoot: repoA, startedAt: 1_000 }),
    status: "completed",
    result: { success: false, cancelled: true },
  });
  await writeRunState(runningState(otherRepoId, { repoRoot: repoB, startedAt: 5_000, workerPid: process.pid }));
  await writeRunState(runningState(noRepoId, { startedAt: 6_000, workerPid: process.pid }));

  const scoped = listRunStates({ repoRoot: `${repoA}${path.sep}` });
  assert.deepEqual(
    scoped.map((entry) => ({ runId: entry.state.runId, status: entry.status, abandoned: entry.abandoned })),
    [
      { runId: liveId, status: "running", abandoned: false },
      { runId: abandonedId, status: "abandoned", abandoned: true },
      { runId: completedId, status: "completed", abandoned: false },
      { runId: cancelledId, status: "cancelled", abandoned: false },
    ],
  );

  const activeOnly = listRunStates({ repoRoot: repoA, includeCompleted: false });
  assert.deepEqual(
    activeOnly.map((entry) => ({ runId: entry.state.runId, status: entry.status, abandoned: entry.abandoned })),
    [
      { runId: liveId, status: "running", abandoned: false },
      { runId: abandonedId, status: "abandoned", abandoned: true },
    ],
  );

  const unscopedIds = new Set(listRunStates().map((entry) => entry.state.runId));
  for (const runId of [liveId, abandonedId, completedId, cancelledId, otherRepoId, noRepoId]) {
    assert.equal(unscopedIds.has(runId), true, `unscoped listRunStates should include ${runId}`);
  }

  assert.equal(classifyRunState(runningState("x", { workerPid: process.pid })), "running");
  assert.equal(classifyRunState(runningState("x", { workerPid: DEAD_PID })), "abandoned");
  assert.equal(classifyRunState({ ...runningState("x"), status: "completed", result: { success: true } }), "completed");
  assert.equal(
    classifyRunState({ ...runningState("x"), status: "completed", result: { success: false, cancelled: true } }),
    "cancelled",
  );
});

test("acquireRepoReservation blocks overlapping reservations on one checkout and isolates others", async (t) => {
  const repoA = path.join(os.tmpdir(), uniqueId("repo-a"));
  const repoB = path.join(os.tmpdir(), uniqueId("repo-b"));
  const run1 = uniqueId("res-1");
  const run2 = uniqueId("res-2");
  const run3 = uniqueId("res-3");
  t.after(async () => {
    await fsp.rm(repoReservationPath(repoA), { force: true }).catch(() => undefined);
    await fsp.rm(repoReservationPath(repoB), { force: true }).catch(() => undefined);
  });

  const first = await acquireRepoReservation(repoA, run1);
  assert.equal(first.acquired, true, "first reservation on repoA must succeed");

  const overlap = await acquireRepoReservation(repoA, run2);
  assert.equal(overlap.acquired, false, "second reservation on repoA must fail fast");
  if (!overlap.acquired) {
    assert.equal(overlap.conflict.runId, run1);
    assert.equal(overlap.conflict.workerPid, process.pid);
  }

  const other = await acquireRepoReservation(repoB, run3);
  assert.equal(other.acquired, true, "reservation on a different checkout must succeed concurrently");
  if (other.acquired) await other.release();

  if (first.acquired) await first.release();
  assert.equal(fs.existsSync(repoReservationPath(repoA)), false, "release removes the reservation file");

  const afterRelease = await acquireRepoReservation(repoA, run2);
  assert.equal(afterRelease.acquired, true, "checkout can be reserved again after release");
  if (afterRelease.acquired) await afterRelease.release();
});

test("acquireRepoReservation reclaims an abandoned lock and rejects when an active run exists", async (t) => {
  const repo = path.join(os.tmpdir(), uniqueId("repo-abandoned"));
  const activeRunId = uniqueId("res-active");
  const newRunId = uniqueId("res-new");
  const lockPath = repoReservationPath(repo);
  t.after(async () => {
    await clearRunState(activeRunId);
    await fsp.rm(lockPath, { force: true }).catch(() => undefined);
  });

  // Seed a lock left behind by a dead worker pid.
  await fsp.mkdir(RUN_STATE_DIR, { recursive: true });
  await fsp.writeFile(
    lockPath,
    JSON.stringify({ runId: "dead-run", repoRoot: repo, workerPid: DEAD_PID, startedAt: 1_000 }),
    "utf8",
  );

  const reclaimed = await acquireRepoReservation(repo, newRunId);
  assert.equal(reclaimed.acquired, true, "an abandoned reservation must be reclaimed");
  if (reclaimed.acquired) await reclaimed.release();

  // Now publish an active run record and verify acquireRepoReservation rejects and cleans up its lock.
  await writeRunState(runningState(activeRunId, { repoRoot: repo, workerPid: process.pid, sessionId: "sess-live" }));
  const blocked = await acquireRepoReservation(repo, newRunId);
  assert.equal(blocked.acquired, false, "an active run record must block a new reservation");
  if (!blocked.acquired) {
    assert.equal(blocked.conflict.runId, activeRunId);
    assert.equal(blocked.conflict.sessionId, "sess-live");
  }
  assert.equal(fs.existsSync(lockPath), false, "a rejected reservation must not leave its lock behind");
});

test("pruneStaleRuns removes aged abandoned repo reservations and keeps live ones", async (t) => {
  const liveRepo = path.join(os.tmpdir(), uniqueId("prune-res-live"));
  const deadRepo = path.join(os.tmpdir(), uniqueId("prune-res-dead"));
  const liveLock = repoReservationPath(liveRepo);
  const deadLock = repoReservationPath(deadRepo);
  t.after(async () => {
    await fsp.rm(liveLock, { force: true }).catch(() => undefined);
    await fsp.rm(deadLock, { force: true }).catch(() => undefined);
  });

  await fsp.mkdir(RUN_STATE_DIR, { recursive: true });
  await fsp.writeFile(
    liveLock,
    JSON.stringify({ runId: "live-run", repoRoot: liveRepo, workerPid: process.pid, startedAt: 1_000 }),
    "utf8",
  );
  await fsp.writeFile(
    deadLock,
    JSON.stringify({ runId: "dead-run", repoRoot: deadRepo, workerPid: DEAD_PID, startedAt: 1_000 }),
    "utf8",
  );
  backdate(liveLock, 48);
  backdate(deadLock, 48);

  await pruneStaleRuns(60 * 60 * 1000);

  assert.equal(fs.existsSync(liveLock), true, "a live worker's reservation survives pruning");
  assert.equal(fs.existsSync(deadLock), false, "an abandoned reservation is reaped");
});

test("acquireRepoReservation keeps an aged reservation when holder workerPid is still alive", async (t) => {
  const repo = path.join(os.tmpdir(), uniqueId("repo-aged-live"));
  const liveRunId = uniqueId("res-aged-live");
  const contenderRunId = uniqueId("res-contender");
  const lockPath = repoReservationPath(repo);
  t.after(async () => {
    await fsp.rm(lockPath, { force: true }).catch(() => undefined);
  });

  await fsp.mkdir(RUN_STATE_DIR, { recursive: true });
  const raw = JSON.stringify({
    runId: liveRunId,
    repoRoot: repo,
    workerPid: process.pid,
    startedAt: Date.now() - 120_000,
  });
  await fsp.writeFile(lockPath, raw, "utf8");
  backdate(lockPath, 1);

  const contender = await acquireRepoReservation(repo, contenderRunId);
  assert.equal(contender.acquired, false, "an aged reservation with a live workerPid must not be evicted");
  if (!contender.acquired) {
    assert.equal(contender.conflict.runId, liveRunId);
    assert.equal(contender.conflict.workerPid, process.pid);
  }
  assert.equal(await fsp.readFile(lockPath, "utf8"), raw, "the live holder's reservation file must remain intact");
});

test("updateRunState serializes concurrent mutations so childPid updates cannot clobber a cancelled state", async (t) => {
  const runId = uniqueId("update-race");
  t.after(() => clearRunState(runId));

  await writeRunState({
    status: "running",
    runId,
    sessionName: "race",
    startedAt: Date.now(),
    workerPid: process.pid,
  });

  await Promise.all([
    updateRunState(runId, (current) =>
      current
        ? {
            ...current,
            status: "completed",
            result: { success: false, cancelled: true },
          }
        : null,
    ),
    updateRunState(runId, (current) => (current ? { ...current, childPid: 99999 } : null)),
  ]);

  const final = readRunState(runId);
  assert.equal(final?.status, "completed");
  assert.equal((final?.result as { cancelled?: boolean } | undefined)?.cancelled, true);
  assert.equal(final?.childPid, 99999);
});

test("updateRunState stops waiting when its lock file is unreadable instead of busy-looping", async (t) => {
  const runId = uniqueId("update-unreadable-lock");
  const lockPath = path.join(RUN_STATE_DIR, `${runId}.lock`);
  await fsp.mkdir(RUN_STATE_DIR, { recursive: true });
  t.after(async () => {
    await fsp.rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
    await clearRunState(runId);
  });

  await writeRunState(runningState(runId, { workerPid: process.pid, childPid: 99 }));
  // A directory triggers EEXIST on open("wx") and EISDIR on readFile for every user, including root.
  await fsp.mkdir(lockPath);

  let mutatorCalled = false;
  const startedAt = Date.now();
  await assert.rejects(
    () =>
      updateRunState(runId, (current) => {
        mutatorCalled = true;
        return current ? { ...current, childPid: 12345 } : null;
      }),
    /Timed out waiting for run state lock/,
  );
  const elapsedMs = Date.now() - startedAt;

  assert.equal(mutatorCalled, false, "mutator must not run without holding the lock");
  assert.equal(readRunState(runId)?.childPid, 99, "persisted run state must remain unchanged");
  assert.ok(elapsedMs >= 1_900 && elapsedMs < 5_000, `expected timeout near LOCK_WAIT_MS, got ${elapsedMs}ms`);
  assert.equal(fs.statSync(lockPath).isDirectory(), true, "unreadable lock must be left untouched");
});

test("acquireRepoReservation stops waiting when its lock file is unreadable instead of busy-looping", async (t) => {
  const repo = path.join(os.tmpdir(), uniqueId("repo-unreadable-lock"));
  const activeRunId = uniqueId("res-unreadable-active");
  const contenderRunId = uniqueId("res-unreadable-contender");
  const lockPath = repoReservationPath(repo);
  await fsp.mkdir(RUN_STATE_DIR, { recursive: true });
  t.after(async () => {
    await clearRunState(activeRunId);
    await fsp.rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
  });

  await writeRunState(runningState(activeRunId, { repoRoot: repo, workerPid: process.pid }));
  await fsp.mkdir(lockPath);

  const startedAt = Date.now();
  const result = await acquireRepoReservation(repo, contenderRunId);
  const elapsedMs = Date.now() - startedAt;

  assert.equal(result.acquired, false);
  if (!result.acquired) assert.equal(result.conflict.runId, activeRunId);
  assert.ok(elapsedMs >= 450 && elapsedMs < 3_000, `expected timeout near REPO_RESERVATION_READ_WAIT_MS, got ${elapsedMs}ms`);
  assert.equal(fs.statSync(lockPath).isDirectory(), true, "unreadable lock must be left untouched");
});

test("acquireRepoReservation rejects instead of returning acquired when lock file is unreadable with no active run", async (t) => {
  const repo = path.join(os.tmpdir(), uniqueId("repo-unreadable-no-run"));
  const contenderRunId = uniqueId("res-unreadable-no-run");
  const lockPath = repoReservationPath(repo);
  await fsp.mkdir(RUN_STATE_DIR, { recursive: true });
  t.after(async () => {
    await fsp.rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
  });

  // A directory triggers EEXIST on open("wx") and EISDIR on readFile for every user, including root.
  await fsp.mkdir(lockPath);

  const startedAt = Date.now();
  await assert.rejects(
    () => acquireRepoReservation(repo, contenderRunId),
    /Timed out waiting for repository reservation lock/,
  );
  const elapsedMs = Date.now() - startedAt;

  assert.ok(elapsedMs >= 450 && elapsedMs < 3_000, `expected timeout near REPO_RESERVATION_READ_WAIT_MS, got ${elapsedMs}ms`);
  assert.equal(fs.statSync(lockPath).isDirectory(), true, "unreadable lock must be left untouched");
});

test("updateRunState rejects without mutating state when lock acquisition times out", async (t) => {
  const runId = uniqueId("update-timeout");
  const lockPath = path.join(RUN_STATE_DIR, `${runId}.lock`);
  const holderToken = `${process.pid}:other`;
  t.after(async () => {
    await fsp.rm(lockPath, { force: true }).catch(() => undefined);
    await clearRunState(runId);
  });

  await writeRunState(runningState(runId, { workerPid: process.pid, childPid: 12345 }));
  await fsp.writeFile(lockPath, holderToken, "utf8");

  let mutatorCalled = false;
  await assert.rejects(
    () =>
      updateRunState(runId, (current) => {
        mutatorCalled = true;
        return current ? { ...current, childPid: 67890 } : null;
      }),
    /Timed out waiting for run state lock/,
  );

  assert.equal(mutatorCalled, false, "mutator must not run without holding the lock");
  assert.equal(readRunState(runId)?.childPid, 12345, "persisted run state must remain unchanged");
  assert.equal(fs.readFileSync(lockPath, "utf8"), holderToken, "active holder's lock file must remain intact");
});
