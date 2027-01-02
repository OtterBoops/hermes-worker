import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isWindows, run } from "../src/exec.js";
import {
  cachedInterpreterIsUsable,
  hermesCommand,
  hermesExe,
  pythonCandidates,
  readHermesEnv,
  resolveHermesPython,
} from "../src/hermes-paths.js";

/** HERMES_HOME, HERMES_BIN and HERMES_PYTHON are this module's only mutable inputs. */
const withHome = (t: TestContext): string => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-paths-"));
  const previous = {
    home: process.env.HERMES_HOME,
    bin: process.env.HERMES_BIN,
    python: process.env.HERMES_PYTHON,
  };
  process.env.HERMES_HOME = home;
  delete process.env.HERMES_BIN;
  delete process.env.HERMES_PYTHON;
  t.after(() => {
    if (previous.home === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = previous.home;
    if (previous.bin === undefined) delete process.env.HERMES_BIN;
    else process.env.HERMES_BIN = previous.bin;
    if (previous.python === undefined) delete process.env.HERMES_PYTHON;
    else process.env.HERMES_PYTHON = previous.python;
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
};

test("readHermesEnv strips only a matched quote pair", (t) => {
  const home = withHome(t);
  fs.writeFileSync(
    path.join(home, ".env"),
    [
      "# hermes auth writes plain KEY=value lines",
      "OTHER=1",
      "OPENCODE_GO_API_KEY=oc_sk_plain",
      'QUOTED_DOUBLE="oc_sk_double"',
      "QUOTED_SINGLE='oc_sk_single'",
      "TRAILING_QUOTE=oc_sk_tail'",
      'UNTERMINATED="oc_sk_open',
      "EMPTY=",
    ].join("\n"),
    "utf8",
  );

  assert.equal(readHermesEnv("OPENCODE_GO_API_KEY"), "oc_sk_plain");
  assert.equal(readHermesEnv("QUOTED_DOUBLE"), "oc_sk_double");
  assert.equal(readHermesEnv("QUOTED_SINGLE"), "oc_sk_single");
  // A quote that has no partner is part of the value: stripping it would corrupt the key.
  assert.equal(readHermesEnv("TRAILING_QUOTE"), "oc_sk_tail'");
  assert.equal(readHermesEnv("UNTERMINATED"), '"oc_sk_open');
  assert.equal(readHermesEnv("EMPTY"), null);
  assert.equal(readHermesEnv("ABSENT"), null);
});

test("readHermesEnv returns null when there is no .env", (t) => {
  withHome(t);
  assert.equal(readHermesEnv("OPENCODE_GO_API_KEY"), null);
});

test("readHermesEnv accepts an optional export prefix", (t) => {
  const home = withHome(t);
  fs.writeFileSync(
    path.join(home, ".env"),
    [
      "export EXPORTED_KEY=oc_sk_exported",
      'export   SPACED_KEY="oc_sk_spaced"',
      "export=1",
      "PLAIN_KEY=oc_sk_plain",
    ].join("\n"),
    "utf8",
  );

  assert.equal(readHermesEnv("EXPORTED_KEY"), "oc_sk_exported");
  assert.equal(readHermesEnv("SPACED_KEY"), "oc_sk_spaced");
  // A key literally named `export` must survive: only `export` plus whitespace is a prefix.
  assert.equal(readHermesEnv("export"), "1");
  assert.equal(readHermesEnv("PLAIN_KEY"), "oc_sk_plain");
});

test("readHermesEnv lets later assignments override earlier ones", (t) => {
  const home = withHome(t);
  fs.writeFileSync(
    path.join(home, ".env"),
    [
      "OPENCODE_GO_API_KEY=old-key",
      "OPENCODE_GO_API_KEY=new-key",
      "CLEARED_KEY=initial",
      "CLEARED_KEY=",
      "QUOTED_OVERRIDE=first",
      'export QUOTED_OVERRIDE="second"',
      "COMMENTED_AFTER=kept",
      "# COMMENTED_AFTER=ignored",
    ].join("\n"),
    "utf8",
  );

  assert.equal(readHermesEnv("OPENCODE_GO_API_KEY"), "new-key");
  assert.equal(readHermesEnv("CLEARED_KEY"), null);
  assert.equal(readHermesEnv("QUOTED_OVERRIDE"), "second");
  assert.equal(readHermesEnv("COMMENTED_AFTER"), "kept");
});

test("cachedInterpreterIsUsable trusts a bare command and re-checks an absolute path", (t) => {
  const home = withHome(t);
  const present = path.join(home, "python3");
  fs.writeFileSync(present, "", "utf8");
  const missing = path.join(home, "gone", "python3");

  assert.equal(cachedInterpreterIsUsable("python3"), true);
  assert.equal(cachedInterpreterIsUsable("py"), true);
  assert.equal(cachedInterpreterIsUsable(present), true);
  assert.equal(cachedInterpreterIsUsable(missing), false);
  // A relative path with a separator is still not statable as a command, so it is trusted.
  assert.equal(cachedInterpreterIsUsable("venv/bin/python3"), true);
});

test("hermesCommand runs a script-shaped HERMES_BIN through node", (t) => {
  const home = withHome(t);
  const bin = path.join(home, "hermes-entry.js");
  fs.writeFileSync(bin, "", "utf8");
  process.env.HERMES_BIN = bin;

  // Windows cannot exec a .js entrypoint, so the running node is the interpreter.
  assert.deepEqual(hermesCommand(), { file: process.execPath, prefixArgs: [bin] });
});

test("hermesCommand spawns a native bin as itself", (t) => {
  const home = withHome(t);
  const bin = path.join(home, "hermes.exe");
  fs.writeFileSync(bin, "", "utf8");
  process.env.HERMES_BIN = bin;

  assert.deepEqual(hermesCommand(), { file: bin, prefixArgs: [] });
  assert.deepEqual(hermesCommand(), { file: hermesExe(), prefixArgs: [] });
});

test("hermesCommand hands a .cmd wrapper to cross-spawn, with spaced paths and args intact", async (t) => {
  if (!isWindows) return;
  const home = withHome(t);
  // A space in the path and one in an argument used to split a hand-built cmd /c line.
  const dir = path.join(home, "hermes bin");
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, "hermes wrapper.cmd");
  fs.writeFileSync(bin, "@echo off\r\necho RAN=[%*]\r\nexit /b 0\r\n", "utf8");
  process.env.HERMES_BIN = bin;

  const command = hermesCommand();
  assert.deepEqual(command, { file: bin, prefixArgs: [] });

  const result = await run(command.file, [...command.prefixArgs, "project", "create", "My Project"], {
    timeoutMs: 30_000,
  });
  assert.equal(result.code, 0, `the wrapper must run: ${result.error ?? result.stderr}`);
  assert.match(result.stdout, /RAN=\[.*project.*create.*"My Project"\]/);
});

test("pythonCandidates prefers HERMES_PYTHON, then a venv interpreter, then the store", (t) => {
  const home = withHome(t);
  const venv = path.join(
    home,
    "installs",
    "install-a",
    "environments",
    "env-a",
    "venv",
    isWindows ? "Scripts" : "bin",
    isWindows ? "python.exe" : "python3",
  );
  const store = path.join(
    home,
    "tools",
    "python-3.12",
    isWindows ? "python.exe" : path.join("bin", "python3"),
  );
  fs.mkdirSync(path.dirname(venv), { recursive: true });
  fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.writeFileSync(venv, "", "utf8");
  fs.writeFileSync(store, "", "utf8");

  const candidates = pythonCandidates();
  assert.deepEqual(candidates, [venv, store], "the venv carries the wheels, so it comes first");

  const explicit = path.join(home, "python-custom.exe");
  process.env.HERMES_PYTHON = explicit;
  assert.deepEqual(pythonCandidates(), [explicit, venv, store]);
});

test("a failed interpreter probe is not memoised as a failure", async (t) => {
  const home = withHome(t);
  await assert.rejects(resolveHermesPython(), /No Hermes Python interpreter/);

  // A retry sees the current environment: the earlier rejection was never cached.
  const missing = path.join(home, "nope-python.exe");
  process.env.HERMES_PYTHON = missing;
  await assert.rejects(resolveHermesPython(), /nope-python\.exe/);
});


test("readHermesEnv strips inline comments without losing literal hashes", (t) => {
  const home = withHome(t);
  fs.writeFileSync(path.join(home, ".env"), [
    'DOUBLE="key # inside" # rotated',
    "SINGLE='key # inside' # rotated",
    "PLAIN=key#part # rotated",
    "HASH=key#part",
    "EMPTY= # comment",
  ].join("\n"));
  assert.equal(readHermesEnv("DOUBLE"), "key # inside");
  assert.equal(readHermesEnv("SINGLE"), "key # inside");
  assert.equal(readHermesEnv("PLAIN"), "key#part");
  assert.equal(readHermesEnv("HASH"), "key#part");
  assert.equal(readHermesEnv("EMPTY"), null);
});
