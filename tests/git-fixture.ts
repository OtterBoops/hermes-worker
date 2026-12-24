import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { run } from "../src/exec.js";

export const GIT_IDENTITY = {
  ...process.env,
  GIT_AUTHOR_NAME: "hermes-worker test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "hermes-worker test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

export const git = async (cwd: string, args: string[]): Promise<string> => {
  const result = await run("git", args, { cwd, env: GIT_IDENTITY, timeoutMs: 60_000 });
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr || result.stdout}`);
  return result.stdout;
};

let templateRepoPromise: Promise<string> | null = null;
let templateRepoDir: string | null = null;

const ensureTemplateRepo = (): Promise<string> => {
  if (!templateRepoPromise) {
    templateRepoPromise = (async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hermes-worker-template-repo-"));
      templateRepoDir = dir;
      process.once("exit", () => {
        if (templateRepoDir) {
          try {
            fs.rmSync(templateRepoDir, { recursive: true, force: true });
          } catch {
            // Best-effort cleanup on process exit.
          }
        }
      });
      await git(dir, ["init", "-b", "main"]);
      await git(dir, ["config", "core.autocrlf", "false"]);
      fs.writeFileSync(path.join(dir, "README.md"), "# fixture\n", "utf8");
      await git(dir, ["add", "."]);
      await git(dir, ["commit", "-m", "initial"]);
      return dir;
    })();
  }
  return templateRepoPromise;
};

/**
 * Copies a shared one-commit template repository instead of running `git init` + `commit`
 * per test. Registers cleanup via `t.after`.
 */
export const cloneTemplateRepo = async (
  t: TestContext,
  options: { prefix?: string; at?: string } = {},
): Promise<string> => {
  const template = await ensureTemplateRepo();
  const repo = options.at ?? fs.mkdtempSync(path.join(os.tmpdir(), options.prefix ?? "hermes-worker-repo-"));
  fs.mkdirSync(repo, { recursive: true });
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.cpSync(template, repo, { recursive: true });
  return fs.realpathSync(repo);
};
