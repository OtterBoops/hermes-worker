import { spawn, type ChildProcess } from "node:child_process";
import crossSpawn from "cross-spawn";

export const isWindows = process.platform === "win32";

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** True when output hit the 16MB cap or settled via the post-exit grace timer before pipes ended. */
  truncated?: boolean;
  error?: string;
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** The spawned child's pid, for a caller that has to be able to kill it from another call. */
  onSpawn?: (pid: number) => void;
}

/** 16MB per stream: a runaway command must not be able to exhaust the host's memory. */
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const TRUNCATION_MARKER = "[output truncated at 16MB]";
/** Exported so a second spawn wrapper settles on the same 'exit'-plus-grace budget. */
export const EXIT_GRACE_MS = 200;
/** Exported so a second spawn wrapper still settles when its kill reaches nothing. */
export const KILL_FALLBACK_MS = 500;

interface Capture {
  text: string;
  bytes: number;
  truncated: boolean;
}

const newCapture = (): Capture => ({ text: "", bytes: 0, truncated: false });

/** The budget counts bytes, so a cut has to land on a codepoint boundary or it fabricates a U+FFFD. */
const decodePrefix = (chunk: string, room: number): string => {
  const bytes = Buffer.from(chunk, "utf8");
  if (bytes.length <= room) return chunk;
  let end = room;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
};

const append = (capture: Capture, chunk: string): void => {
  if (capture.truncated) return;
  const chunkBytes = Buffer.byteLength(chunk, "utf8");
  if (capture.bytes + chunkBytes <= MAX_BUFFER_BYTES) {
    capture.text += chunk;
    capture.bytes += chunkBytes;
    return;
  }
  const kept = decodePrefix(chunk, MAX_BUFFER_BYTES - capture.bytes);
  capture.text += kept;
  capture.bytes += Buffer.byteLength(kept, "utf8");
  capture.truncated = true;
  const marker = `\n${TRUNCATION_MARKER}`;
  capture.text += marker;
  capture.bytes += Buffer.byteLength(marker, "utf8");
};

/**
 * `taskkill /T` is the only kill that reaches a detached grandchild tree on Windows. Exported on its
 * own because a run's child can outlive the handle that spawned it: cancelling only has the pid.
 */
export const killProcessTree = (pid: number | null | undefined): void => {
  if (typeof pid !== "number" || !Number.isFinite(pid) || pid <= 0) return;
  if (isWindows) {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        detached: true,
      });
      // A host with no taskkill on PATH must still lose the child: the error is never a success.
      killer.on("error", () => {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already gone
        }
      });
      killer.unref();
      return;
    } catch {
      // fall through to the direct kill
    }
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
};

const killTree = (child: ChildProcess, pid: number | undefined): void => {
  if (pid !== undefined) {
    killProcessTree(pid);
    return;
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // already gone
  }
};

/**
 * Run a command to completion. Never throws on a non-zero exit: the caller decides what a
 * failure means. `windowsHide` keeps the console window from flashing on every git/python call.
 * Settles on 'close', or on 'exit' after a quiet grace window (reset on pipe data), because a
 * surviving detached grandchild that inherited the pipes keeps 'close' from ever firing.
 */
export const run = (
  file: string,
  args: string[],
  options: RunOptions = {},
): Promise<RunResult> =>
  new Promise((resolve) => {
    const stdout = newCapture();
    const stderr = newCapture();
    let timedOut = false;
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;
    let graceTimer: NodeJS.Timeout | null = null;
    let graceImmediate: NodeJS.Immediate | null = null;
    let fallbackTimer: NodeJS.Timeout | null = null;

    const child = crossSpawn(file, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    if (typeof child.pid === "number") {
      try {
        options.onSpawn?.(child.pid);
      } catch {
        // A caller's bookkeeping must never take the command down with it.
      }
    }

    const clearGrace = (): void => {
      if (graceTimer) clearTimeout(graceTimer);
      if (graceImmediate) clearImmediate(graceImmediate);
      graceTimer = graceImmediate = null;
    };

    const settle = (code: number | null, error?: string, fromGrace = false): void => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      clearGrace();
      if (fallbackTimer) clearTimeout(fallbackTimer);
      timeoutTimer = fallbackTimer = null;
      const truncated =
        stdout.truncated ||
        stderr.truncated ||
        (fromGrace && Boolean((child.stdout && !child.stdout.readableEnded) || (child.stderr && !child.stderr.readableEnded)));
      // A detached grandchild that inherited the pipes keeps them open after this child is gone:
      // dropping our ends is what lets the caller's process exit.
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({
        code,
        stdout: stdout.text,
        stderr: stderr.text,
        timedOut,
        ...(truncated ? { truncated: true } : {}),
        ...(error === undefined ? {} : { error }),
      });
    };

    const armExitGrace = (): void => {
      if (settled || !exited) return;
      clearGrace();
      graceTimer = setTimeout(() => {
        graceTimer = null;
        // Defer settling past the I/O poll phase so data already buffered in the pipe
        // (for instance after an event-loop stall longer than EXIT_GRACE_MS) is read first.
        graceImmediate = setImmediate(() => {
          graceImmediate = null;
          settle(exitCode, undefined, true);
        });
      }, EXIT_GRACE_MS);
    };

    const onData =
      (capture: Capture) =>
      (chunk: string): void => {
        append(capture, chunk);
        armExitGrace();
      };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", onData(stdout));
    child.stderr?.on("data", onData(stderr));

    if (options.timeoutMs) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        killTree(child, child.pid);
        fallbackTimer = setTimeout(() => settle(exitCode), KILL_FALLBACK_MS);
      }, options.timeoutMs);
    }

    child.on("error", (error: Error) => settle(null, error.message));
    child.on("exit", (code: number | null) => {
      exitCode = code;
      exited = true;
      armExitGrace();
    });
    child.on("close", (code: number | null) => settle(code ?? exitCode));
  });

export interface GitResult extends RunResult {
  ok: boolean;
}

export const runGit = async (
  cwd: string,
  args: string[],
  options: Pick<RunOptions, "env"> = {},
): Promise<GitResult> => {
  const result = await run("git", args, { cwd, env: options.env, timeoutMs: 120_000 });
  return { ...result, ok: result.code === 0 };
};

export const gitOrThrow = async (cwd: string, args: string[]): Promise<string> => {
  const result = await runGit(cwd, args);
  if (!result.ok) {
    throw new Error(`git ${args.join(" ")} failed (${result.code}): ${result.stderr.trim() || result.stdout.trim()}`);
  }
  return result.stdout.trim();
};
