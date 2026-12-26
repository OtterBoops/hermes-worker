# Implementation Plan & Technical Specification: `hermes-worker` MCP Bridge

## 1. Objective & Scope

Build a standalone TypeScript Model Context Protocol (MCP) server targeting **Node 26** (ES2024, native `node:sqlite`, `node:test`) that lets **Antigravity** (the Brain & Review Gatekeeper) dispatch code implementation, refactoring, test-generation, and codebase-auditing tasks to **Hermes Agent** (`deepseek-v4.1-flash` on Hermes' configured `model.provider`, falling back to `opencode-go`, with per-session `provider`/`model`/`reasoning` overrides), with:

1. **Strict Security Guardrails**: Zero access to `.env*`, credentials, keys, or remote infrastructure (SSH hosts, container orchestrators, DNS/WAF control planes). Local workstation Docker (`docker run`, `docker compose` for local tests) is permitted. Prompts are scanned for secrets before git is touched, and blocked paths (including in-repo symlinks pointing to blocked files) are excluded from snapshots and refused if modified.
2. **1:1 Project Auto-Binding**: Automatic resolution between Antigravity projects (`~/.gemini/config/projects/*.json` plus `conversation_summaries.db`) and Hermes projects (`<HERMES_HOME>/projects.db`), with auto-provisioning through `hermes project create` when a project is missing.
3. **Snapshot-Based Runs in the Caller's Checkout**: Dispatches run directly in the repository checkout Antigravity has open, using `--in <repoRoot>` and the shared Hermes Gateway. The review boundary is a pair of git tree objects captured before and after the run through a throwaway index, so the caller's `.git/index` is untouched and no worktree or branch is created. `discard` and `cancel` revert only the run's own change set.
4. **Canonical `write_approval` & Staged Batch Salvage Engine**: Full integration with `<HERMES_HOME>/pending/{memory,skills}/*.json` (`list`, `preview`, `diagnose`, `salvage`, `approve`, `reject`) through Hermes' bundled Python runtime and `MemoryStore`.

---

## 2. Environment & Path Resolution

Paths are resolved at runtime in `src/hermes-paths.ts`; no host-specific absolute path is required in the source.

- **Node Runtime**: Node 26 with built-in `node:sqlite` (`DatabaseSync`) and `node:test`.
- **Package Manager**: `pnpm` (lockfile `pnpm-lock.yaml`).
- **Hermes Root (`HERMES_HOME`)**: `HERMES_HOME` wins when set. Otherwise defaults to `%LOCALAPPDATA%\hermes` on Windows and `~/.hermes` on POSIX.
- **Hermes CLI Binary**: `HERMES_BIN` wins when set. Otherwise `<HERMES_HOME>/bin/hermes.exe` on Windows or `<HERMES_HOME>/bin/hermes` on POSIX. Script-shaped `.js` entries run through Node; `.cmd`/`.bat` wrappers run through `cross-spawn`.
- **Hermes Python**: `HERMES_PYTHON` wins when set. Otherwise discovered from Hermes runtime candidates under `HERMES_HOME`, including `tools/python-*/python.exe`, and must be able to import `tools.write_approval`.
- **Hermes Databases**:
  - `<HERMES_HOME>/projects.db` (tables: `projects`, `project_folders`)
  - `<HERMES_HOME>/state.db` (tables: `sessions`, `messages`)
- **Hermes Pending Approval Queue**:
  - `<HERMES_HOME>/pending/memory/*.json`
  - `<HERMES_HOME>/pending/skills/*.json`
- **Antigravity Metadata**:
  - Projects dir: `~/.gemini/config/projects/*.json`
  - Summaries DB: `~/.gemini/antigravity/conversation_summaries.db`

---

## 3. Critical Architectural Findings

1. **Snapshot Runs Replace Bridge-Managed Worktrees**:
   - Hermes' native `--worktree` branches from `origin/<upstream>` before falling back to local `HEAD`, missing unpushed local commits, and it appends `.worktrees/` to the repository's tracked `.gitignore`.
   - `hermes-worker` instead runs directly in the caller's checkout and records the review boundary as two git tree objects:
     - `captureWorkingTreeSnapshot` stages the working tree through a throwaway `GIT_INDEX_FILE` (`git add -A -- .`), removes blocked paths from that throwaway index, and writes a tree with `git write-tree`. The caller's `.git/index` is neither read nor written.
     - `hermes chat` is spawned with `--in <repoRoot>` and no `--worktree`.
     - After the run, a second snapshot and `diffTreeSnapshots` (`git diff --binary --no-renames <baseline> <after>`) produce the exact diff of the run's changes. Modified paths come from `git diff --name-only -z`, and a second status listing catches ignored paths outside the tree.
     - `restoreWorkingTreeSnapshot` restores files in the run's own change set from the baseline tree and deletes files the run added. `hermes_worktree_action action=discard`, `action=cancel`, and security-violation reverts use this scoped restore, so unrelated caller edits survive.

2. **Why `--query-file <path> --format stream-json` and `--source gui` Are Required**:
   - `--format stream-json` routes `hermes chat` through the persistent local Hermes Gateway daemon, so Hermes Desktop streams the turn live and background review work is not killed when the CLI client exits.
   - `--query-file <path>` avoids Windows `cmd.exe`/PowerShell argument quoting bugs on multi-line prompts.
   - The gateway only admits its own surface labels (`cli`, `tui`, `gui`, `acp`, `tool`, `oneshot`). `--source antigravity` is refused; `hermes-worker` passes `--source gui` (`gui` maps to the `desktop` platform so dispatches appear under the Desktop umbrella). `--source tool` is avoided because it hides sessions from Desktop.
   - Create-mode arguments from `buildChatArgs`:
     ```text
     [--usage-file <path>] chat --query-file <tempPromptFile> --format stream-json --in <repoRoot> -c "<sessionName> #<runId>" --create-if-missing --yolo --source gui --provider <provider> --model <model> --reasoning <reasoning> [--skills <list>]
     ```
     Resume-mode arguments use `--resume <sessionId>` and omit `--in`, model, provider, reasoning, and skills because a resumed session already owns them.
   - `--run-budget` is not passed: the gateway CLI rejects it. The `execHermes` process timeout is the budget a dispatch gets.

3. **Zod Validation Shape**:
   - `package.json` pins `zod@^3.24.2`. Validation failures are read through `result.error.issues`, which is also the v4 shape, so a future v4 upgrade does not require changing error handling.

---

## 4. Package Structure & File Specifications

```text
hermes-worker/
├── package.json
├── pnpm-lock.yaml
├── tsconfig.json
├── PLAN.md
├── README.md
├── scripts/
│   └── mcp-probe.mjs
├── src/
│   ├── cross-spawn.d.ts
│   ├── exec.ts
│   ├── guardrails.ts
│   ├── hermes-cli.ts
│   ├── hermes-paths.ts
│   ├── index.ts
│   ├── memory-manager.ts
│   ├── project-binding.ts
│   ├── python-bridge.ts
│   ├── quota-probe.ts
│   ├── quota-providers/
│   │   ├── index.ts
│   │   ├── opencode-go.ts
│   │   ├── openrouter.ts
│   │   └── types.ts
│   ├── run-log.ts
│   ├── run-registry.ts
│   └── wait.ts
└── tests/
    ├── bridge-home.ts
    ├── exec.test.ts
    ├── git-fixture.ts
    ├── guardrails.test.ts
    ├── hermes-cli-dispatch.test.ts
    ├── hermes-cli-fixture.ts
    ├── hermes-cli-lifecycle.test.ts
    ├── hermes-cli-sessions.test.ts
    ├── hermes-cli-snapshots.test.ts
    ├── hermes-cli-turns.test.ts
    ├── hermes-paths.test.ts
    ├── log-tail.test.ts
    ├── memory-manager.test.ts
    ├── project-binding.test.ts
    ├── python-bridge.test.ts
    ├── quota-probe.test.ts
    ├── run-log.test.ts
    ├── run-registry.test.ts
    └── wait-telemetry.test.ts
```

---

### 4.1 `package.json` & `tsconfig.json`

#### `package.json`
```json
{
  "name": "hermes-worker",
  "version": "1.0.0",
  "type": "module",
  "main": "dist/index.js",
  "scripts": {
    "build": "tsc",
    "start": "node dist/index.js",
    "dev": "tsx src/index.ts",
    "test": "node --import tsx --test tests/*.test.ts"
  },
  "dependencies": {
    "@modelcontextprotocol/sdk": "^1.27.1",
    "cross-spawn": "7.0.6",
    "zod": "^3.24.2"
  },
  "devDependencies": {
    "@types/node": "^22.13.0",
    "tsx": "^4.19.2",
    "typescript": "^5.8.2"
  },
  "pnpm": {
    "onlyBuiltDependencies": ["esbuild"]
  }
}
```
`cross-spawn` runs `.cmd`/`.bat` wrappers with cmd-safe quoting on Windows; `tsx` runs the test suite and development entrypoint from TypeScript source.

#### `tsconfig.json`
```json
{
  "compilerOptions": {
    "target": "ES2024",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "outDir": "./dist",
    "rootDir": "./src",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true,
    "declaration": true
  },
  "include": ["src/**/*"]
}
```

---

### 4.2 `src/guardrails.ts` - Security Firewall & Boundary Injector

Exports:
1. `BLOCKED_PATH_PATTERNS: RegExp[]` and `BLOCKED_DIRECTORY_SEGMENTS: RegExp[]`
   - Block secret stores and executable repository machinery: `.env` files (`.env.example` and `.env.template` are exempt), `*.pem`, `*.key`, `*.pfx`, `*.p12`, `*.kdbx`, `id_rsa`/`id_ed25519`/`id_ecdsa`, `.ssh`, `.gemini`, `.aws`, `.docker`, `.kube`, `.gnupg`, `.git`, `.netrc`, `.npmrc`, `.pgpass`, `.git-credentials`, `.htpasswd`, `mcp_config.json`, `credentials.json`, and cloud state/credential variants.
2. `normalizeGuardrailPath(posix: string): string`, `hasAlternateDataStream(relative: string): boolean`, and `isBlockedRelativePath(relative: string): boolean`
   - On Windows, strips trailing spaces and dots from path segments and flags NTFS alternate data streams so a Win32-resolved secret alias cannot bypass the patterns.
3. `validateModifiedFiles(files: string[], repoRoot: string): { valid: boolean; violations: string[] }`
   - Normalizes paths, rejects `..` escapes, NTFS alternate data streams, blocked directories, symlink/junction escapes outside `repoRoot`, and in-repo symlinks resolving to blocked files.
   - Returns `{ valid: false, violations }` when any path violates the rules.
4. `scanPromptForSecrets(prompt: string): { safe: boolean; reason?: string }`
   - Rejects prompts containing private key blocks, GitHub/GitLab/npm tokens, OpenRouter/Anthropic/OpenAI keys, AWS access key IDs, Google API keys, Slack tokens, Stripe live keys, and HuggingFace tokens.
5. `injectWorkerBoundary(prompt: string): string`
   - Prepends the `[WORKER OPERATIONAL BOUNDARY]` contract describing the checkout-direct execution model, blocked paths, local testing permission, `delegate_task` parallelism, and the requirement to leave changes uncommitted in the checkout.
   - Idempotent: a prompt that already starts with the exact generated block is returned unchanged.

---

### 4.3 `src/project-binding.ts` - 1:1 Antigravity to Hermes Project Resolver

Reads Antigravity workspace metadata from JSON files, queries the Antigravity conversation summaries database with Node 26 `DatabaseSync` (`node:sqlite`, read-only), and loads Hermes projects through `runBridge` (`projects_list`).

Exports:
1. `fileUriToPath(uri: string): string` - converts `file:///...` URIs (percent-encoded drive letters and UNC authorities included) to filesystem paths.
2. `normalizeForCompare(value: string): string` and `isAncestor(folder: string, target: string): boolean` - path normalization and containment helpers.
3. `loadAntigravityProjects(dir?)` - loads `~/.gemini/config/projects/*.json`, reading `id`, `name`, and workspace folder URIs from `projectResources.resources[].gitFolder.folderUri` (or `folderUri`).
4. `resolveAntigravityProject(options: { cwd?: string; conversationId?: string; project?: string; allowProvision?: boolean }): Promise<ResolvedProject>`
   - Resolves the Antigravity project by conversation id (`conversation_summaries.db`), project id or name, or the most specific workspace folder containing `cwd`.
   - Resolves the repository root with `git rev-parse --show-toplevel` so a subdirectory or nested worktree maps to the repository root.
   - Matches a Hermes project by filesystem path only (a deepest ancestor folder match among Hermes project folders and `primary_path`). A shared basename or slug in another directory does not match.
   - When no Hermes project matches and provisioning is allowed (an Antigravity project was selected or `allowProvision: true`), runs `hermesCommand() project create <name> <repoRoot> --slug <slug>` and returns the created project record with `provisioned: true`.

---

### 4.4 `src/memory-manager.ts` & `src/python-bridge.ts` - `write_approval` & Batch Salvage Engine

Integrates with Hermes' Python runtime and `hermes_bootstrap` so operations respect `tools/write_approval.py`, `hermes_cli/write_approval_commands.py`, and `tools/memory_tool_store.py:MemoryStore`. `python-bridge.ts` runs a persistent Python helper that handles bridge requests such as `inspect`, `pending`, `diagnose`, `salvage`, `approve`, `reject`, `session_info`, and `subagent_activity`.

Exports:
1. `inspectMemory(): Promise<MemoryInspection>`
   - Returns `MEMORY.md` and `USER.md` contents, entry counts, and character usage (`char_count` vs `char_limit`), plus pending queue counts and gate state.
2. `snapshotPendingIds(): { memory: Set<string>; skills: Set<string> }`
   - Fast synchronous scan of `pending/memory/*.json` and `pending/skills/*.json` before a dispatch run.
3. `collectNewPendingWrites(before): Promise<PendingRecord[]>`
   - Reads newly created pending files after a dispatch run.
4. `managePendingWrites(params: { action: "list" | "preview" | "diagnose" | "salvage" | "approve" | "reject"; subsystem?: "memory" | "skills" | "all"; id?: string }): Promise<PendingWritesResult>`
   - **`list` / `preview`**: Returns pending records with `id`, `subsystem`, `origin`, `summary`, `created_at`, and operation previews.
   - **`diagnose`**: Evaluates operations against the live `MemoryStore` without mutating disk, classifying each as `VALID`, `REDUNDANT_NOOP`, `REBINDABLE`, or `CONFLICT`.
   - **`salvage`**: Drops redundant no-op operations, re-pins rebindable operations, discards records that are entirely redundant, and rewrites partially resolvable records while reporting unresolved conflicts.
   - **`approve` / `reject`**: Calls Hermes' pending-write handlers through the Python bridge.

---

### 4.5 `src/hermes-cli.ts` - Dispatch Lifecycle & Snapshots

Exports include `dispatchHermesTask`, `runVerifyCommand`, `captureWorkingTreeSnapshot`, `diffTreeSnapshots`, `restoreWorkingTreeSnapshot`, `manageWorktree`, `listHermesSessions`, `buildChatArgs`, `execHermes`, `runMetadata`, `raceFastWait`, and prompt helpers.

`dispatchHermesTask(options)` pipeline:
1. **Guardrails**: `scanPromptForSecrets` rejects credential-looking prompts before git is touched. `injectWorkerBoundary` prepends the operational contract.
2. **Project Binding & Checkout Reservation**: `resolveAntigravityProject` resolves the repository root and Hermes project. Before preparing the snapshot or starting a turn, `dispatchHermesTask` checks `listActiveRuns` and acquires a per-checkout reservation lock (`acquireRepoReservation` in `src/run-registry.ts`, released once the initial `running` state file is published), refusing overlapping dispatches on the same `repoRoot` with the conflicting run's handle, wait command, and cancel hint.
3. **Baseline Snapshot**: `captureWorkingTreeSnapshot(repoRoot)` writes a tree object through a throwaway index, excluding blocked secret paths from the tree while leaving them on disk.
4. **Turn Loop**:
   - `buildChatArgs` spawns `hermes chat` in the checkout (`--in <repoRoot>`) with `--query-file`, `--format stream-json`, `--source gui`, and defaults to `config.yaml` `model.provider` (falling back to `opencode-go`) + `deepseek-v4.1-flash`/`high` unless overridden.
   - Streams JSON events to the run log and collects tool calls, result text, tokens, usage ledger, and session id.
   - Resumes the conversation's session across dispatches; `resumeSessionId`, `newSession`, and `maxCompacts` control session continuation and rotation. A rotated session receives a handoff prompt with the compaction summary and modified files.
   - Multi-turn verify loop: when `verifyCommand` is configured, `runVerifyCommand` runs in the checkout after each turn. A verification timeout is terminal; a non-zero verification feeds its output back as the next turn's task up to `maxTurns` (default 3, clamped 1..10). The dispatch verdict is computed after the loop from the last verification's exit status.
   - If the Go allowance is refused and a fallback model answers turn 1, the dispatch fails closed (`modelFallback: true`), kills the fallback turn, reverts the checkout, and returns `success: false`.
   - Early CLI detach is detected when the client exits without a terminal `result` frame while delegated subagents or the gateway session may still be active; verification is skipped and the dispatch fails with a do-not-redispatch warning.
   - A run can be cancelled by another process (`hermes_worktree_action action=cancel`); the pipeline checks the run record between phases and stops without spawning another turn or verification into a reverted checkout.
5. **After Snapshot & Firewall**:
   - Captures `afterTreeSha`, computes `modifiedFiles` and the binary diff from baseline to after, and validates changed paths with `validateModifiedFiles`.
   - Also checks `.git` state (hooks/config) and blocked paths that cannot be represented in a tree object.
   - A security violation reverts the run's own changes and reports `securityViolation: true`.
   - Otherwise the changes remain in the checkout for review and `changesKept: true`.
   - Session attribution reads model/provider/reasoning from Hermes' usage ledger and session store; an unknown attribution fails the dispatch rather than reporting an unproven pinned model.
6. **Run State & Wait Contract**:
   - Every dispatch publishes a run record before returning and appends a live log under `RUN_STATE_DIR` (`<tmpdir>/hermes-worker-runs/<runId>.json` and `.log`).
   - A `running` answer includes `waitCommand`; the wait CLI tails the log live, then prints a telemetry table, one `<<<HERMES_DISPATCH_COMPLETE:<runId>>>` or `<<<HERMES_DISPATCH_FAILED:<runId>>>` sentinel, and the result summary/message.
7. **`manageWorktree`**:
   - `discard` reverts the checkout to the tree the run started from, scoped to the run's own changes.
   - `cancel` kills the live run's process tree, waits for quiescence, settles the run state, interrupts the run's Hermes Gateway session (`session.interrupt`, waiting for the session to go idle) and then reverts the same way. If the session does not go idle or its idle state cannot be confirmed, cancel fails without touching the checkout so it can be retried.

---

### 4.6 Supporting Modules

- **`src/exec.ts`**: Cross-spawn wrapper `run` with output truncation, timeout kill via `killProcessTree` (`taskkill /T /F` on Windows, `SIGKILL` elsewhere), exit/close grace handling, `runGit`, and `gitOrThrow`.
- **`src/run-log.ts`**: Formats stream-json events into `[Hermes:Tool]`, `[Hermes:Exec]`, `[Hermes:Result]`, and `[Hermes:Step]` log lines and writes the per-run log.
- **`src/run-registry.ts`**: Atomic run-state and conversation-session storage under `RUN_STATE_DIR`, PID liveness checks, abandoned-run detection, stale-run pruning, per-checkout reservation locks (`acquireRepoReservation`, `repoReservationPath`, `REPO_RESERVATION_PREFIX`), and sentinel formatting.
- **`src/wait.ts`**: Wait CLI that tails a run log, polls the run record, emits telemetry and the final sentinel, clears finished state, and reports abandoned or missing runs.
- **`src/quota-probe.ts` & `src/quota-providers/`**: Token-free probes and opt-in pre-flight quota gates (`opencode-go`, `openrouter`) plus Antigravity quota summary used by the wait telemetry table.
- **`src/hermes-paths.ts`**: Platform-aware resolution of `HERMES_HOME`, Hermes binaries, databases, pending directories, Antigravity metadata, and the Python interpreter.

---

### 4.7 `src/index.ts` - MCP Server Entrypoint

Registers the MCP server (`name: "hermes-worker"`, `version: "1.0.0"`) over `StdioServerTransport` with five tools:
1. `hermes_dispatch`
2. `hermes_pending_writes`
3. `hermes_inspect_memory`
4. `hermes_worktree_action`
5. `hermes_list_sessions` (queries Hermes' session store for recent sessions, optionally filtered by project path).

---

## 5. Verification & Test Suite Requirements (`tests/*.test.ts`)

Use Node's native test runner (`node:test` and `node:assert/strict`). Ensure all handles, servers, timers, sockets, and subprocesses close cleanly in `try ... finally` or `t.after()`. `pnpm test` runs `node --import tsx --test tests/*.test.ts`.

1. **`tests/guardrails.test.ts`**: blocked path patterns, path escape/symlink checks, prompt secret scanning, and boundary injection.
2. **`tests/project-binding.test.ts`**: URI normalization and Antigravity-to-Hermes project resolution.
3. **`tests/hermes-cli-{snapshots,dispatch,turns,lifecycle,sessions}.test.ts`** (with shared `tests/git-fixture.ts` and `tests/hermes-cli-fixture.ts`): snapshot capture/diff/restore, dispatch lifecycle, verify command handling, session continuation, cancellation, and worktree handle validation.
4. **`tests/wait-telemetry.test.ts`**: wait CLI telemetry rendering, sentinels, exit codes, timeout/missing/abandoned records, and live log tailing.
5. **`tests/memory-manager.test.ts`**, **`tests/python-bridge.test.ts`**: `MemoryStore` inspection, pending-write diagnosis/salvage, and bridge records.
6. **`tests/exec.test.ts`**, **`tests/hermes-paths.test.ts`**, **`tests/log-tail.test.ts`**, **`tests/run-log.test.ts`**, **`tests/run-registry.test.ts`**, **`tests/quota-probe.test.ts`**: supporting module behavior.
7. **Build Gate**:
   - `pnpm install`
   - `pnpm run build` (zero TypeScript errors, emits `dist/index.js`)
   - `pnpm test`
