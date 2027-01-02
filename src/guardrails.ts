import fs from "node:fs";
import path from "node:path";
import { isWindows } from "./exec.js";

/**
 * Directory segments no dispatch may touch. Evaluated before the template exemption, so
 * `.ssh/.env.example` is a violation even though its basename is a reviewable template.
 */
export const BLOCKED_DIRECTORY_SEGMENTS: RegExp[] = [
  // `.git` is the checkout's own machinery: a config or hook written there executes on the caller's
  // next git command and a tree-object revert cannot undo it.
  /^\.git$/i,
  /^\.ssh$/i,
  /^\.gemini$/i,
  /^\.aws$/i,
  /^\.docker$/i,
  /^\.kube$/i,
  /^\.gnupg$/i,
  /^\.env([.]|$)/i,
];

/**
 * Paths no dispatch may touch. Matched against the repo-relative path with `/` separators,
 * so a pattern only has to describe a filename or a directory segment.
 */
export const BLOCKED_PATH_PATTERNS: RegExp[] = [
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)\.env($|\.)/i,
  /\.(pem|key|pfx|p12|kdbx)$/i,
  /(^|\/)id_(rsa|dsa|ed25519|ecdsa)/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)\.gemini(\/|$)/i,
  /(^|\/)\.aws(\/|$)/i,
  /(^|\/)\.docker(\/|$)/i,
  /(^|\/)\.kube(\/|$)/i,
  /(^|\/)\.gnupg(\/|$)/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.pgpass$/i,
  /(^|\/)\.git-credentials$/i,
  /(^|\/)\.htpasswd$/i,
  /\.(p8|jks|keystore)$/i,
  /(^|\/)service-account[^/]*\.json$/i,
  /\.tfstate$/i,
  /mcp_config\.json$/i,
  /(^|\/)credentials\.json$/i,
];

/** `.env` itself is secret, `.env.example` is not: the documented template is reviewable. */
const ENV_TEMPLATES = new Set([".env.example", ".env.template"]);

/**
 * Shared relative-path blocklist rule used by both `validateModifiedFiles` and checkout snapshots/reverts.
 * Directory segments are checked before the template exemption so `.ssh/.env.example` stays blocked.
 */
export const isBlockedRelativePath = (posix: string): boolean => {
  const normalized = normalizeGuardrailPath(posix);
  const segments = normalized.split("/").filter((segment) => segment && segment !== ".");
  // An ignored directory is listed as the directory alone, so every segment of it is a directory.
  const directories = normalized.endsWith("/") ? segments : segments.slice(0, -1);
  if (BLOCKED_DIRECTORY_SEGMENTS.some((pattern) => directories.some((directory) => pattern.test(directory)))) {
    return true;
  }
  const base = path.posix.basename(normalized);
  if (ENV_TEMPLATES.has(base.toLowerCase())) return false;
  return BLOCKED_PATH_PATTERNS.some((pattern) => pattern.test(normalized));
};

export interface ModificationVerdict {
  valid: boolean;
  violations: string[];
}

export interface AllowedPathsOptions {
  readOnly?: boolean;
  allowedPaths?: string[];
}

const toPosix = (value: string): string => value.replace(/\\/g, "/");

/**
 * Win32 path normalization strips trailing spaces and dots from each component, so `.env ` or
 * `.ssh /id_rsa` can resolve to the real secret file when passed to a Windows API.
 */
export const normalizeGuardrailPath = (posix: string): string => {
  if (!isWindows) return posix;
  const leadingSlash = posix.startsWith("/") ? "/" : "";
  const trailingSlash = posix.endsWith("/") && posix.length > 1 ? "/" : "";
  const segments = posix
    .split("/")
    .filter(Boolean)
    .map((segment) => (segment === "." || segment === ".." ? segment : segment.replace(/[ .]+$/, "")));
  return leadingSlash + segments.join("/") + trailingSlash;
};

const comparisons = isWindows
  ? (value: string) => value.toLowerCase()
  : (value: string) => value;

const isInside = (root: string, target: string): boolean => {
  const normalRoot = comparisons(path.resolve(root)).replace(/[\\/]+$/, "");
  const normalTarget = comparisons(path.resolve(target));
  return normalTarget === normalRoot || normalTarget.startsWith(normalRoot + path.sep);
};

/**
 * A colon in a repo-relative path is an NTFS alternate data stream (`file.txt:secret.txt`) or a
 * drive-relative path, and it defeats the patterns below: `.env:stream` is not `.env`. POSIX
 * forbids nothing here, so a legitimate filename containing ':' must not be refused.
 */
export const hasAlternateDataStream = (relative: string): boolean => isWindows && relative.includes(":");

const isMissing = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
};

/**
 * A dangling link has no realpath, so its written target is judged by its nearest existing ancestor.
 * Unreadable links fail closed.
 */
const danglingLinkEscapes = (link: string, realRoot: string): boolean => {
  let resolved: string;
  try {
    resolved = path.resolve(path.dirname(link), fs.readlinkSync(link));
  } catch {
    return true;
  }
  let existing = resolved;
  for (;;) {
    try {
      return !isInside(realRoot, fs.realpathSync(existing));
    } catch (error) {
      if (!isMissing(error)) return true;
      const parent = path.dirname(existing);
      if (parent === existing) return true;
      existing = parent;
    }
  }
};

/**
 * A junction or symlink in any component escapes the repository even when the string stays
 * contained, so the physical path is checked too. Unreadable existing paths fail closed.
 */
const physicalEscape = (root: string, target: string, realRoot: string): boolean => {
  const components = path.relative(root, target).split(path.sep).filter(Boolean);
  let current = root;
  for (const component of components) {
    current = path.join(current, component);
    let isLink: boolean;
    try {
      isLink = fs.lstatSync(current).isSymbolicLink();
    } catch (error) {
      if (!isMissing(error)) return true;
      break;
    }
    // A link is only an escape when what it resolves to leaves the repository.
    if (!isLink) continue;
    try {
      if (!isInside(realRoot, fs.realpathSync(current))) return true;
    } catch (error) {
      if (!isMissing(error)) return true;
      if (danglingLinkEscapes(current, realRoot)) return true;
    }
  }

  // Files the run just created may not exist yet: fall back to the nearest existing ancestor.
  let existing = target;
  for (;;) {
    try {
      return !isInside(realRoot, fs.realpathSync(existing));
    } catch (error) {
      if (!isMissing(error)) return true;
      const parent = path.dirname(existing);
      if (parent === existing) return true;
      existing = parent;
    }
  }
};

/**
 * Every file the worker touched must live inside the repository and must not be a secret store.
 * A path that resolves outside `repoRoot` is a violation even when no pattern matches it.
 */
export const validateModifiedFiles = (files: string[], repoRoot: string): ModificationVerdict => {
  const violations: string[] = [];
  const root = path.resolve(repoRoot);

  let realRoot: string | null = null;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    realRoot = null;
  }

  for (const file of files) {
    if (!file.trim()) continue;
    const absolute = path.resolve(root, file);
    const rawRelative = toPosix(path.relative(root, absolute));
    const relative = normalizeGuardrailPath(rawRelative);

    if (!isInside(root, absolute) || rawRelative.startsWith("../") || path.isAbsolute(rawRelative)) {
      violations.push(file);
      continue;
    }

    if (hasAlternateDataStream(rawRelative)) {
      violations.push(file);
      continue;
    }

    // Physical escape is checked before the template exemption so a symlinked template cannot skip it.
    if (realRoot && physicalEscape(root, absolute, realRoot)) {
      violations.push(file);
      continue;
    }
    // Also check resolved in-repo symlink targets so `src/harmless.txt -> ../.env` cannot bypass blocklists.
    if (realRoot) {
      try {
        const realTarget = fs.realpathSync(absolute);
        const realRel = normalizeGuardrailPath(toPosix(path.relative(realRoot, realTarget)));
        if (realRel && realRel !== relative && isBlockedRelativePath(realRel)) {
          violations.push(file);
          continue;
        }
      } catch (error) {
        // A dangling symlink targeting a blocked in-repo path (e.g. `src/link -> ../.env` before
        // `.env` exists) has no realpath yet, so check its lexical target against the blocklist too.
        if (isMissing(error)) {
          try {
            if (fs.lstatSync(absolute).isSymbolicLink()) {
              const linkTarget = path.resolve(path.dirname(absolute), fs.readlinkSync(absolute));
              const linkRel = normalizeGuardrailPath(toPosix(path.relative(root, linkTarget)));
              const realLinkRel = normalizeGuardrailPath(toPosix(path.relative(realRoot, linkTarget)));
              if (
                (linkRel && !linkRel.startsWith("../") && isBlockedRelativePath(linkRel)) ||
                (realLinkRel && !realLinkRel.startsWith("../") && isBlockedRelativePath(realLinkRel))
              ) {
                violations.push(file);
                continue;
              }
            }
          } catch {
            // Missing or non-symlink target already verified by physicalEscape above.
          }
        }
      }
    }
    if (isBlockedRelativePath(relative)) {
      violations.push(file);
    }
  }

  return { valid: violations.length === 0, violations };
};

const stripLeadingDotSlash = (value: string): string => {
  let out = value;
  while (out.startsWith("./")) out = out.slice(2);
  return out;
};

const normalizeScopePath = (raw: string): string => {
  const posix = toPosix(raw.trim()).replace(/\/+/g, "/");
  const stripped = stripLeadingDotSlash(posix);
  if (!stripped) return "";
  const normalized = path.posix.normalize(stripped);
  return normalizeGuardrailPath(normalized);
};

const GLOB_META = /[*?[\]{}]/;

const escapeRegexChar = (ch: string): string =>
  ch.replace(/[.+^$|()\\]/g, "\\$&");

const globSegmentToRegexSource = (pattern: string): string => {
  let out = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // `**/` matches zero or more directory segments so `src/**/*.ts` matches `src/index.ts`.
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
          continue;
        }
        out += ".*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close !== -1) {
        let body = pattern.slice(i + 1, close);
        if (body.startsWith("!")) body = `^${body.slice(1)}`;
        out += `(?!/)[${body}]`;
        i = close + 1;
        continue;
      }
      out += "\\[";
      i += 1;
      continue;
    }
    if (ch === "{") {
      let depth = 1;
      let start = i + 1;
      const parts: string[] = [];
      let close = -1;
      for (let j = i + 1; j < pattern.length; j += 1) {
        const c = pattern[j];
        if (c === "[") {
          const bracketClose = pattern.indexOf("]", j + 1);
          if (bracketClose !== -1) {
            j = bracketClose;
          }
          continue;
        }
        if (c === "{") {
          depth += 1;
        } else if (c === "}") {
          depth -= 1;
          if (depth === 0) {
            parts.push(pattern.slice(start, j));
            close = j;
            break;
          }
        } else if (c === "," && depth === 1) {
          parts.push(pattern.slice(start, j));
          start = j + 1;
        }
      }
      if (close !== -1) {
        const compiled = parts.map((part) => globSegmentToRegexSource(part));
        out += `(?:${compiled.join("|")})`;
        i = close + 1;
        continue;
      }
      out += "\\{";
      i += 1;
      continue;
    }
    out += escapeRegexChar(ch);
    i += 1;
  }
  return out;
};

const compileAllowedPathMatcher = (rawPattern: string): ((file: string) => boolean) | null => {
  const trimmed = rawPattern.trim();
  if (!trimmed) return null;
  const rawPosix = stripLeadingDotSlash(toPosix(trimmed).replace(/\/+/g, "/"));
  if (!rawPosix) return null;
  const hasTrailingSlash = rawPosix.endsWith("/");
  const normalized = path.posix.normalize(rawPosix);
  const posix = hasTrailingSlash && !normalized.endsWith("/") ? `${normalized}/` : normalized;
  if (
    !posix ||
    posix === "." ||
    posix === "./" ||
    posix.startsWith("/") ||
    /^[a-zA-Z]:(\/|$)/.test(posix) ||
    posix === ".." ||
    posix.startsWith("../")
  ) {
    return null;
  }
  if (GLOB_META.test(posix)) {
    const source = `^${globSegmentToRegexSource(posix)}$`;
    let regex: RegExp;
    try {
      regex = new RegExp(source, isWindows ? "i" : "");
    } catch {
      return null;
    }
    return (file: string) => regex.test(file);
  }
  const clean = normalizeGuardrailPath(hasTrailingSlash ? posix.slice(0, -1) : posix);
  if (!clean || clean === "." || clean === ".." || clean.startsWith("../")) return null;
  const cmp = comparisons(clean);
  if (hasTrailingSlash) {
    const prefix = `${cmp}/`;
    return (file: string) => comparisons(file).startsWith(prefix);
  }
  const prefix = `${cmp}/`;
  return (file: string) => {
    const target = comparisons(file);
    return target === cmp || target.startsWith(prefix);
  };
};

/**
 * Pre-flight check for `allowedPaths` patterns so malformed globs (e.g. invalid bracket ranges
 * like `src/[z-a].ts`) are rejected before Hermes runs rather than failing silently or crashing
 * after edits land.
 */
export const validateAllowedPathPatterns = (
  allowedPaths: string[] | undefined,
): { valid: boolean; invalid: string[] } => {
  if (allowedPaths === undefined) return { valid: true, invalid: [] };
  const invalid: string[] = [];
  for (const raw of allowedPaths) {
    if (!raw.trim()) continue;
    if (compileAllowedPathMatcher(raw) === null) invalid.push(raw);
  }
  return { valid: invalid.length === 0, invalid };
};

/**
 * Enforces optional read-only or repo-relative allowedPaths scope constraints on modified files.
 * `readOnly: true` forbids all modifications regardless of `allowedPaths`.
 */
export const validateAllowedPaths = (
  modifiedFiles: string[],
  options: AllowedPathsOptions,
): ModificationVerdict => {
  const { readOnly, allowedPaths } = options;
  if (!readOnly && allowedPaths === undefined) {
    return { valid: true, violations: [] };
  }

  const violations: string[] = [];
  if (readOnly) {
    for (const file of modifiedFiles) {
      if (!file.trim()) continue;
      violations.push(file);
    }
    return { valid: violations.length === 0, violations };
  }

  const matchers = (allowedPaths ?? [])
    .map(compileAllowedPathMatcher)
    .filter((matcher): matcher is (file: string) => boolean => matcher !== null);

  for (const file of modifiedFiles) {
    if (!file.trim()) continue;
    const normalized = normalizeScopePath(file);
    if (
      !normalized ||
      normalized === ".." ||
      normalized.startsWith("../") ||
      path.posix.isAbsolute(normalized) ||
      /^[a-zA-Z]:(\/|$)/.test(normalized)
    ) {
      violations.push(file);
      continue;
    }
    if (!matchers.some((match) => match(normalized))) {
      violations.push(file);
    }
  }

  return { valid: violations.length === 0, violations };
};

const SECRET_PROBES: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /-----BEGIN[A-Z ]*PRIVATE KEY-----/, reason: "raw private key block" },
  { pattern: /\bghp_[A-Za-z0-9]{30,}/, reason: "GitHub personal access token (ghp_)" },
  { pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}/, reason: "GitHub fine-grained token (github_pat_)" },
  { pattern: /\bsk-or-v1-[a-f0-9]{40,}/, reason: "OpenRouter API key" },
  { pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/, reason: "Anthropic API key" },
  { pattern: /\bsk-proj-[A-Za-z0-9_-]{20,}/, reason: "OpenAI project key" },
  { pattern: /\bsk-(svcacct|admin)-[A-Za-z0-9_-]{20,}/, reason: "OpenAI service account or admin key" },
  { pattern: /\bgh[pousr]_[A-Za-z0-9]{36,}/, reason: "GitHub app, user, refresh or server token" },
  { pattern: /\bglpat-[A-Za-z0-9_-]{20,}/, reason: "GitLab personal access token" },
  { pattern: /\bAKIA[0-9A-Z]{16}/, reason: "AWS access key id" },
  { pattern: /\bAIza[0-9A-Za-z_-]{35}/, reason: "Google API key" },
  { pattern: /\bxox[abprs]-[A-Za-z0-9-]+/, reason: "Slack token" },
  { pattern: /\bsk_live_[0-9a-zA-Z]{24,}/, reason: "Stripe live secret key" },
  { pattern: /\bhf_[A-Za-z0-9]{34,}/, reason: "HuggingFace access token" },
  { pattern: /\bnpm_[A-Za-z0-9]{36}/, reason: "npm publish token" },
  // Deliberately last: the specific sk- providers above must win the reason.
  { pattern: /\bsk-[A-Za-z0-9]{32,}/, reason: "generic API secret key (sk-)" },
];

export interface PromptScan {
  safe: boolean;
  reason?: string;
}

/** A credential pasted into the task would be forwarded to the model unchanged, so refuse it. */
export const scanPromptForSecrets = (prompt: string): PromptScan => {
  for (const probe of SECRET_PROBES) {
    if (probe.pattern.test(prompt)) {
      return { safe: false, reason: `prompt contains what looks like a ${probe.reason}` };
    }
  }
  return { safe: true };
};

const BOUNDARY_MARKER = "[WORKER OPERATIONAL BOUNDARY]";
const TASK_SPEC_MARKER = "[TASK SPECIFICATION]";

const WORKER_BOUNDARY_RULES = [
  "- You are executing directly in the repository checkout that Antigravity has open, not in a copy of it: your edits land where the user will see them the moment the run finishes.",
  "- Stay focused within this repository root; do not touch .env files, credentials, or remote infrastructure.",
  "- Operate strictly within the current working directory (the repository root). All file reads, edits, and terminal commands must use relative paths within cwd. Never navigate up to, reference, or mutate files outside this repository. If temporary probe fixtures are required for testing, limit them strictly to system temp ($TMPDIR or os.tmpdir()); never touch or create files in $LOCALAPPDATA, user profile directories, or outside temp.",
  "- Local workstation testing (local containers, node/pnpm/cargo/pytest runners) is encouraged. "
    + "Iterate using targeted test filters (e.g. --test-name-pattern or single test file) during development; "
    + "run the full test suite strictly once before declaring completion.",
  "- SUBAGENT PARALLELISM (`delegate_task`): spawn parallel subagents by default. Delegate whenever a task touches 2+ files, pairs implementation with test authoring, or audits multiple areas; the parent session coordinates instead of serializing the work.",
  "- Assign each subagent strictly disjoint file paths so concurrent children never write the same file; perform shared entrypoint and integration work in the parent agent.",
  "- When delegate_task subagents return verified results, synthesize and integrate them directly without re-running their scratch experiments in the parent session.",
  "- Do not invoke the `hermes` skill or `hermes-worker` MCP tools from inside this worker session (prevents recursive delegation).",
  "- Leave your changes uncommitted in the checkout for Antigravity to review: no git commit, no git push, no branch switching, and no `git checkout --`/`git reset` that would revert work you did not write yourself.",
];

export const WORKER_BOUNDARY = [
  BOUNDARY_MARKER,
  ...WORKER_BOUNDARY_RULES,
  TASK_SPEC_MARKER,
].join("\n");

const buildWorkerBoundary = (options?: AllowedPathsOptions): string => {
  if (!options?.readOnly && options?.allowedPaths === undefined) return WORKER_BOUNDARY;
  let scopeRule: string;
  if (options.readOnly) {
    scopeRule =
      "- READ-ONLY MODE: Do NOT create, edit, delete, or otherwise modify any files in this repository checkout. Any file modification will be automatically reverted and will fail the dispatch.";
  } else {
    const patterns = (options.allowedPaths ?? []).map((p) => p.trim()).filter(Boolean);
    scopeRule =
      patterns.length > 0
        ? `- ALLOWED PATHS ONLY: You may ONLY modify files matching these repo-relative prefixes/globs: ${patterns.join(", ")}. Do NOT modify any other files (including package.json, lockfiles, or unrelated modules); any out-of-scope modification will be automatically reverted and will fail the dispatch.`
        : "- ALLOWED PATHS ONLY: No paths are permitted for modification (allowedPaths is empty). Do NOT modify any files in this repository checkout; any file modification will be automatically reverted and will fail the dispatch.";
  }
  return [BOUNDARY_MARKER, ...WORKER_BOUNDARY_RULES, scopeRule, TASK_SPEC_MARKER].join("\n");
};

/**
 * Idempotent because a guarded prompt can be forwarded into another worker: re-prepending would
 * stack a second contract whose subagent rules disagree with the first. Only a prompt that already
 * begins with the exact generated block is passed through; a bare marker or a partial header is not
 * a guarded prompt, so quoting the marker cannot buy a run without a contract.
 */
export const injectWorkerBoundary = (prompt: string, options?: AllowedPathsOptions): string => {
  const boundary = buildWorkerBoundary(options);
  return prompt.trimStart().startsWith(boundary) ? prompt : `${boundary}\n\n${prompt}`;
};
