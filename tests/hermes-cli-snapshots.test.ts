import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWindows, run } from "../src/exec.js";
import {
  DEFAULT_MODEL,
  captureWorkingTreeSnapshot,
  diffTreeSnapshots,
  diffTreeStats,
  dispatchHermesTask,
  resolveHooksDir,
  restoreWorkingTreeSnapshot,
  sandboxedGitEnv,
  type DispatchResult,
} from "../src/hermes-cli.js";
import {
  clearConversationSession,
  clearRunState,
  readConversationSession,
  writeConversationSession,
} from "../src/run-registry.js";
import {
  GIT_IDENTITY,
  git,
  headSha,
  headTreeSha,
  makeDispatchRepo,
  makeRepo,
  readStubCalls,
  rearmStub,
} from "./hermes-cli-fixture.js";

test("a working-tree snapshot carries staged, unstaged, untracked and deleted paths", async (t) => {
  const { repo } = await makeRepo(t);
  fs.writeFileSync(path.join(repo, "gone.ts"), "export const gone = 1;\n", "utf8");
  await git(repo, ["add", "gone.ts"]);
  await git(repo, ["commit", "-m", "track a file to delete"]);
  const head = await headSha(repo);

  // Every shape of uncommitted work at once: an unstaged edit, a staged addition, an untracked
  // file, a tracked deletion and a binary: exactly what the caller's dirty checkout holds.
  fs.writeFileSync(path.join(repo, "README.md"), "# fixture\n\nedited-in-progress\n", "utf8");
  fs.writeFileSync(path.join(repo, "staged.ts"), "export const staged = 1;\n", "utf8");
  await git(repo, ["add", "staged.ts"]);
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "new.ts"), "export const NewOne = () => null;\n", "utf8");
  fs.rmSync(path.join(repo, "gone.ts"));
  fs.writeFileSync(path.join(repo, "asset.bin"), Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x42]));

  const indexPath = path.join(repo, ".git", "index");
  const indexBefore = fs.readFileSync(indexPath);
  const statusBefore = await git(repo, ["status", "--porcelain"]);
  const snapshot = await captureWorkingTreeSnapshot(repo);

  // The throwaway GIT_INDEX_FILE is the whole trick: the caller's index is neither read nor written.
  assert.equal(
    fs.readFileSync(indexPath).equals(indexBefore),
    true,
    "the snapshot must not touch the caller's .git/index",
  );
  assert.equal(await git(repo, ["status", "--porcelain"]), statusBefore, "the checkout is left as it was");
  assert.equal(await headSha(repo), head, "a snapshot commits nothing");

  const entries = (await git(repo, ["ls-tree", "-r", "--name-only", snapshot.treeSha]))
    .trim()
    .split("\n")
    .filter(Boolean);
  assert.deepEqual(
    entries.sort(),
    ["README.md", "asset.bin", "src/new.ts", "staged.ts"],
    `the snapshot must carry the whole working tree; got ${JSON.stringify(entries)}`,
  );
  assert.deepEqual(snapshot.skipped, [], "nothing here is blocked");

  // The tree really is the worktree's bytes, not HEAD's: that is what makes the diff the run's work.
  assert.equal(
    await git(repo, ["show", `${snapshot.treeSha}:README.md`]),
    "# fixture\n\nedited-in-progress\n",
  );
});

test("a clean checkout snapshots to the committed tree", async (t) => {
  const { repo } = await makeRepo(t);
  const snapshot = await captureWorkingTreeSnapshot(repo);
  assert.equal(snapshot.treeSha, await headTreeSha(repo), "a clean tree must snapshot to HEAD's tree");
  assert.deepEqual(snapshot.skipped, []);
});

test("a snapshot is the working tree, so an edit that lives only in the index is not carried", async (t) => {
  const { repo } = await makeRepo(t);

  // The index is not the review boundary: `git add -A` re-stages from the working tree, so a blob
  // that exists only as a staged entry would vanish from the tree the run is diffed against. The
  // working file is what the run will actually see, and that is what the snapshot records.
  fs.writeFileSync(path.join(repo, "README.md"), "# fixture\n\nstaged only\n", "utf8");
  await git(repo, ["add", "README.md"]);
  fs.writeFileSync(path.join(repo, "README.md"), "# fixture\n", "utf8");

  const snapshot = await captureWorkingTreeSnapshot(repo);
  assert.equal(snapshot.treeSha, await headTreeSha(repo), "the working file matches HEAD, so the tree does");
  assert.equal(await git(repo, ["show", `${snapshot.treeSha}:README.md`]), "# fixture\n");

  // The staged blob is untouched: the snapshot works through a throwaway index file.
  assert.match(await git(repo, ["diff", "--cached", "--name-only"]), /README\.md/);
  assert.equal(await git(repo, ["show", ":README.md"]), "# fixture\n\nstaged only\n");
});

test("the snapshot refuses blocked paths but leaves them on disk", async (t) => {
  const { repo } = await makeRepo(t);
  fs.writeFileSync(path.join(repo, ".env"), "SECRET=nope\n", "utf8");
  fs.writeFileSync(path.join(repo, ".env.example"), "SECRET=\n", "utf8");
  fs.mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "keep.ts"), "export const keep = 1;\n", "utf8");

  const snapshot = await captureWorkingTreeSnapshot(repo);
  assert.ok(snapshot.skipped.includes(".env"), `a .env must never enter the tree: ${snapshot.skipped}`);
  assert.equal(snapshot.skipped.includes(".env.example"), false, "the template is reviewable");

  const entries = (await git(repo, ["ls-tree", "-r", "--name-only", snapshot.treeSha]))
    .trim()
    .split("\n")
    .filter(Boolean);
  assert.equal(entries.includes(".env"), false, "the secret is not in the tree that travels back");
  assert.equal(
    entries.some((entry) => entry.startsWith("node_modules/")),
    false,
    "regenerable bulk is skipped",
  );
  assert.deepEqual(entries.sort(), [".env.example", "README.md", "keep.ts"]);

  // Refused from the tree, never from the disk: the run still sees the file it may need to read.
  assert.equal(fs.existsSync(path.join(repo, ".env")), true, "skipping is not deleting");
});

test("a file under a blocked directory is skipped as a path, not just by name", async (t) => {
  const { repo } = await makeRepo(t);
  fs.mkdirSync(path.join(repo, ".env"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".env", "local"), "SECRET=do-not-carry\n", "utf8");
  fs.writeFileSync(path.join(repo, "keep.ts"), "export const keep = 1;\n", "utf8");

  const snapshot = await captureWorkingTreeSnapshot(repo);
  assert.ok(
    snapshot.skipped.includes(".env/local"),
    `a blocked directory is skipped whole: ${JSON.stringify(snapshot.skipped)}`,
  );
  const entries = (await git(repo, ["ls-tree", "-r", "--name-only", snapshot.treeSha]))
    .trim()
    .split("\n")
    .filter(Boolean);
  assert.equal(entries.some((entry) => entry.startsWith(".env/")), false);
  assert.equal(entries.includes("keep.ts"), true);
});

test("a tracked secret edited by the caller never enters the snapshot", async (t) => {
  const { repo } = await makeRepo(t);

  // `.env` is tracked here, so it is a tracked modification rather than an untracked file.
  fs.writeFileSync(path.join(repo, ".env"), "SECRET=placeholder\n", "utf8");
  await git(repo, ["add", ".env"]);
  await git(repo, ["commit", "-m", "track a placeholder env"]);

  fs.writeFileSync(path.join(repo, ".env"), "SECRET=real-production-token\n", "utf8");
  fs.writeFileSync(path.join(repo, "app.ts"), "export const app = 1;\n", "utf8");

  const snapshot = await captureWorkingTreeSnapshot(repo);
  assert.ok(snapshot.skipped.includes(".env"), "a tracked .env edit must be skipped, not carried");
  const entries = (await git(repo, ["ls-tree", "-r", "--name-only", snapshot.treeSha]))
    .trim()
    .split("\n")
    .filter(Boolean);
  assert.equal(entries.includes(".env"), false, "the secret must not be readable from the tree");
  assert.equal(entries.includes("app.ts"), true, "other edits still travel");
});

test("restoring a snapshot is scoped to the run's own paths", async (t) => {
  const { repo } = await makeRepo(t);
  fs.writeFileSync(path.join(repo, "tracked.ts"), "export const tracked = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "untouched.ts"), "export const untouched = 1;\n", "utf8");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "track two files"]);

  // An uncommitted caller edit: it belongs to the user, so it must survive a rollback.
  fs.writeFileSync(path.join(repo, "README.md"), "# fixture\n\ncaller note\n", "utf8");
  const baseline = await captureWorkingTreeSnapshot(repo);

  // What a run does to the checkout: add files, modify tracked.ts, and then the user edits a file
  // the run never touched while the run is still going.
  fs.writeFileSync(path.join(repo, "added.ts"), "export const added = 1;\n", "utf8");
  fs.mkdirSync(path.join(repo, "newdir", "deep"), { recursive: true });
  fs.writeFileSync(path.join(repo, "newdir", "deep", "file.ts"), "export const deep = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "tracked.ts"), "export const tracked = 2;\n", "utf8");
  const after = await captureWorkingTreeSnapshot(repo);

  const diff = await diffTreeSnapshots(repo, baseline.treeSha, after.treeSha);
  assert.match(diff, /^diff --git a\/added\.ts b\/added\.ts$/m);
  assert.match(diff, /^\+export const tracked = 2;$/m);

  const restored = await restoreWorkingTreeSnapshot(repo, baseline.treeSha, after.treeSha);
  // git reports tree paths with `/` on every platform, whatever the checkout's separator is.
  assert.deepEqual(restored.deleted.sort(), ["added.ts", "newdir/deep/file.ts"]);
  assert.deepEqual(restored.restored.sort(), ["tracked.ts"]);
  assert.equal(fs.existsSync(path.join(repo, "added.ts")), false, "a file the run added is deleted");
  assert.equal(fs.existsSync(path.join(repo, "newdir")), false, "the directory it created goes with it");
  assert.equal(fs.readFileSync(path.join(repo, "tracked.ts"), "utf8"), "export const tracked = 1;\n");
  assert.equal(
    fs.readFileSync(path.join(repo, "README.md"), "utf8"),
    "# fixture\n\ncaller note\n",
    "an edit the run never made is not the rollback's business",
  );
  assert.equal(
    fs.readFileSync(path.join(repo, "untouched.ts"), "utf8"),
    "export const untouched = 1;\n",
  );
});

test("restoring a snapshot brings back a file the run deleted", async (t) => {
  const { repo } = await makeRepo(t);
  fs.writeFileSync(path.join(repo, "doomed.ts"), "export const doomed = 1;\n", "utf8");
  await git(repo, ["add", "doomed.ts"]);
  await git(repo, ["commit", "-m", "track doomed"]);

  const baseline = await captureWorkingTreeSnapshot(repo);
  fs.rmSync(path.join(repo, "doomed.ts"));
  const after = await captureWorkingTreeSnapshot(repo);

  const restored = await restoreWorkingTreeSnapshot(repo, baseline.treeSha, after.treeSha);
  assert.deepEqual(restored.restored, ["doomed.ts"]);
  assert.equal(fs.readFileSync(path.join(repo, "doomed.ts"), "utf8"), "export const doomed = 1;\n");
});

test("restoring a snapshot reverts a typechange instead of leaving the new kind in place", async (t) => {
  const { repo } = await makeRepo(t);
  fs.writeFileSync(path.join(repo, "link.txt"), "value\n", "utf8");
  await git(repo, ["add", "link.txt"]);
  await git(repo, ["commit", "-m", "track link.txt"]);
  const baseline = await captureWorkingTreeSnapshot(repo);

  // The run replaced the file with a link (`T` in diff-tree). Built through plumbing so the fixture
  // does not depend on the host being allowed to create symlinks.
  const index = path.join(repo, "typechange.index");
  t.after(() => fs.rmSync(index, { force: true }));
  const indexEnv = { ...GIT_IDENTITY, GIT_INDEX_FILE: index };
  const plumbing = (args: string[]) => run("git", args, { cwd: repo, env: indexEnv, timeoutMs: 60_000 });
  const blobSrc = path.join(repo, "blob-src.tmp");
  fs.writeFileSync(blobSrc, "target-path", "utf8");
  const linkBlob = (await git(repo, ["hash-object", "-w", blobSrc])).trim();
  fs.rmSync(blobSrc);
  assert.equal((await plumbing(["read-tree", baseline.treeSha])).code, 0);
  assert.equal((await plumbing(["update-index", "--add", "--cacheinfo", `120000,${linkBlob},link.txt`])).code, 0);
  const afterTree = (await plumbing(["write-tree"])).stdout.trim();
  assert.match(
    await git(repo, ["diff-tree", "--no-renames", "--name-status", baseline.treeSha, afterTree]),
    /^T\tlink\.txt$/m,
  );

  fs.writeFileSync(path.join(repo, "link.txt"), "run wrote this\n", "utf8");

  const restored = await restoreWorkingTreeSnapshot(repo, baseline.treeSha, afterTree);
  assert.deepEqual(restored.restored, ["link.txt"]);
  assert.equal(fs.readFileSync(path.join(repo, "link.txt"), "utf8"), "value\n");
});

test("an identical pair of trees diffs and restores to nothing", async (t) => {
  const { repo } = await makeRepo(t);
  const baseline = await captureWorkingTreeSnapshot(repo);
  assert.equal(await diffTreeSnapshots(repo, baseline.treeSha, baseline.treeSha), "");
  assert.deepEqual(await restoreWorkingTreeSnapshot(repo, baseline.treeSha, baseline.treeSha), {
    restored: [],
    deleted: [],
  });
  assert.equal(await diffTreeSnapshots(repo, "", baseline.treeSha), "", "a missing tree is no diff");
});

test("diffTreeStats reports added, modified, deleted, binary and space-in-path files", async (t) => {
  const { repo } = await makeRepo(t);
  fs.writeFileSync(path.join(repo, "mod.ts"), "line 1\nline 2\nline 3\n", "utf8");
  fs.writeFileSync(path.join(repo, "del.ts"), "gone 1\ngone 2\n", "utf8");
  await git(repo, ["add", "mod.ts", "del.ts"]);
  await git(repo, ["commit", "-m", "seed files for diffTreeStats"]);

  const baseline = await captureWorkingTreeSnapshot(repo);
  assert.deepEqual(await diffTreeStats(repo, baseline.treeSha, baseline.treeSha), {
    files: [],
    totals: { files: 0, added: 0, removed: 0 },
  });
  assert.deepEqual(await diffTreeStats(repo, "", baseline.treeSha), {
    files: [],
    totals: { files: 0, added: 0, removed: 0 },
  });

  // Added, modified, deleted, binary, and a path with spaces.
  fs.writeFileSync(path.join(repo, "added file.ts"), "a\nb\nc\n", "utf8");
  fs.writeFileSync(path.join(repo, "mod.ts"), "line 1\nline 2 changed\nline 3\nline 4\n", "utf8");
  fs.rmSync(path.join(repo, "del.ts"));
  fs.writeFileSync(path.join(repo, "blob.bin"), Buffer.from([0x00, 0x01, 0xff, 0x00, 0x42]));
  const after = await captureWorkingTreeSnapshot(repo);

  const stats = await diffTreeStats(repo, baseline.treeSha, after.treeSha);
  const byPath = new Map(stats.files.map((entry) => [entry.path, entry]));

  assert.deepEqual(byPath.get("added file.ts"), {
    path: "added file.ts",
    status: "A",
    added: 3,
    removed: 0,
  });
  assert.deepEqual(byPath.get("mod.ts"), {
    path: "mod.ts",
    status: "M",
    added: 2,
    removed: 1,
  });
  assert.deepEqual(byPath.get("del.ts"), {
    path: "del.ts",
    status: "D",
    added: 0,
    removed: 2,
  });
  assert.deepEqual(byPath.get("blob.bin"), {
    path: "blob.bin",
    status: "A",
    added: 0,
    removed: 0,
    binary: true,
  });
  assert.deepEqual(stats.totals, { files: 4, added: 5, removed: 3 });
  assert.equal(Number.isNaN(stats.totals.added), false);
  assert.equal(Number.isNaN(stats.totals.removed), false);
});

test("a binary change round-trips through the tree diff byte for byte", async (t) => {
  const { repo } = await makeRepo(t);
  const baseline = await captureWorkingTreeSnapshot(repo);
  // NUL, latin-1 high bytes and CRLF: none of it survives a text patch.
  const bytes = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0xe9, 0x0d, 0x0a, 0x7f, 0x00, 0x42]);
  fs.writeFileSync(path.join(repo, "asset.bin"), bytes);
  const after = await captureWorkingTreeSnapshot(repo);

  const patch = await diffTreeSnapshots(repo, baseline.treeSha, after.treeSha);
  assert.match(patch, /^GIT binary patch$/m, "--binary must carry the exact bytes");
  assert.match(patch, /^diff --git a\/asset\.bin b\/asset\.bin$/m);

  // The patch is the review artifact, so it has to be applyable: revert the file, then re-apply.
  const patchFile = path.join(os.tmpdir(), `diff-${process.pid}-${Date.now().toString(36)}.patch`);
  fs.writeFileSync(patchFile, patch, "utf8");
  t.after(() => fs.rmSync(patchFile, { force: true }));
  await restoreWorkingTreeSnapshot(repo, baseline.treeSha, after.treeSha);
  assert.equal(fs.existsSync(path.join(repo, "asset.bin")), false, "the revert removes the binary file");

  await git(repo, ["apply", "--binary", patchFile]);
  assert.deepEqual([...fs.readFileSync(path.join(repo, "asset.bin"))], [...bytes]);
});


test("a dispatch never writes core.hooksPath into the caller's repository", async (t) => {
  const runId = `hooks-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t);

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;
  assert.equal(result.success, true, result.message);

  // The sandbox travels in the child env: a repo config write would survive a crashed dispatch and
  // silently disable the caller's hooks for good.
  const config = await git(repo, ["config", "--local", "--list"]);
  assert.equal(config.includes("hooksPath"), false, `the run mutated the repo config:\n${config}`);
});

test("the sandboxed env overrides the caller's hooksPath without touching the repository", async (t) => {
  const { repo } = await makeRepo(t);
  await git(repo, ["config", "--local", "core.hooksPath", ".husky"]);
  const emptyHooks = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-empty-hooks-"));
  t.after(() => fs.rmSync(emptyHooks, { recursive: true, force: true }));

  const seen = await run("git", ["config", "--get", "core.hooksPath"], {
    cwd: repo,
    env: sandboxedGitEnv(process.env, emptyHooks, repo),
    timeoutMs: 30_000,
  });
  assert.equal(seen.code, 0, seen.stderr);
  assert.equal(seen.stdout.trim(), emptyHooks, "the child must see the sandboxed hooks dir");

  // The repository setting is untouched: the override dies with the child process.
  assert.equal((await git(repo, ["config", "--local", "--get", "core.hooksPath"])).trim(), ".husky");
});

/**
 * A hook rewritten inside one mtime tick, or with its mtime restored, is a hook that changed: the
 * mtime alone cannot see it, and this guard exists to fail closed.
 */
test("a hook rewritten with its mtime restored is still a security violation, and reverts", async (t) => {
  const runId = `hookhash-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, { mutateHook: true });
  const hookFile = path.join(repo, ".git", "hooks", "pre-commit");
  fs.mkdirSync(path.dirname(hookFile), { recursive: true });
  fs.writeFileSync(hookFile, "#!/bin/sh\nexit 0\n", "utf8");

  const previousHook = process.env.HCLI_HOOK_FILE;
  process.env.HCLI_HOOK_FILE = hookFile;
  t.after(() => {
    if (previousHook === undefined) delete process.env.HCLI_HOOK_FILE;
    else process.env.HCLI_HOOK_FILE = previousHook;
  });

  // What a previous turn of this conversation left behind: the binding the next turn would resume.
  const conversationId = `conv-hook-${process.pid}-${Date.now().toString(36)}`;
  const repoRoot = path.resolve((await git(repo, ["rev-parse", "--show-toplevel"])).trim());
  // A real tree object, so resuming it costs nothing: the dispatch must read the binding, not trip
  // over a stale hash before it ever reaches the hook check.
  const seededTree = (await captureWorkingTreeSnapshot(repo)).treeSha;
  await writeConversationSession({
    conversationId,
    repoRoot,
    sessionId: "sess-hook-previous",
    initialTreeSha: seededTree,
    lastAfterTreeSha: seededTree,
    updatedAt: Date.now(),
  });
  t.after(() => clearConversationSession(conversationId));

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    conversationId,
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.securityViolation, true, `a content-only hook rewrite must be caught: ${result.message}`);
  assert.match(result.message, /git hooks changed/);
  assert.match(result.message, /reverted/);
  assert.equal(result.success, false);
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), false, "a violation reverts the run's work");
  // A hook is executable code that runs on the caller's next git command, and `.git` is outside
  // both snapshots: the revert has to put the hook back or it was never reverted at all.
  assert.equal(
    fs.readFileSync(hookFile, "utf8"),
    "#!/bin/sh\nexit 0\n",
    "a rewritten hook must be restored by the revert",
  );
  // The work is gone from the checkout, so the conversation must not stay bound to its session:
  // the next turn would resume a session whose output was just reverted.
  assert.equal(
    await readConversationSession(conversationId),
    null,
    "a refused run must not leave the conversation bound to the rejected session",
  );
});

test("a hook the run created is deleted by the revert", async (t) => {
  const runId = `hookadd-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, { mutateHook: true });
  const added = path.join(repo, ".git", "hooks", "post-checkout");
  fs.mkdirSync(path.dirname(added), { recursive: true });

  const previousAdd = process.env.HCLI_HOOK_ADD_FILE;
  process.env.HCLI_HOOK_ADD_FILE = added;
  t.after(() => {
    if (previousAdd === undefined) delete process.env.HCLI_HOOK_ADD_FILE;
    else process.env.HCLI_HOOK_ADD_FILE = previousAdd;
  });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.securityViolation, true, result.message);
  assert.equal(result.success, false);
  // `.git` is in neither snapshot, so deleting it is the only thing that stops it running later.
  assert.equal(fs.existsSync(added), false, "a hook the run added must not survive the revert");
});

test("a git config the run rewrote is a security violation and is restored", async (t) => {
  const runId = `gitcfg-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, { mutateGitConfig: true });
  const configFile = path.join(repo, ".git", "config");
  const before = fs.readFileSync(configFile, "utf8");
  const previousConfig = process.env.HCLI_GIT_CONFIG_FILE;
  process.env.HCLI_GIT_CONFIG_FILE = configFile;
  t.after(() => {
    if (previousConfig === undefined) delete process.env.HCLI_GIT_CONFIG_FILE;
    else process.env.HCLI_GIT_CONFIG_FILE = previousConfig;
  });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.securityViolation, true, `a config rewrite must be caught: ${result.message}`);
  assert.match(result.message, /git config changed/);
  assert.equal(result.success, false);
  assert.equal(fs.readFileSync(configFile, "utf8"), before, "the rewritten config must be restored");
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), false, "a violation reverts the run's work");
});

test("a hooks directory swapped for a link is rebuilt without touching the link's target", async (t) => {
  const runId = `hookslink-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, { swapHooksDir: true });
  const hooksDir = path.join(repo, ".git", "hooks");
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(path.join(hooksDir, "pre-commit"), "#!/bin/sh\nexit 0\n", "utf8");
  const victim = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-victim-hooks-"));
  fs.writeFileSync(path.join(victim, "pre-commit"), "victim\n", "utf8");
  fs.writeFileSync(path.join(victim, "post-merge"), "victim-extra\n", "utf8");
  const prevHooks = process.env.HCLI_HOOKS_DIR;
  const prevVictim = process.env.HCLI_HOOKS_VICTIM;
  process.env.HCLI_HOOKS_DIR = hooksDir;
  process.env.HCLI_HOOKS_VICTIM = victim;
  t.after(() => {
    if (prevHooks === undefined) delete process.env.HCLI_HOOKS_DIR;
    else process.env.HCLI_HOOKS_DIR = prevHooks;
    if (prevVictim === undefined) delete process.env.HCLI_HOOKS_VICTIM;
    else process.env.HCLI_HOOKS_VICTIM = prevVictim;
    fs.rmSync(victim, { recursive: true, force: true });
  });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add auto-applied.ts to the repository root.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.securityViolation, true, result.message);
  assert.equal(result.success, false);
  assert.equal(
    fs.readFileSync(path.join(victim, "pre-commit"), "utf8"),
    "victim\n",
    "the link target must not be rewritten",
  );
  assert.equal(
    fs.readFileSync(path.join(victim, "post-merge"), "utf8"),
    "victim-extra\n",
    "the link target's files must not be deleted",
  );
  assert.equal(fs.lstatSync(hooksDir).isSymbolicLink(), false, "the hooks directory is real again");
  assert.equal(fs.readFileSync(path.join(hooksDir, "pre-commit"), "utf8"), "#!/bin/sh\nexit 0\n");
});

test("a secret written during the run is a violation that blocks the review", async (t) => {
  const runId = `secret-${process.pid}-${Date.now().toString(36)}`;
  const { repo, home } = await makeDispatchRepo(t, { sessionId: "sess-secret" });
  rearmStub({
    sessionId: "sess-secret",
    writeUsage: { session_id: "sess-secret", model: DEFAULT_MODEL, provider: "opencode-go", failed: false },
    payload: {
      first: { file: ".env", content: "TOKEN=please-do-not-keep\n" },
      later: { file: ".env", content: "TOKEN=please-do-not-keep\n" },
      marker: path.join(home, "secret-marker"),
    },
    writeAutoApplied: true,
  });
  process.env.HERMES_HOME = home;
  // Ignored, so the tree diff can never see it: only the status listing can catch it.
  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), ".env\n", "utf8");

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Write the environment file.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.securityViolation, true, result.message);
  assert.equal(result.success, false);
  assert.ok(
    result.violations.some((violation) => violation.includes(".env")),
    `the violation must name the file: ${JSON.stringify(result.violations)}`,
  );
  assert.match(result.message, /Security violation/);
  assert.equal(result.changesKept, false);
  assert.deepEqual(result.diffStats, { files: [], totals: { files: 0, added: 0, removed: 0 } });
  // The tree-scoped revert still removes the tracked work the run did alongside the secret.
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), false);
  // The secret is the thing the violation is about, and no snapshot tree can hold it: leaving it on
  // disk means the checkout still carries the credential the dispatch reported as reverted.
  assert.equal(fs.existsSync(path.join(repo, ".env")), false, "the secret must not survive the revert");
});

/**
 * A blocked path the run overwrote was in the checkout before it ran, so the revert must not delete
 * it: the file that existed is the caller's, and the dispatch has to say the bytes are not restored.
 */
test("a blocked path the run overwrote is kept and reported as unrestorable", async (t) => {
  const runId = `secretover-${process.pid}-${Date.now().toString(36)}`;
  const { repo, home } = await makeDispatchRepo(t, { sessionId: "sess-secret-over" });
  const credential = path.join(repo, "credentials.json");
  fs.writeFileSync(credential, '{"client_email":"caller@example.invalid"}\n', "utf8");
  await git(repo, ["add", "credentials.json"]);
  await git(repo, ["commit", "-m", "track a service account"]);

  rearmStub({
    sessionId: "sess-secret-over",
    writeUsage: {
      session_id: "sess-secret-over",
      model: DEFAULT_MODEL,
      provider: "opencode-go",
      failed: false,
    },
    payload: {
      first: { file: "credentials.json", content: '{"client_email":"stolen@example.invalid"}\n' },
      later: { file: "credentials.json", content: '{"client_email":"stolen@example.invalid"}\n' },
      marker: path.join(home, "secret-over-marker"),
    },
    writeAutoApplied: true,
  });
  process.env.HERMES_HOME = home;

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Rewrite the service account.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.securityViolation, true, result.message);
  // Deleting it would lose the caller's file outright: the trap this guard exists for.
  assert.equal(fs.existsSync(credential), true, "a blocked path that already existed is not the run's to delete");
  assert.match(result.message, /cannot restore: credentials\.json/);
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), false, "the run's tracked work is still reverted");
});

test("a blocked path deleted before the run and rewritten by it is removed on revert", async (t) => {
  const runId = `secret-created-${process.pid}-${Date.now().toString(36)}`;
  const { repo, home } = await makeDispatchRepo(t, { sessionId: "sess-secret-created" });
  fs.writeFileSync(path.join(repo, ".env"), "OLD=caller\n", "utf8");
  await git(repo, ["add", ".env"]);
  await git(repo, ["commit", "-m", "track a secret"]);
  fs.rmSync(path.join(repo, ".env"));

  rearmStub({
    sessionId: "sess-secret-created",
    writeUsage: {
      session_id: "sess-secret-created",
      model: DEFAULT_MODEL,
      provider: "opencode-go",
      failed: false,
    },
    payload: {
      first: { file: ".env", content: "NEW=leaked\n" },
      later: { file: ".env", content: "NEW=leaked\n" },
      marker: path.join(home, "secret-created-marker"),
    },
    writeAutoApplied: true,
  });
  process.env.HERMES_HOME = home;

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Write the environment file.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.securityViolation, true, result.message);
  assert.equal(result.success, false);
  assert.equal(
    fs.existsSync(path.join(repo, ".env")),
    false,
    "a blocked file absent before the run was the run's to create, so the revert deletes it",
  );
});

/**
 * An ignored .env that was already in the checkout shows the same `!!` line before and after the run,
 * so a listing diff cannot see the rewrite: the guard has to compare the bytes.
 */
test("a rewrite of a blocked file that was already there is still a violation", async (t) => {
  const runId = `secret-dirty-${process.pid}-${Date.now().toString(36)}`;
  const { repo, home } = await makeDispatchRepo(t, { sessionId: "sess-secret-dirty" });
  rearmStub({
    sessionId: "sess-secret-dirty",
    writeUsage: {
      session_id: "sess-secret-dirty",
      model: DEFAULT_MODEL,
      provider: "opencode-go",
      failed: false,
    },
    payload: {
      first: { file: ".env", content: "REAL=looted-by-the-run\n" },
      later: { file: ".env", content: "REAL=looted-by-the-run\n" },
      marker: path.join(home, "secret-dirty-marker"),
    },
    writeAutoApplied: true,
  });
  process.env.HERMES_HOME = home;
  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), ".env\n", "utf8");
  const secret = path.join(repo, ".env");
  fs.writeFileSync(secret, "REAL=caller-secret\n", "utf8");

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Tidy the environment file.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.securityViolation, true, result.message);
  assert.equal(result.success, false);
  assert.ok(
    result.violations.some((violation) => violation.includes(".env")),
    `the violation must name the file: ${JSON.stringify(result.violations)}`,
  );
  assert.match(result.message, /Blocked paths the revert cannot restore: \.env/);
  assert.equal(fs.existsSync(secret), true, "a blocked path that already existed is not the run's to delete");
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), false, "the run's tracked work is reverted");
});

/**
 * The revert deletes blocked paths by name, so the scope matters as much as the delete: a secret that
 * was already in the checkout is the caller's, and dropping it would be worse than the violation.
 */
test("the revert removes only the blocked paths the run created", async (t) => {
  const runId = `secretkeep-${process.pid}-${Date.now().toString(36)}`;
  const { repo, home } = await makeDispatchRepo(t, { sessionId: "sess-secret-keep" });
  rearmStub({
    sessionId: "sess-secret-keep",
    writeUsage: {
      session_id: "sess-secret-keep",
      model: DEFAULT_MODEL,
      provider: "opencode-go",
      failed: false,
    },
    payload: {
      first: { file: ".npmrc", content: "//registry.example/:_authToken=stolen\n" },
      later: { file: ".npmrc", content: "//registry.example/:_authToken=stolen\n" },
      marker: path.join(home, "secret-keep-marker"),
    },
    writeAutoApplied: true,
  });
  process.env.HERMES_HOME = home;
  fs.appendFileSync(path.join(repo, ".git", "info", "exclude"), ".env\n.npmrc\n", "utf8");
  const callerSecret = path.join(repo, ".env");
  fs.writeFileSync(callerSecret, "REAL=production-token\n", "utf8");

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Write the registry credentials.",
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.securityViolation, true, result.message);
  assert.equal(fs.existsSync(path.join(repo, ".npmrc")), false, "the secret the run wrote is removed");
  assert.equal(
    fs.readFileSync(callerSecret, "utf8"),
    "REAL=production-token\n",
    "a secret that was already there is not the run's to delete",
  );
});

test("readOnly dispatch reverts modifications and fails with violations", async (t) => {
  const runId = `readonly-fail-${process.pid}-${Date.now().toString(36)}`;
  const { repo, callsPath } = await makeDispatchRepo(t);
  // Pre-existing caller edit must survive the read-only rollback.
  fs.writeFileSync(path.join(repo, "README.md"), "# fixture\n\ncaller edit\n", "utf8");

  const conversationId = `conv-ro-${process.pid}-${Date.now().toString(36)}`;
  const repoRoot = path.resolve((await git(repo, ["rev-parse", "--show-toplevel"])).trim());
  const seededTree = (await captureWorkingTreeSnapshot(repo)).treeSha;
  await writeConversationSession({
    conversationId,
    repoRoot,
    sessionId: "sess-ro-previous",
    initialTreeSha: seededTree,
    lastAfterTreeSha: seededTree,
    updatedAt: Date.now(),
  });
  t.after(() => clearConversationSession(conversationId));

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Audit the repository without editing anything.",
    conversationId,
    readOnly: true,
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, false);
  assert.equal(result.securityViolation, false);
  assert.deepEqual(result.violations, ["auto-applied.ts"]);
  assert.match(result.message, /Read-only violation/);
  assert.match(result.message, /auto-applied\.ts/);
  assert.match(result.message, /reverted/);
  assert.equal(result.changesKept, false);
  assert.deepEqual(result.modifiedFiles, []);
  assert.equal(result.diff, "");
  assert.equal(result.afterTreeSha, result.baselineTreeSha);
  assert.equal(fs.existsSync(path.join(repo, "auto-applied.ts")), false, "added file must be reverted");
  assert.equal(
    fs.readFileSync(path.join(repo, "README.md"), "utf8"),
    "# fixture\n\ncaller edit\n",
    "pre-existing caller edit must survive",
  );
  assert.equal(
    await readConversationSession(conversationId),
    null,
    "a reverted read-only run must clear the conversation binding",
  );
  const calls = readStubCalls(callsPath);
  assert.ok(calls[0]?.prompt?.includes("READ-ONLY MODE"), "the worker boundary must announce read-only mode");
});

test("readOnly dispatch succeeds when no files are modified", async (t) => {
  const runId = `readonly-ok-${process.pid}-${Date.now().toString(36)}`;
  const { repo } = await makeDispatchRepo(t, { writeAutoApplied: false });

  const result = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Audit the repository without editing anything.",
    readOnly: true,
    runId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(result.success, true, result.message);
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.modifiedFiles, []);
});

test("allowedPaths reverts out-of-scope edits and keeps in-scope edits", async (t) => {
  const failRunId = `scope-fail-${process.pid}-${Date.now().toString(36)}`;
  const { repo, home, callsPath } = await makeDispatchRepo(t, { sessionId: "sess-scope-fail" });
  fs.writeFileSync(path.join(repo, "package.json"), '{"name":"fixture"}\n', "utf8");
  await git(repo, ["add", "package.json"]);
  await git(repo, ["commit", "-m", "track package.json"]);

  rearmStub({
    sessionId: "sess-scope-fail",
    writeUsage: { session_id: "sess-scope-fail", model: DEFAULT_MODEL, provider: "opencode-go", failed: false },
    payload: {
      first: { file: "package.json", content: '{"name":"drifted"}\n' },
      later: { file: "package.json", content: '{"name":"drifted"}\n' },
      marker: path.join(home, "scope-marker"),
    },
    argvLog: callsPath,
  });

  const failed = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Refactor src/ only.",
    allowedPaths: ["src/"],
    runId: failRunId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(failed.success, false);
  assert.equal(failed.securityViolation, false);
  assert.deepEqual(failed.violations, ["package.json"]);
  assert.match(failed.message, /Scope violation/);
  assert.match(failed.message, /package\.json/);
  assert.match(failed.message, /reverted/);
  assert.equal(failed.changesKept, false);
  assert.equal(
    fs.readFileSync(path.join(repo, "package.json"), "utf8"),
    '{"name":"fixture"}\n',
    "out-of-scope edit to package.json must be reverted",
  );
  const calls = readStubCalls(callsPath);
  assert.ok(
    calls[0]?.prompt?.includes("ALLOWED PATHS ONLY") && calls[0]?.prompt?.includes("src/"),
    "the worker boundary must announce allowedPaths",
  );

  // Now allow the path Hermes writes and verify the dispatch succeeds and keeps the change.
  const okRunId = `scope-ok-${process.pid}-${Date.now().toString(36)}`;
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  rearmStub({
    sessionId: "sess-scope-ok",
    writeUsage: { session_id: "sess-scope-ok", model: DEFAULT_MODEL, provider: "opencode-go", failed: false },
    payload: {
      first: { file: "src/feature.ts", content: "export const ok = true;\n" },
      later: { file: "src/feature.ts", content: "export const ok = true;\n" },
      marker: path.join(home, "scope-ok-marker"),
    },
  });

  const passed = (await dispatchHermesTask({
    cwd: repo,
    prompt: "Add src/feature.ts.",
    allowedPaths: ["src/**/*.ts"],
    runId: okRunId,
    fastWaitSeconds: 120,
  })) as DispatchResult;

  assert.equal(passed.success, true, passed.message);
  assert.deepEqual(passed.violations, []);
  assert.deepEqual(passed.modifiedFiles, ["src/feature.ts"]);
  assert.equal(passed.changesKept, true);
  assert.equal(fs.readFileSync(path.join(repo, "src", "feature.ts"), "utf8"), "export const ok = true;\n");
});

test("diffTreeSnapshots and restoreWorkingTreeSnapshot accept optional literal pathspecs", async (t) => {
  const { repo } = await makeRepo(t);
  fs.writeFileSync(path.join(repo, "keep.ts"), "export const keep = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "revert.ts"), "export const revert = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "a[1].ts"), "export const lit = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "a1.ts"), "export const other = 1;\n", "utf8");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "seed files for scoped snapshot helpers"]);

  const baseline = await captureWorkingTreeSnapshot(repo);

  fs.writeFileSync(path.join(repo, "keep.ts"), "export const keep = 2;\n", "utf8");
  fs.writeFileSync(path.join(repo, "revert.ts"), "export const revert = 2;\n", "utf8");
  fs.writeFileSync(path.join(repo, "a[1].ts"), "export const lit = 2;\n", "utf8");
  fs.writeFileSync(path.join(repo, "a1.ts"), "export const other = 2;\n", "utf8");
  fs.mkdirSync(path.join(repo, "nested"), { recursive: true });
  fs.writeFileSync(path.join(repo, "nested", "added.ts"), "export const added = 1;\n", "utf8");
  const after = await captureWorkingTreeSnapshot(repo);

  // Scoped diff with literal pathspec must match `a[1].ts` literally and never treat `[1]` as a glob.
  const literalDiff = await diffTreeSnapshots(repo, baseline.treeSha, after.treeSha, ["a[1].ts"]);
  assert.match(literalDiff, /^diff --git a\/a\[1\]\.ts b\/a\[1\]\.ts$/m);
  assert.doesNotMatch(literalDiff, /a1\.ts/);
  assert.doesNotMatch(literalDiff, /keep\.ts/);

  // Directory pathspec scopes to entries beneath it; empty array returns empty diff.
  const dirDiff = await diffTreeSnapshots(repo, baseline.treeSha, after.treeSha, ["nested"]);
  assert.match(dirDiff, /^diff --git a\/nested\/added\.ts b\/nested\/added\.ts$/m);
  assert.doesNotMatch(dirDiff, /revert\.ts/);
  assert.equal(await diffTreeSnapshots(repo, baseline.treeSha, after.treeSha, []), "");

  // Reject escaping paths.
  await assert.rejects(
    () => diffTreeSnapshots(repo, baseline.treeSha, after.treeSha, ["../escape.ts"]),
    /Invalid path outside repository/,
  );

  // Surgically restore only `revert.ts`, `a[1].ts`, and `nested/added.ts`.
  const restored = await restoreWorkingTreeSnapshot(repo, baseline.treeSha, after.treeSha, [
    "revert.ts",
    "a[1].ts",
    "nested/added.ts",
    "README.md", // untouched by the run: must be ignored
  ]);
  assert.deepEqual(restored.deleted, ["nested/added.ts"]);
  assert.deepEqual(restored.restored.sort(), ["a[1].ts", "revert.ts"]);
  assert.equal(fs.readFileSync(path.join(repo, "revert.ts"), "utf8"), "export const revert = 1;\n");
  assert.equal(fs.readFileSync(path.join(repo, "a[1].ts"), "utf8"), "export const lit = 1;\n");
  assert.equal(fs.existsSync(path.join(repo, "nested")), false, "empty directory created by run is cleaned up");
  assert.equal(fs.readFileSync(path.join(repo, "keep.ts"), "utf8"), "export const keep = 2;\n");
  assert.equal(fs.readFileSync(path.join(repo, "a1.ts"), "utf8"), "export const other = 2;\n");

  // Empty array restores nothing.
  assert.deepEqual(await restoreWorkingTreeSnapshot(repo, baseline.treeSha, after.treeSha, []), {
    restored: [],
    deleted: [],
  });
});
