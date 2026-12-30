# Isolated Test Lab

The test lab runs the repository's non-mutation tests in a disposable git worktree, keeps the reports, and applies only the changes a reviewer promotes. It answers a different question than the normal suite: does the checkout survive a hard run without touching the author's working tree?

## Quick start

```text
/lab create
/lab run quick
/lab status
/lab diff
/lab promote
/lab destroy
```

The same flow is available through the `speckit-lab` tool:

| Subcommand | Effect |
|------------|--------|
| `create` | Creates a detached worktree under `.opencode/lab/sandboxes` and prepares dependencies from the lockfile |
| `run` | Runs a category or profile in the newest active sandbox |
| `status` | Shows the sandbox, its dirty files and its latest run |
| `diff` | Stages the sandbox, writes a patch under `.opencode/lab/patches` and shows the stat |
| `promote` | Applies the patch after explicit confirmation and only if HEAD still matches `baseCommit`; never commits |
| `destroy` | Removes the worktree after explicit confirmation; reports and patches stay |
| `prune` | Dry-runs or removes stale sandboxes, old reports and orphan worktrees |
| `baseline` | Stores the latest successful run as the baseline for its category or profile |
| `compare` | Compares the latest run against the stored baseline and writes JSON and Markdown reports |
| `list` | Lists the sandboxes known to this project |
| `help` | Prints the command and profile reference |

`create` can receive a label, and every command can receive a sandbox id. `run` uses the newest active sandbox when the id is omitted.

## Threat model

The lab assumes the code under test is untrusted but the author's checkout must stay untouched. Every sandbox action is audited, every child process runs a sanitized environment, package lifecycle scripts are disabled, hooks are neutralized, network access is blocked by default, and every path is validated before it is used. The worktree provider is process-level isolation, not kernel-enforced, so only code the reviewer trusts should run inside a sandbox. Because the worktree lives under `.opencode/lab/sandboxes`, a step can still reach the parent lab state such as `policy.json` through a relative path, and its `.git` file points into the shared repository metadata, so the worktree does not by itself protect lab state or git internals from same-user code; use a kernel provider for suspicious or untrusted work.

## Providers and the auto policy

Every sandbox records the provider that will run its steps, the workload trust level and the resolved execution policy, and the create audit line carries the resolver reason so the decision stays visible. `auto` is a selection policy rather than a provider, so `create` maps the workload trust onto a provider chain and takes the first entry that is available right now. A trusted repository resolves to the worktree, a suspicious fixture tries os-sandbox and then container with a visible fallback, untrusted code needs the container, and a hostile workload needs the vm provider that a later phase reserves. On Linux the os-sandbox provider wraps every step in user, network, pid and mount namespaces, so the network policy becomes kernel-enforced rather than a marker, and on hosts without those namespaces it reports unavailable instead of degrading. The container provider runs each step through docker with `--network none` and a mounted workspace, so untrusted code gets a disposable filesystem and network boundary whenever the docker daemon answers the availability probe. When a chain has no available entry, create fails with the reason instead of downgrading to a weaker isolation level, and an explicitly requested provider that is unavailable fails the same way. The available set is probed on every decision, so the policy evolves with the providers the host can actually run.

## Path safety

All lab state lives under `.opencode/lab/` inside the project, never in the system temp directory. Every directory is created with `0700` permissions and a local `.gitignore` keeps sandboxes, reports, baselines, registry, patches and audit out of git. Path primitives reject absolute paths, traversal segments, control characters, backslashes on POSIX, drive letter shapes, UNC targets and reserved Windows device names before any filesystem or spawn call, and on Windows a backslash path is normalized instead of rejected so both platforms guard the same fragment list. Real path containment re-resolves every component at the moment of use, so a junction or symlink that aims outside the workspace fails loud while a link that stays inside remains usable, and Windows junctions are covered by corpus tests on the Windows CI runner. The `resolveInside`, `assertInsideWorkspace`, `assertRealInsideWorkspace` and `safeSegment` helpers are the single place where path safety is enforced, so checks are not scattered across the core.

## Permissions, ACLs and ownership

POSIX directories under the lab home are created with `0700` and files with `0600`, so other local users cannot read a sandbox, its registry or the audit trail, and `verifyDirectoryUsable` refuses a tree that lost read or execute rights before the lab spawns anything inside it. On Windows the same calls degrade to the read only attribute because Node cannot set discretionary ACLs, so isolation there comes from the inherited ACL of the user profile, and the corpus asserts on the Windows runner that preparation still succeeds and leaves the directory writable so the degradation stays explicit instead of silent. Case sensitivity follows the platform too, POSIX treats `Marker.txt` and `marker.txt` as different files while Windows resolves them to the same one, and the containment comparison in `assertRealInsideWorkspace` therefore lowercases paths only on Windows. Ownership checks run on POSIX only, where every prepared directory and file must belong to the process user, while Windows has no uid and the tests gate on `process.platform`.

## Command execution

Every lab process spawns without a shell, so argv reaches the child literally on every platform and metacharacters inside a step never reach cmd.exe or bash. On Windows a bare package manager name or an explicit `.cmd` and `.bat` shim is resolved against PATH and PATHEXT first, a shim routes through `ComSpec` with one verbatim tail so the quoting rules of cmd.exe apply exactly once, and a real executable such as `git` or `node` keeps the direct spawn. The cmd route refuses percent signs and control characters before spawning because cmd expands environment variables even inside quotes and offers no reliable escape for them, the corpus proves that spaced and metacharacter arguments survive the round trip, and the smoke category picks `v2-smoke.sh` under bash on POSIX and `v2-smoke.ps1` under powershell on Windows.

## Environment sanitization

Child processes never inherit the parent environment wholesale. `safeLabEnvironment` composes the child environment from an explicit allowlist plus safe defaults, so secrets such as SSH agent sockets, cloud credentials, API keys, cookies and proxy variables never reach a sandbox command. The secrets policy is explicit and recorded on every sandbox as `none` or `allowlist`, and even an allowlisted key is dropped when it matches the deny list, so a policy can never widen access past the hard denied set. The lab marks itself with `OPENCODE_LAB=1` and `OPENCODE_LAB_NETWORK=none`, disables Husky, npm audit/fund, Playwright/Puppeteer browser downloads and git terminal prompts, and forces colour off for deterministic output.

## Package scripts off

Dependency installation runs with lifecycle scripts disabled (`--ignore-scripts` for npm and pnpm, `--ignore-scripts` or `--immutable` for yarn and bun). A lockfile alone does not prove install scripts are safe, so the lab forces package-script mode off by default and installs from the sandbox lockfile only when needed.

## Offline cache and approved registries

The offline policy is explicit and recorded on every sandbox as `offline` and `registries`. When offline is on, installs pass `--offline` to the package manager and rely on the local cache, and when a registry allowlist is set the lockfile is scanned before any install so a package resolved from an unapproved host fails loud instead of being fetched. An empty allowlist keeps the current behaviour and leaves dependency resolution unrestricted.

## Hooks and network guardrails

Git hooks are neutralized inside every sandbox by enabling `extensions.worktreeConfig` and pointing the worktree-scoped `core.hooksPath` at an empty local directory, so the override lives in the sandbox's own `config.worktree` and the checkout keeps its original hooks untouched. Every run re-applies that setting, so a tampered sandbox run cannot reactivate hooks before the next step executes. The network policy is explicit and recorded on every sandbox as `none` or `allowlist`; `none` is the default and the `OPENCODE_LAB_NETWORK` marker carries the decision to children, while an `allowlist` names the hosts that may be reached and is only honored by the process-level worktree provider, because kernel-enforcing providers block all egress and refuse to pretend otherwise. The `OPENCODE_LAB_NETWORK=none` marker and the default `denyNetwork` control express that sandbox runs should not open network connections, and any command line that mentions `sudo`, `docker`, `firejail`, `bubblewrap` or `systemd-nspawn` is flagged as needing a no-exec adapter before it can run.

## Kill switch

The lab has one switch that holds above everything else. `OPENCODE_LAB_DISABLED=1` in the environment wins over any file, and `disable` writes `.opencode/lab/policy.json` owned by the project with `0600` permissions. While the switch holds, `create` and `run` return a `Lab Disabled` safe no-op before anything is planned, loaded or spawned, so a hostile step list in the backlog never starts. `status`, `diff`, `promote`, `destroy`, `prune`, list and compare keep working, because shutting down must not strand state on disk. `enable` clears the file after the same explicit confirmation both subcommands demand, and every policy change appends a `lab_policy` event to the audit trail.

## Cross validation

The registry is rewritten by every lab action, so every command revalidates a registry entry before it acts on it. A read refuses an id outside `A-Za-z0-9._-`, a `sandboxRoot` that does not resolve into the project's `.opencode/lab/sandboxes` tree, or a fixture whose roots are missing, and the error names the file. `promote` runs a second cross check on the loaded entry, refuses a destroyed sandbox, and compares the recorded patch hash with the patch it is about to apply, so a tampered or stale registry entry cannot instruct promotion. `destroy` rechecks the containment itself before removing the worktree, so even a registry bypass cannot point `rm` at a host path. Promotion also records `lab_promoted` with the applied patch hash and the checkout head, which closes the audit gap between writing the patch and applying it.

## Limit enforcement

Every sandbox child runs through the same runner. Output is capped at 4 MB by default and a step may set `maxOutputBytes`, so a flooding test cannot exhaust memory. Timeouts kill the whole process group, which covers grandchildren spawned by the test. A step may also request `limits` with `cpuSeconds` and `memoryBytes`; on POSIX those wrap the command in `prlimit` so the kernel enforces the ceiling, and on any system where `prlimit` is missing the lab refuses the step instead of running unbounded, so limits never downgrade silently.

Windows cannot use prlimit, so a step that asks for kernel limits fails with an explicit message through the same runner path instead of running unbounded and the corpus proves that refusal on the Windows runner. Job Objects are the native Windows answer because they would carry hard cpu and memory ceilings, kill every assigned process when the last handle closes so a crashed lab leaves no orphans, and close the small race where a child spawned while a tree kill runs escapes the enumeration, but the Win32 calls sit behind a native boundary that Node cannot cross alone and the evaluated options are a small N-API addon, the koffi foreign function interface, or a PowerShell Add Type shim that spawns per child and depends on the compiler being present, so the lab keeps taskkill with the tree flag as the documented mechanism, which the cross platform corpus already proves kills grandchildren on the Windows runner, and adopts a Job Object binding only once a native dependency is approved.

## Audit trail

Every lab action appends one line to `.opencode/lab/audit/lab-audit.jsonl`: create, run, promote, destroy, prune and policy events. The audit directory and file are owned by the creating process, the file switches to read-only `0400` after each append, and the record carries the sandbox id, the isolation provider, the workload trust level and a timestamped chronology that a later session can read to reconstruct what happened. Audit events deliberately do not log the parent environment, so secrets never reach the trail.

## Categories and profiles

The integrity adapter discovers the repository through its package name or through `mutation-batches.json` plus `vitest.config.ts`. It exposes these categories:

| Category | Path |
|----------|------|
| `all` | The whole non-mutation suite |
| `unit` | `tools/test/unit` |
| `integration` | `tools/test/integration` |
| `property` | `tools/test/property` |
| `chaos` | `tools/test/chaos` |
| `concurrency` | `tools/test/concurrency` |
| `fuzz` | `tools/test/fuzz` |
| `snapshot` | `tools/test/snapshot` |
| `install` | `tools/test/install` |
| `manual` | `tools/test/manual` |
| `security` | `tools/test/corpus` |
| `smoke` | The real OpenCode 2 CLI smoke script, one script per platform, confirmation gated |

Profiles combine steps:

| Profile | Steps |
|---------|-------|
| `quick` | Unit tests |
| `standard` | Every non-mutation test, typecheck and language lint |
| `hard` | Full suite with coverage, shuffled order with a fixed seed, typecheck and lint |
| `soak` | Three shuffled full runs plus the static gates; heavy and confirmation gated |

The mutation suites stay out of every category and profile. The exact exclusions are:

- `**/*-mutation.test.ts`
- `**/*-mutation-*.test.ts`
- `**/*-kill-survivors.test.ts`
- `**/*-kill.test.ts`

The lab never starts Stryker, never reads a mutation score and never writes to `mutation-batches.json` or the Stryker configuration. The mutation workflow remains `/matrix` and `/baseline`.

## The attack corpus

The `security` category runs the corpus under `tools/test/corpus`, a collection of hostile fixtures the lab's own tests attack with. Traversal candidates, symlinks aimed outside the workspace, hardlink survival, a swapped symlink between two checks, environment leaks, shell metacharacters in argv, a patch with traversal targets, a rewritten registry, a rewritten lockfile, a lifecycle script payload, re-enabled hooks and flooding or runaway children each meet the exact guard that must refuse them. The corpus documents the live permissions without ever pointing at the host, so a regression in the security layer becomes a failing test with the attack that proves it.

## What the sandbox contains

`create` resolves the repository root with git, creates a detached worktree from `HEAD`, and then replays the checkout's uncommitted work:

- `git diff --binary HEAD` is applied to the worktree.
- Files reported by `git ls-files --others --exclude-standard` are copied with their executable bit, excluding the lab's own `.opencode/` state so it never lands in the sandbox.
- `node_modules` is linked from the checkout only when the lockfile matches. If the sandbox lockfile differs, or the checkout has no `node_modules`, the lab installs dependencies inside the sandbox with `npm ci`, `pnpm install --frozen-lockfile`, `yarn install` or `bun install --frozen-lockfile`. The checkout dependencies are never modified.
- The dependency decision is checked again before every run, so editing a lockfile in the sandbox triggers a fresh install. The output lands in `dependencies.log` inside the run report.
- The run uses `tools/lab/vitest.config.lab.ts`, which puts the Vite cache in `.lab-cache` inside the sandbox and coverage under the run report directory.

The sandbox does not copy ignored files other than the dependency tree it prepares. If a test needs an ignored local file, copy it into the sandbox manually; the lab does not guess which ignored files are safe.

A lockfile that someone rewrote after the sandbox was created is a tamper signal, not an update. The dependency decision compares the sandbox lockfile against the hash recorded at create time, and when the sandbox lockfile moved while no install inside the sandbox proves the change, the lab refuses with a clear error and leaves the checkout untouched.

## Promotion

`diff` stages only project files, excluding `node_modules`, `.lab-cache`, `coverage`, `reports` and `.opencode`, and writes a binary-safe patch under `.opencode/lab/patches`. It also shows the sandbox base commit and the current checkout HEAD. `promote` requires a prior `diff`, so the reviewed patch hash is recorded before promotion. It also requires a clean checkout, checks the patch with `git apply --check --3way`, applies it to the checkout, and leaves the result uncommitted. A conflict leaves the checkout unchanged and keeps the patch for inspection.

Promotion is tied to the reviewed base. If the checkout HEAD moved after `create`, `promote` writes the patch and refuses to apply it, because the change would land on code the reviewer never tested. Create a new sandbox from the current HEAD and review the new diff.

A sandbox becomes `promoted` and cannot be promoted twice. Destroy it and create a new sandbox for another change. `destroy` removes the worktree; the reports, patches and summary stay in `.opencode/lab/`, which is gitignored. A registry entry whose worktree disappeared can still be destroyed, which cleans the registry without touching the checkout.

## Sessions and checkpoints

A session keeps verifiable checkpoint history for one sandbox under `.opencode/lab/sessions/<id>/`. A session opens only for a registered live sandbox, and every session owns a read only `audit.jsonl` chronology plus numbered checkpoints under `checkpoints/`. Each checkpoint freezes the sandbox HEAD, hashes the staged patch with the same sha256 scheme promotion uses, carries its own integrity hash on disk with mode `0400`, and appends `lab_checkpoint` to the project audit and the session chronology.

`resumeSession` never trusts that history. It checks that the sandbox is still registered, is not destroyed and still exists on disk, that the current HEAD equals the checkpointed HEAD, and that the current patch hash equals the recorded one. Any drift fails loud and asks for a fresh checkpoint before the resume can go through, so a session reopens only over the exact state it saved.

`prune` covers sessions next to sandboxes. It removes expired sessions past the retention age, removes corrupt sessions whose checkpoints fail their integrity check, clears orphan session directories that no registry entry owns, closes sessions whose sandbox died, and appends a `lab_session_pruned` audit event. Sessions live on disk inside `.opencode/lab/` and need no extra tooling to inspect.

Sessions anchor the rest of the lab memory. Provenance ids attach tasks, patches, evidence and promotions to the session that produced them, the evidence graph rebuilds from those sidecars, staleness detection and compaction protect the history over time, and `analytics` reports over it, so the sections below read as one lifecycle rather than separate features.

## Lazy loading

`tools/lab/core/cache.ts` keeps run summary and run index reads in a process-local map that never persists to disk, so each process re-reads the disk on its own and no cache ever outlives the process. `readRunSummary` and `readRunIndex` serve cached values when present, and `writeRunSummary` invalidates both after writing the summary and its index entry.

`latestRunIndexEntry` returns the newest run from `runs/index.json` without reading any summary, and `formatRunIndexEntry` prints a compact summary of the index record, so `status` shows the latest run without loading the full payload. The heavy paths still read everything they need: `compare`, `baseline` and `run` use `latestRunSummary` and `readRunSummary`, and staleness detection reads run summaries through `readRunSummaryFresh` to see what is actually on disk right now.

## Context budget

`tools/lab/core/budget.ts` measures every lab result before it reaches the agent. `measureContextCost` counts the chars and UTF-8 bytes of the output and estimates tokens with the common four characters per token rule, then splits the output on blank lines and names the largest section as the main contributor.

The cap lives in `.opencode/lab/policy.json` as `contextTokenBudget`, defaults to `DEFAULT_CONTEXT_TOKEN_BUDGET` and accepts only positive integers, so a zero, a negative number, a fraction or a string falls back to the default. Every command returns its measurement in `metadata.contextBudget`, and `status` keeps the known `latestRunId` fields next to it, so a caller can see the cost of what it just received.

When a result would exceed the cap, the command refuses instead of truncating and returns `Lab Context Budget Exceeded` with the estimated tokens, the chars and bytes, the configured limit, the largest contributor and the policy file to edit. Nothing is trimmed silently, so a budget breach stays visible and the caller decides whether to raise the cap or narrow the command.

## Analytics

`tools/lab/core/analytics.ts` rebuilds the numbers from disk on every call. It walks the registry, reads every sandbox run directory with `readRunSummaryFresh`, and aggregates duration, failures, flakes, retries, selection averages, task evolution and estimated context cost, where cost is the token estimate of `formatRunSummary` for each run.

Regressions reuse the exact baseline gate. Each run is compared with `compareRunToBaseline` against the baseline stored for its adapter and selection, so the thresholds never diverge from `compare`. Sessions come from the session registry, while resumes and promotions come from the append only audit, which keeps the report honest even when a session sidecar is gone.

`lab analytics [session|run|all]` writes `analytics-<scope>.json` and `analytics-<scope>.md` under `.opencode/lab/reports/analytics` with `writeJsonAtomic` and `writeTextAtomic`, prints a compact summary, and the context budget wrapper measures that summary like any other result. A scope isolates its section and zeroes the other one, so a project with no runs or sessions still produces a full report of zeros.

## Manual red team in a disposable VM

The safe attack corpus under `tools/test/corpus` runs everywhere, but the deep manual block stays parked until a disposable virtual machine is available. That block runs escaped attempts against every provider, forges checkpoints and chronology files, replays resumes over tampered state and stresses the registry and audit files under hostile writes. Nothing in it targets third party infrastructure, and nothing in it runs on the day to day host, so the kit keeps shipping while the drill waits for a machine that can be thrown away afterwards.

## Provenance

Every lab artifact carries a stable id. Sessions, runs and sandboxes keep their existing lab ids, while `tools/lab/core/identity.ts` mints the ids the chain was missing for tasks, patches, evidence and promotions, each with a typed prefix and the same safe id rules as the rest of the lab. `reviewDiff` records `lastPatchId` on the sandbox, `promoteDiff` mints a promotion id and reports it next to the promoted patch id, and every run summary carries an `evidenceId` plus an optional `taskId` passed by the caller.

Relations live in an append only sidecar per session under `.opencode/lab/provenance/<session_id>.jsonl` held read only between appends, with the edge mirrored into the project audit as `lab_provenance`. Edges use four relations, `produced`, `tested`, `promoted` and `invalidated`. A session links itself to its sandbox when it opens, a run links the session to its run id and its evidence to the run, a promotion links the promotion id to the reviewed patch id, and destroying a sandbox invalidates the session edge. Sandboxes without an active session never write provenance files, so an empty provenance directory means exactly what it says.

## Evidence graph

`tools/lab/core/evidence.ts` rebuilds a graph from those sidecars on every read, so the graph is always derived and never stored twice. Nodes carry the entity id and its kind, resolved from the typed prefixes for task, patch, evidence and promotion ids and from the session registry, the sandbox registry and the run directory layout for bare lab ids. A bare id that resolves to nothing fails loud as a dangling reference, while typed prefixes are trusted on sight. Edges keep the sidecar they came from, so `graphBySession` scopes a report to one chronology and a graph built for one session never picks up a neighbour's edges.

Queries stay pure functions over the rebuilt graph. `graphSupports` returns the incoming tested and promoted edges that back an entity, `graphDependsOn` returns the outgoing edges it produced, and the `byRun`, `byPatch`, `byEvidence` and `bySession` filters keep multi session reports honest. `formatEvidenceGraph` prints nodes then edges in file order for review output.

## Staleness

`tools/lab/core/staleness.ts` detects stale evidence live on every read, so the answer always reflects the disk as it is now. A run goes stale when the repository head moved past the commit it proved, a run or its evidence file goes stale when the summary is missing or unreadable, a reviewed patch goes stale when its file is edited or lost after promotion, a baseline goes stale once `STALE_BASELINE_RUNS` newer runs exist for its sandbox, and a checkpoint goes stale when its session drifted from the state it captured. Findings carry the entity id, its kind, a reason and a timestamp, and every first sighting is journaled append only under `.opencode/lab/staleness/<sandbox_id>.jsonl` held read only between appends, mirrored into the audit as `lab_stale`, never deleted and never rewritten.

The `status` and `compare` commands print a stale evidence section with the live findings, so a review sees the truth even when the journal already recorded it. A resume refuses with guidance when the evidence file its checkpoint claims is gone, telling the caller to re-run the suite and take a fresh checkpoint before resuming.

## Compaction

`tools/lab/core/compaction.ts` compacts the bulky payload of two bundles on demand, never the parts that must stay whole. A session bundle compacts its session chronology: audit log lines keep their kind, session and status fields while long detail strings become their sha256 and size, and checkpoints stay untouched because their integrity depends on their bytes. A run bundle compacts the bulky raw step logs (`step-*.log`) and flake artifacts, while the run summary keeps every id and summary, so the evidence graph still resolves after compaction. Every compaction writes a `compaction.json` descriptor in the bundle root with the inventory of changed and preserved files and journals the compaction to the audit as `lab_compacted` with the compacted file names and bytes freed. Compaction is idempotent, so once `compaction.json` marks a bundle compacted further calls report no change and log nothing new.

## Reports

Each run writes:

```text
.opencode/lab/
  registry.json
  registry.lock
  <sandbox-id>/
    diffs/diff-<id>.patch
    runs/<run-id>/
      summary.json
      dependencies.log
      step-1.log
      unit.json
      coverage/coverage-summary.json
  audit/lab-audit.jsonl
```

`summary.json` carries the selection, exit status, step results, test totals, coverage totals and the slowest tests. `dependencies.log` exists when a run installed dependencies inside the sandbox. The tool prints the summary path, so a later session can read the evidence without rerunning the suite.

Registry writes take a short-lived lock at `.opencode/lab/registry.lock`, so two tool calls cannot silently overwrite each other's sandbox entry. The lock is released after each write and stale locks are removed after 30 seconds.

## The generic node adapter

When the project is not the integrity kit but has a `package.json`, the lab uses the node adapter. It maps `test`, `typecheck`, `lint` or `lint:lang` and `test:coverage` scripts to categories, and runs `quick`, `standard` or `hard` profiles with the scripts that exist. It detects npm, pnpm, yarn and bun from the lockfile.

The adapter contract lives in `tools/lab/core/types.ts`: a category list, a profile list, an exclusion list and a `plan` function that returns commands. A new adapter belongs in `tools/lab/adapters/` and is selected in `tools/lab/adapters/index.ts`.

## Registry pruning

`prune` is a dry run unless `confirmed: true` is passed. It marks missing worktrees as destroyed, removes destroyed entries older than the retention age, deletes their reports, and removes orphan worktrees under the lab root. Active and promoted sandboxes are never removed. Prune also appends a `lab_pruned` audit event with the removed, marked destroyed and orphan worktree ids.

## Baselines and regression gates

`baseline` stores the latest successful run for a category or profile. `compare` measures the latest run against that baseline and writes JSON and Markdown reports under `.opencode/lab/reports`. The gate fails on new failures, increased skips, dropped test counts, coverage drops larger than 0.5 points and steps that regress from passed to failed. Duration and slow tests are warnings.

## Flake detection

Failed Vitest steps can rerun only their failed files. The first rerun uses the original seed; if it passes, a second rerun uses a different seed and shuffled order. The result is classified as `real`, `order-dependent`, `flaky` or `inconclusive`. Soak runs continue after a flaky or order-dependent failure and stop after a real failure.

## Limits

- The worktree separates the run from the checkout; it is not a security sandbox. Only run code you trust.
- The MVP requires git. A project without git metadata gets a clear error instead of a copy mode.
- The lab prepares dependencies only from a supported lockfile or a matching checkout tree. If neither exists, install manually inside the sandbox.
- Dependency installation needs the package manager and access to the network or a warm cache. If it fails, the run stops before the tests and points to `dependencies.log`.
- The smoke category depends on the local OpenCode installation and picks the script that matches the platform.
- The lab does not replace the normal suite, the install workflow or the mutation workflow. It gives those layers a disposable place to run under pressure.
