# hermes-worker

MCP bridge that lets Antigravity dispatch implementation, refactor, test and audit tasks to
Hermes Agent, with guardrails and review built in.

## Build

```bash
pnpm install
pnpm run build     # emits dist/
pnpm test          # node --import tsx --test against tests/*.test.ts
```

`pnpm run start` serves the built server over stdio; `pnpm run dev` runs it from source.

## Tools

| Tool | Purpose |
|---|---|
| `hermes_dispatch` | Run a task on Hermes directly in the repository checkout Antigravity has open. Snapshots the working tree before and after the run and returns the diff of exactly what Hermes changed, the session id, tool summary, DeepSeek reasoning and any staged memory writes. Multi-turn via `conversationId`, `resumeSessionId`, `newSession` and `maxCompacts`; `verifyCommand` feeds a failing check back as the next turn's task; `readOnly` and `allowedPaths` constrain which files may be modified. |
| `hermes_pending_writes` | `list` / `preview` / `diagnose` / `salvage` / `approve` / `reject` against Hermes' `write_approval` queue. |
| `hermes_inspect_memory` | `MEMORY.md` / `USER.md` contents, entry counts and character usage, gate state, queue depth. |
| `hermes_worktree_action` | `list` discovers recorded runs for a repository (`running`, `abandoned`, `completed`, `cancelled`) with their `runHandle`, status, `changesKept`, diff totals, verification status, and `waitCommand` (for `running` runs); `inspect` returns read-only run state (`status`, tree SHAs, `diffStats`, `summary`, `verification`, `changesKept`) and optional isolated `diff` (`includeDiff`, `paths`); `discard` reverts the checkout to the tree the run started from, scoped to the run's own changes (or to selected `paths`, refreshing `afterTreeSha`/`diffStats` when other edits remain); `cancel` stops a live run's process tree, interrupts its Hermes Gateway turn and waits for the session to go idle, then reverts the same way. |
| `hermes_list_sessions` | Recent Hermes sessions, optionally scoped to a project path. |

## How a dispatch runs

1. The prompt is scanned for credentials and any `allowedPaths` patterns are validated upfront;
   anything that looks like a token/private key or an invalid pattern (absolute path, `..`
   traversal, or malformed glob) aborts before git is touched.
2. The git toplevel pins the repository root, and the checkout is matched against existing Hermes
   projects by path. When absent, `hermes project create` is run only if an Antigravity project
   matches (via `conversationId`, `project`, or workspace folder); a `cwd`-only dispatch with no
   matching Antigravity project skips provisioning (`dispatchHermesTask` does not pass
   `allowProvision: true`).
3. Before touching the checkout, stale run artifacts are pruned and a per-checkout reservation is
   acquired; if another live run already owns the same repository root, the dispatch is refused with
   that run's `runHandle`, `waitCommand`, and `cancel` command so overlapping runs cannot corrupt
   each other's snapshots or rollbacks. The working tree is then captured before the run
   (`baselineTreeSha`) and after each turn (`afterTreeSha`) as git tree objects through a throwaway
   index, so the caller's own `.git/index` is never touched. Tracked changes and untracked files are
   part of both snapshots (blocked secret paths are skipped), so
   `git diff --binary --no-renames <baselineTreeSha> <afterTreeSha>` reports strictly what Hermes
   changed without re-reporting the caller's in-progress edits or pulling in later working-tree
   changes.
4. `hermes --usage-file … chat --query-file … --format stream-json --in <repository> -c "<title> #<runId>" --create-if-missing
   --yolo --source gui --provider <provider> --model deepseek-v4.1-flash --reasoning high` runs the
   turn directly in the checkout on the shared gateway, so Desktop streams it live (`--usage-file`
   sits before `chat` because Hermes rejects it after the subcommand). `provider` defaults
   to Hermes `config.yaml` `model.provider` (falling back to `opencode-go`), and `model`/`reasoning`
   default to `deepseek-v4.1-flash`/`high`; the caller can override all three per new session. A fresh session's
   title carries the run id, because `-c <title> --create-if-missing` resolves an existing session with
   the same title first: without the suffix a reused name (or `newSession: true`) would attach to an
   older session instead of starting a new one. A requested reasoning level the provider clamps (e.g.
   `ultra` -> `xhigh`) is named in a `[Hermes:Warn]` line and in the dispatch warning.
5. A second turn of the same conversation resumes the session the last turn left behind and is told
   what changed under it since then. `resumeSessionId` continues a specific session, `newSession`
   starts fresh, and a session compacted `maxCompacts` times is rotated into a fresh session carrying
   a handoff note. With `verifyCommand`, the command runs in the checkout after every turn (up to
   `maxTurns`, default `3`, clamped to `1..10`, with a 15-minute timeout per verification run) and a
   failing exit is fed back as the next turn's task until it passes, hits `maxTurns`, times out, or
   the turn itself fails without a resumable session.
6. If the active provider falls back to a different model (detected via an early turn-1 fallback
   abort, `fallbackActive` in the session record, or a usage ledger naming a model other than the
   requested one), the dispatch fails closed: `success: false`, `modelFallback: true`, and a
   `warning` naming the fallback model and provider. The run's changes are reverted and the
   conversation binding is cleared, so Antigravity never sees fallback-model output presented as
   work from the pinned model.
7. Modified files are checked against the guardrails (and, when set, `readOnly` forbids any file
   modification while `allowedPaths` restricts edits to matching repo-relative prefixes or globs).
   A violation reverts the run's own changes and reports the offending paths in `violations`; an
   empty run leaves the checkout as it was. Otherwise the changes stay in the checkout, and
   `hermes_worktree_action action=discard runHandle=agy-<runId>` reverts exactly those changes.
8. The conversation binding records the tree the turn ended on, so the next turn resumes against it
   (skipped and cleared when a run is reverted). The same post-run attribution check reports `model`,
   `provider` and `modelFallback`: a fallback fails closed as in step 6 (`success: false`, changes
   reverted, `warning` naming the fallback model), and a run whose answering model cannot be
   verified from either the usage ledger or `state.db` also fails with a `warning`.

`--source gui`, not `antigravity`: the gateway only admits its own surface vocabulary
(`cli`, `tui`, `gui`, `acp`, `tool`, `oneshot`) and refuses anything else, while `oneshot` would
hide the session from Desktop pickers.

## Watching a run

Every dispatch writes a human-readable tail to `<tmpdir>/hermes-worker-runs/<runId>.log`
(`RUN_STATE_DIR` in `src/run-registry.ts`, not an environment variable) as Hermes emits
events: `[Hermes:Start]`, `[Hermes:Tool]`, `[Hermes:Exec]`, `[Hermes:Result]`, `[Hermes:Step]`,
`[Hermes:Output]`, `[Hermes:Subagent:<shortId>]`, `[Hermes:Stderr]` and `[Hermes:Warn]`. A read or search result is dropped because its
`[Hermes:Tool]` line already names what was read; a terminal call emits one `[Hermes:Exec]` line
rather than both a Tool and an Exec line. Hermes' `tool_call_id` and name-only result events are
correlated for suppression, and JSON-encoded result envelopes are unwrapped before clipping. Child
stderr lines (retries, provider errors) are forwarded clipped and deduplicated; the `Session:`
and `session_id:` framing lines are not. `wait.js` prints a throttled `[Hermes Worker] still running, <n>s elapsed, no
new log output.` heartbeat during silent stretches (30s default, `HERMES_WAIT_HEARTBEAT_MS` override). Running the
`waitCommand` from a `status: 'running'` answer streams those lines live, then prints a telemetry
table and one sentinel line:

```
[Hermes Worker] Tailing run 20261108234625-4u18...
[Hermes:Step] Planning the change
[Hermes:Exec] pnpm test
[Hermes:Result] c1 -> 67 tests passing
[Hermes Dispatch Telemetry] SUCCESS
| field | value |
| --- | --- |
| run | 20261108234625-4u18 |
| duration | 22.4s |
| tools | 2 |
| subagents | 1 |
| model | deepseek-v4.1-flash (opencode-go) |
| tokens | input 111 · output 22 · cache_read 7 · reasoning 0 · total 140 |
| cost_usd | 0.000312 |
| opencode | monthly 47% · weekly 12% |
| agy_quota | gemini-argon-wtu-weekly 3% @ 2026-11-14T10:09:42Z · gemini-weekly 16% @ 2026-11-14T10:12:32Z |

<<<HERMES_DISPATCH_COMPLETE:20261108234625-4u18>>>
1 file(s) changed in /home/user/project in 22.4s. Revert with hermes_worktree_action action=discard runHandle=agy-20261108234625-4u18. [session: sess-1] [tokens: 140]
```

The `opencode`, `openrouter` and `agy_quota` rows come from probes that spend no model tokens. When
the run used `openrouter`, the `openrouter` row queries OpenRouter's `GET /api/v1/key` for key
budget or free-model daily quota; otherwise the `opencode` row reads the Go usage endpoint, falling
back to the key statuses in `$HERMES_HOME/auth.json`. The `agy_quota` row reads Antigravity's
`RetrieveUserQuotaSummary` over loopback Connect-RPC
(`ANTIGRAVITY_ENDPOINT_URL`/`ANTIGRAVITY_CSRF_TOKEN`, else the daemon's `hub_*.json` descriptor,
else process discovery). Any row is omitted when its probe finds nothing.

The sentinel is emitted on every path (success, failure, timeout, and crash) so a caller can tail
the command instead of guessing a timeout. `<<<HERMES_DISPATCH_FAILED:<runId>>>` replaces the
`COMPLETE` form when the run did not succeed. After the sentinel, the wait CLI also prints
`[Hermes Summary]` when the run returned a summary, and `[Hermes Result Detail]` when any of
`Warning`, `Detached`, `Files Changed`, `Diff Stats`, `Verification` or `Pending Writes` (up to
10 entries) are present, followed by the verdict message. Sentinel prefixes inside `summary` and
`message` are defused so model-authored text cannot spoof the verdict line. The wait CLI prunes
both the log and the state file when a run finishes with no kept changes, and retains the state
record when `changesKept` is true (so `hermes_worktree_action action=discard` can revert it) or
when the run was cancelled (so a retry of `cancel` can still interrupt the Gateway and revert the
checkout).

## Quota providers & gates

Pre-flight quota gate refusals are **opt-in**: dispatches do not probe or refuse unless
`enforceQuotaGate: true` or `HERMES_QUOTA_GATE=1|true|yes|on` is set (`ignoreQuotaPace: true`
always overrides). When blocked, the dispatch throws an error rather than emitting a warning. The active provider is auto-detected from the resumed session's frozen
`provider`, else `options.provider`, else Hermes `config.yaml` `model.provider`, falling back to
`opencode-go`.

- Each verified provider lives in its own module under `src/quota-providers/` and is registered in
  the static `QUOTA_PROVIDERS` map in `src/quota-providers/index.ts`.
- **Never guess providers:** do not write speculative usage endpoints, payload parsers, or
  free-model naming patterns from docs or assumptions alone. Only add a provider probe after
  verifying it against a live response (or a captured sample). Unknown and unverified providers
  return `null` from `getQuotaProvider()` and fail open with no network calls and no fake metrics.
- Credentials for the quota probes are read from the environment, then from `$HERMES_HOME/.env`:
  `OPENCODE_GO_API_KEY` for `opencode-go` (the environment also accepts `OPENCODE_API_KEY`; the
  `.env` fallback only reads `OPENCODE_GO_API_KEY`), and `OPENROUTER_API_KEY` for `openrouter`.
- Thresholds: `HERMES_MAX_MONTHLY_PACE_PCT` caps the `opencode-go` monthly pace forecast (default 110)
  and `HERMES_OPENROUTER_MIN_REMAINING_USD` sets the `openrouter` budget floor (default 0).
- Free models (`free` or a `-free`, `:free` or `/free` suffix on `opencode-go`, `:free` or
  `openrouter/free` on `openrouter`) skip paid pace/spend gates. On `opencode-go`, they bypass the
  gate immediately; on `openrouter`, they still enforce `free_model_daily_requests` when reported
  and refuse the dispatch once `remaining` hits `0` unless `ignoreQuotaPace: true` is set.

## Requirements

- Node 26 (uses `node:sqlite`).
- A local Hermes install (`HERMES_HOME`, default `%LOCALAPPDATA%\hermes` on Windows or `~/.hermes`
  on POSIX). The interpreter is discovered from the PM dependency environment and probed for
  `tools.write_approval`; override with `HERMES_PYTHON`.
- Optional overrides: `HERMES_BIN` (Hermes CLI path, otherwise `<HERMES_HOME>\bin\hermes.exe` on
  Windows or `<HERMES_HOME>/bin/hermes` on POSIX), `HERMES_MAX_COMPACTS` (default compaction limit,
  2), `HERMES_WAIT_MISSING_GRACE_MS` (wait CLI grace for a missing run record, default 3000) and
  `HERMES_WAIT_HEARTBEAT_MS` (wait CLI silent-stretch heartbeat interval, default 30000). Quota
  gate overrides (`HERMES_QUOTA_GATE`, `HERMES_MAX_MONTHLY_PACE_PCT` and
  `HERMES_OPENROUTER_MIN_REMAINING_USD`) are described in [Quota providers & gates](#quota-providers--gates).

## Registering with Antigravity

Add to `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "hermes-worker": {
      "command": "node",
      "args": ["/path/to/hermes-worker/dist/index.js"]
    }
  }
}
```

`scripts/mcp-probe.mjs` performs a handshake, lists the tools, calls the read-only ones and checks
that the worktree guard refuses an unknown run handle:

```bash
node scripts/mcp-probe.mjs /path/to/hermes-worker/dist/index.js /path/to/target-repo
```
