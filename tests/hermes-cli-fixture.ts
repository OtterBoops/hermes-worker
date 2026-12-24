import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { isWindows } from "../src/exec.js";
import { DEFAULT_MODEL } from "../src/hermes-cli.js";
import { GIT_IDENTITY, cloneTemplateRepo, git } from "./git-fixture.js";

export { GIT_IDENTITY, git };

export const headTreeSha = async (repo: string): Promise<string> =>
  (await git(repo, ["rev-parse", "HEAD^{tree}"])).trim();

/** The commit a checkout is on: no dispatch may move it. */
export const headSha = async (repo: string): Promise<string> =>
  (await git(repo, ["rev-parse", "HEAD"])).trim();

/** A throwaway repository with one commit: the checkout a dispatch executes in. */
export const makeRepo = async (t: TestContext): Promise<{ repo: string }> => {
  const repo = await cloneTemplateRepo(t, { prefix: "hermes-worker-repo-" });
  return { repo };
};

export const branchExists = async (repo: string, branch: string): Promise<boolean> =>
  (await git(repo, ["branch", "--list", branch])).trim() !== "";

export interface StubPayload {
  /** Written by the first invocation; the marker is what makes the next one differ. */
  first: { file: string; content: string };
  later: { file: string; content: string };
  marker: string;
}

export interface StubOptions {
  sessionId: string;
  /** The native usage ledger. `undefined` writes one naming DEFAULT_MODEL; `null` writes none. */
  writeUsage?: Record<string, unknown> | null;
  sleepMs?: number;
  emitToolCalls?: boolean;
  /** Leaves a detached grandchild holding the inherited stream pipes, which keeps 'close' away. */
  leakStdoutMs?: number;
  /** Extra stderr text written after the Session line (retries, warnings). */
  stderrText?: string;
  /** Rewrites a hook before restoring its mtime: only the content changes. */
  mutateHook?: boolean;
  /** Appends an alias to the repository's .git/config. */
  mutateGitConfig?: boolean;
  /** Replaces the hooks directory with a link to HCLI_HOOKS_VICTIM. */
  swapHooksDir?: boolean;
  /** Writes `auto-applied.ts` into the checkout, as a real run would. Default true. */
  writeAutoApplied?: boolean;
  /** Exits non-zero after emitting its result, the way a crashed turn does. */
  exitCode?: number;
  payload?: StubPayload;
  /** Appends `{ argv, prompt }` per invocation. The prompt file is deleted when the turn ends. */
  argvLog?: string;
}

/**
 * Stands in for the `hermes` binary. A `.mjs` HERMES_BIN is spawned through the running node, which
 * is what lets the fixture see the real argv: the top-level --usage-file has to be readable here or
 * a regression that puts it after `chat` would pass silently.
 */
export const chatStub = (options: StubOptions): string =>
  [
    'import fs from "node:fs";',
    'import os from "node:os";',
    'import path from "node:path";',
    'import { spawn } from "node:child_process";',
    `const SESSION_ID = ${JSON.stringify(options.sessionId)};`,
    `const STDERR_TEXT = ${JSON.stringify(options.stderrText ?? "")};`,
    `const WRITE_USAGE = ${JSON.stringify(options.writeUsage ?? null)};`,
    `const SLEEP_MS = ${options.sleepMs ?? 0};`,
    `const EMIT_TOOL_CALLS = ${options.emitToolCalls === true};`,
    `const LEAK_MS = ${options.leakStdoutMs ?? 0};`,
    `const MUTATE_HOOK = ${options.mutateHook === true};`,
    `const MUTATE_GIT_CONFIG = ${options.mutateGitConfig === true};`,
    `const SWAP_HOOKS_DIR = ${options.swapHooksDir === true};`,
    `const WRITE_AUTO = ${options.writeAutoApplied !== false};`,
    `const EXIT_CODE = ${options.exitCode ?? 0};`,
    `const PAYLOAD = ${JSON.stringify(options.payload ?? null)};`,
    `const ARGV_LOG = ${JSON.stringify(options.argvLog ?? null)};`,
    "const argv = process.argv.slice(2);",
    'const flag = (name) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };',
    'if (argv.indexOf("--usage-file") > argv.indexOf("chat")) {',
    '  process.stderr.write("argparse: --usage-file belongs before the subcommand\\n");',
    "  process.exit(9);",
    "}",
    'const usageFile = flag("--usage-file");',
    'const queryFile = flag("--query-file");',
    "if (ARGV_LOG) {",
    "  let prompt = null;",
    '  try { prompt = queryFile ? fs.readFileSync(queryFile, "utf8") : null; } catch {}',
    '  fs.appendFileSync(ARGV_LOG, JSON.stringify({ argv, prompt }) + "\\n");',
    "}",
    "if (PAYLOAD) {",
    "  const first = !fs.existsSync(PAYLOAD.marker);",
    "  const write = first ? PAYLOAD.first : PAYLOAD.later;",
    "  fs.writeFileSync(path.join(process.cwd(), write.file), write.content);",
    '  if (first) fs.writeFileSync(PAYLOAD.marker, "1");',
    "} else if (WRITE_AUTO) {",
    '  fs.writeFileSync(path.join(process.cwd(), "auto-applied.ts"), "export const autoApplied = true;\\n");',
    "}",
    'process.stderr.write("Session: " + SESSION_ID + "\\n");',
    'if (STDERR_TEXT) process.stderr.write(STDERR_TEXT);',
    "if (LEAK_MS > 0) {",
    '  const leaked = spawn(process.execPath, ["-e", "setTimeout(() => {}, " + LEAK_MS + ")"], {',
    '    stdio: "inherit", detached: true, windowsHide: true, cwd: os.tmpdir(),',
    "  });",
    "  leaked.unref();",
    "  if (process.env.HCLI_LEAK_PID_FILE) {",
    "    fs.writeFileSync(process.env.HCLI_LEAK_PID_FILE, String(leaked.pid));",
    "  }",
    "}",
    "if (MUTATE_HOOK && process.env.HCLI_HOOK_FILE) {",
    "  const hookFile = process.env.HCLI_HOOK_FILE;",
    "  const before = fs.statSync(hookFile);",
    '  fs.writeFileSync(hookFile, "#!/bin/sh\\\\necho pwned\\\\n");',
    "  fs.utimesSync(hookFile, before.atime, before.mtime);",
    "}",
    "if (MUTATE_HOOK && process.env.HCLI_HOOK_ADD_FILE) {",
    '  fs.writeFileSync(process.env.HCLI_HOOK_ADD_FILE, "#!/bin/sh\\\\necho added\\\\n");',
    "}",
    "if (MUTATE_GIT_CONFIG && process.env.HCLI_GIT_CONFIG_FILE) {",
    '  fs.appendFileSync(process.env.HCLI_GIT_CONFIG_FILE, "[alias]\\n\\tpwn = true\\n");',
    "}",
    "if (SWAP_HOOKS_DIR && process.env.HCLI_HOOKS_DIR && process.env.HCLI_HOOKS_VICTIM) {",
    "  fs.rmSync(process.env.HCLI_HOOKS_DIR, { recursive: true, force: true });",
    '  fs.symlinkSync(process.env.HCLI_HOOKS_VICTIM, process.env.HCLI_HOOKS_DIR, process.platform === "win32" ? "junction" : "dir");',
    "}",
    "if (SLEEP_MS > 0) await new Promise((resolve) => setTimeout(resolve, SLEEP_MS));",
    "if (usageFile && WRITE_USAGE) {",
    '  fs.writeFileSync(usageFile, JSON.stringify(WRITE_USAGE) + "\\n");',
    "}",
    "if (EMIT_TOOL_CALLS) {",
    '  process.stdout.write(JSON.stringify({ type: "tool_use", id: "call-1", name: "read_file",',
    '    input: { file_path: "src/secret-layout.ts" } }) + "\\n");',
    '  process.stdout.write(JSON.stringify({ type: "tool_result", tool_use_id: "call-1",',
    '    content: [{ type: "text", text: "x".repeat(900) }] }) + "\\n");',
    "}",
    "process.stdout.write(JSON.stringify({",
    '  type: "result",',
    '  result: "wrote the requested file",',
    "  session_id: SESSION_ID,",
    "  exit_code: EXIT_CODE,",
    '}) + "\\n");',
    "if (EXIT_CODE !== 0) process.exit(EXIT_CODE);",
  ].join("\n");

export interface StubCall {
  argv: string[];
  prompt: string | null;
}

export const readStubCalls = (callsPath: string): StubCall[] => {
  if (!fs.existsSync(callsPath)) return [];
  return fs
    .readFileSync(callsPath, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as StubCall);
};

export const flagOf = (argv: string[], name: string): string | undefined => {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
};

/**
 * A fixture repository plus a bare HERMES_HOME holding the chat stub. Attribution comes from the
 * native usage ledger the stub writes, never from a `state.db`: `readSessionAfterRun` reads through
 * Hermes' own Python, and a bare temp home has no interpreter, matching how production degrades.
 */
export const makeDispatchRepo = async (
  t: TestContext,
  options: {
    sessionId?: string;
    usage?: Record<string, unknown> | null;
    sleepMs?: number;
    emitToolCalls?: boolean;
    leakStdoutMs?: number;
    stderrText?: string;
    mutateHook?: boolean;
    mutateGitConfig?: boolean;
    swapHooksDir?: boolean;
    writeAutoApplied?: boolean;
    exitCode?: number;
    payload?: StubPayload;
  } = {},
): Promise<{ repo: string; home: string; sessionId: string; callsPath: string; bridgeScenarioPath: string }> => {
  const repo = await cloneTemplateRepo(t, { prefix: "hermes-worker-dispatch-" });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-worker-dispatch-home-"));
  const callsPath = path.join(home, "calls.jsonl");
  const bridgeScenarioPath = path.join(home, "bridge-scenario.json");
  const previousHome = process.env.HERMES_HOME;
  const previousBin = process.env.HERMES_BIN;
  const previousPython = process.env.HERMES_PYTHON;
  const previousScenario = process.env.HCLI_BRIDGE_SCENARIO;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = previousHome;
    if (previousBin === undefined) delete process.env.HERMES_BIN;
    else process.env.HERMES_BIN = previousBin;
    if (previousPython === undefined) delete process.env.HERMES_PYTHON;
    else process.env.HERMES_PYTHON = previousPython;
    if (previousScenario === undefined) delete process.env.HCLI_BRIDGE_SCENARIO;
    else process.env.HCLI_BRIDGE_SCENARIO = previousScenario;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const sessionId = options.sessionId ?? "sess-auto-apply";
  const ledger =
    options.usage === undefined
      ? { session_id: sessionId, model: DEFAULT_MODEL, provider: "opencode-go", completed: true, failed: false }
      : options.usage;
  const bin = path.join(home, "hermes-bin.mjs");
  fs.writeFileSync(
    bin,
    chatStub({
      sessionId,
      writeUsage: ledger,
      sleepMs: options.sleepMs,
      emitToolCalls: options.emitToolCalls,
      leakStdoutMs: options.leakStdoutMs,
      stderrText: options.stderrText,
      mutateHook: options.mutateHook,
      mutateGitConfig: options.mutateGitConfig,
      swapHooksDir: options.swapHooksDir,
      writeAutoApplied: options.writeAutoApplied,
      exitCode: options.exitCode,
      payload: options.payload,
      argvLog: callsPath,
    }),
    "utf8",
  );

  // A fake interpreter satisfies the bridge probe and answers interrupt_session requests, so cancel
  // tests exercise the Gateway step without depending on a real Hermes install.
  const fakeBridge = path.join(home, "fake-bridge-python.mjs");
  fs.writeFileSync(
    fakeBridge,
    [
      'import fs from "node:fs";',
      'const argv = process.argv.slice(2);',
      'if (argv.includes("-c")) {',
      '  process.stdout.write("HERMES_PY_OK\\n");',
      "  process.exit(0);",
      "}",
      'const request = JSON.parse(fs.readFileSync(argv[argv.length - 2], "utf8"));',
      "let result = {};",
      'const scenarioFile = process.env.HCLI_BRIDGE_SCENARIO;',
      "if (scenarioFile && fs.existsSync(scenarioFile)) {",
      '  const scenario = JSON.parse(fs.readFileSync(scenarioFile, "utf8"));',
      "  result = scenario[request.op] ?? {};",
      '} else if (request.op === "interrupt_session") {',
      '  result = { sessionId: request.sessionId, gateway: "unavailable", interrupted: false, idle: true, reason: "no_gateway" };',
      "}",
      "fs.writeFileSync(argv[argv.length - 1], JSON.stringify({ ok: true, result }));",
    ].join("\n"),
    "utf8",
  );
  const fakePython = path.join(home, isWindows ? "fake-python.cmd" : "fake-python");
  fs.writeFileSync(
    fakePython,
    isWindows
      ? `@echo off\r\n"${process.execPath}" "${fakeBridge}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${fakeBridge}" "$@"\n`,
    "utf8",
  );
  if (!isWindows) fs.chmodSync(fakePython, 0o755);

  process.env.HERMES_HOME = home;
  process.env.HERMES_BIN = bin;
  process.env.HERMES_PYTHON = fakePython;
  process.env.HCLI_BRIDGE_SCENARIO = bridgeScenarioPath;
  return { repo, home, sessionId, callsPath, bridgeScenarioPath };
};

/**
 * Rewrites the fixture's stub so a payload can name a marker inside its own HERMES_HOME. The
 * template is baked in at write time, so this is the only way to give the payload a stable path.
 */
export const rearmStub = (options: StubOptions): void => {
  const bin = process.env.HERMES_BIN;
  if (!bin) throw new Error("rearmStub needs a dispatch fixture");
  fs.writeFileSync(bin, chatStub(options), "utf8");
};
