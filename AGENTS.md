# Repository instructions for agents

## Workspace and scope

- Shared project skills live in `.agents/skills/`. Maintain them there; `.claude/`
  is ignored local configuration and state, not a second source of skill instructions.
- Work on branches in the canonical checkout. Do not create worktrees, secondary
  clones or repositories, or replace mounted directories with junctions/symlinks.
- When another session owns the canonical checkout (a live `ci-artifacts/workflow.lock`
  owner, recent reflog activity or a running session there), do not switch its
  branch. Claude Code may then use its own worktree isolation based on `origin/main`;
  any runtime proof uses disposable Docker fixtures, not the development cluster.
- This checkout is a live development bind-mount source. Check `git status` and
  coordinate ownership before branch changes, runtime builds, deployment or restarts.
  Subagents must not switch the shared branch.
- Scope operations to this deployment's resolved containers/volumes. Never modify
  another cluster or assume an external volume belongs to this one.
- Preserve existing saves, player state and original failure artifacts. Use
  disposable Docker fixtures for destructive acceptance.
- Keep unrelated changes and credentials out of commits. Leave lockfiles unchanged
  outside authorized dependency updates. Use `tools/check-pr-scope.ps1` before
  editing and before preparing a PR. It compares with the open PR's base; pass
  `-Base <branch>` for stacked work that has no PR yet.

## Build and deployment

The maintained procedures are [development workflow](docs/developers/workflow.md)
and [setup](docs/developers/setup.md). Human readers do not need this file.

- Use `tools/clusterio/build-plugin.ps1` for build/lint/test containers. For checks,
  specify an output directory under `ci-artifacts` so compilation does not replace
  the running plugin. Do not install/prune packages in the live plugin mount.
- Use `tools/clusterio/deploy.ps1` for development deployment. Lua/plugin scopes
  preserve saves by default; cluster scope preserves volumes. Only `-ResetSaves`
  and `-ResetData` select destructive resets. These switches require explicit
  authorization for disposable state.
- Matching Node, web and Lua changes need corresponding reloads. Check loaded
  versions and relevant behavior before describing source edits as deployed.
- Respect `ci-artifacts/workflow.lock`. After a crash, verify the owner process
  has stopped before removing that specific lock.
- Use `tools/clusterio/rcon.ps1`; personal shell aliases are not prerequisites.
- Start a new PowerShell process with `pwsh -NoProfile -File` so no personal
  profile runs before the script.
- The development containers are `surface-export-*`; `atlas-*` is an unrelated
  cluster (controller port 8090, game port 34300). Resolve container names and
  volume ownership before acting. Hostnames are not Docker container names.
- The development `external_plugins` mount must be writable: the base entrypoint
  installs dependencies there. Pin an immutable image revision (`.rN` in current
  images), not `latest` or a bare version that can move on rebuild.
- Prefer PowerShell for Docker commands. Git Bash/MSYS can rewrite Linux paths;
  use a quoted `sh -c` command when that shell is unavoidable.
- Web publication preserves old hashed assets for cached controller manifests.
  Package acceptance uses `tools/release/stage-package.mjs` to include only the
  current manifest's assets. Do not prune the live asset directory during builds.

## Browser credentials and guarded tools

For automated login, run `node tools/clusterio/serve-admin-token.mjs`. It prints
a single-use, expiring loopback URL, not the token. Use the supported browser
automation workflow to consume it directly into the login state; never return
the response body, credentials or localStorage contents to a tool transcript.
Verify authenticated state or token length only. Do not bypass browser tool
restrictions. `get-admin-token.ps1` prints the token and is for a human pasting
into the login form, not an agent's captured shell output.

| Tool | Requires | Produces | Does not |
|---|---|---|---|
| `node tools/surface-export/probe-transfer.mjs --fixture 21 [--lua "<preparation>"] [--keep]` | Running test cluster whose two servers are linked, and named fixture | Clone transfer, validation and cleanup observations | Authorize modifying the original fixture or prove every platform |
| `node tools/clusterio/ctl.mjs [--cluster dev\|<name>] [--write] <clusterioctl args>` | Development controller container; for a remote cluster, its entry in the ignored `tools/clusterio/remote-clusters.local.json` | clusterioctl output from that controller; read-only commands unless `--write` | Print tokens, authorize a change on a shared or production cluster, or bypass controller permissions |
| `node tools/clusterio/ctl.mjs [--cluster dev\|<name>] [--write] cluster-pause status\|pause\|resume [--watch]` | The `plugins/cluster_pause` plugin loaded on that controller (the development cluster does not load it); `--write` for pause and resume | Phase, online players per instance, named holds and paused instances as JSON; pause starts draining at once, resume unpauses every instance | Pause while anyone is online or an instance state is unknown, prove the engine applied the pause, stream `--watch` live through ctl.mjs (output arrives when the command exits), or authorize pausing a shared or production cluster |
| `node tools/clusterio/reconcile.mjs plan\|apply --cluster <dev\|name> --desired <file> [--yes] [--restart]` | Desired-state file (e.g. `tools/clusterio/desired/vm.json`); mod ZIPs in `docker/seed-data/mods`; cluster access as for `ctl.mjs` | Exact clusterioctl actions for stored mods, the desired mod pack (also set as the controller default pack), controller, host and instance config, and the gateway links (`gatewayLinks`, the complete set of linked server pairs); `apply --yes` runs them and reports configuration and runtime separately (exit 0 converged, 4 restart pending) | Replace a stored mod version, set empty values, restart stopped instances, verify what running games loaded, or authorize applying to a shared or production cluster |
| `node tools/clusterio/set-discord-token.mjs [--cluster dev\|<name>]` | `DISCORD_BOT_TOKEN` (optionally `DISCORD_CHANNEL_ID` or `DISCORD_CHANNEL`) in the ignored `.env`; the `discord_bridge` plugin on the cluster; cluster access as for `ctl.mjs` | `discord_bridge.bot_token` and `channel_id` on that controller; prints only the token length | Print or copy the token, create the Discord bot, or check that Discord accepts it |
| `node tools/surface-export/prepare-world.mjs --instance <name> (--dry-run \| --yes) [--cluster dev\|<name>] [--radius-chunks 6] [--planet <name>]` | Reachable cluster; a running instance whose plugin applied its planet policy, or `--planet` when none is applied; `--yes` to destroy | Chunks within the radius of 0,0 generated in one blocking call (a dry run too, on an existing surface), enemy-force military targets and demolishers there destroyed on `--yes`, the area charted, and a JSON report with found/destroyed/remaining per kind, the free arrival position and the generate time; exit 3 while hostiles remain or no position exists | Prepare technology or starter inventories, touch other surfaces, remove a demolisher whose body lies outside the radius, keep the area clear afterwards, save the game, or authorize a run on a shared or production cluster |
| `node tools/surface-export/player-state.mjs --player <name> [--cluster dev\|<name>] [--out <file>]` and `--diff <before> <after>` | Reachable cluster with running instances | One player's body, gear, grids, platform and passenger/arrival records per instance; item totals and conservation verdict | Read an offline player's body, change state, or prove where unreadable items went |
| `node tools/surface-export/platform-state.mjs [--cluster dev\|<name>] [--instance <name\|id>] [--platform <name>] [--no-cargo] [--json] [--out <file>]` | Cluster access as for `ctl.mjs`; running instances that load the `surface_export` module; `instance send-rcon` used only for reads, addressed by instance id | For each player-force platform on each running instance (or the one named): state, location, schedule records, the lock at its index checked against the platform's identity, destination holds, the stored route alert and, unless `--no-cargo`, entity count, cargo pods and item totals; a table, or JSON with `--json` and in `--out`; exit 1 when an instance is unknown or not running, lacks the module, a query fails, no instances are listed or a named platform is found nowhere | Change game state, count items on belts, in inserter hands, on the ground or in departed pods, count fluids, read instances at the same instant, avoid the cost of the cargo count, one full entity scan per platform in a single tick, which can stall the game (`--no-cargo` avoids it), read lock, hold or alert state through a module interface (it reads `storage`), or authorize running on a shared or production cluster |
| `node tools/surface-export/planet-directory.mjs [--cluster dev\|<name>] [--json] [--out <file>]` | Node 24 or newer; cluster access as for `ctl.mjs`; `instance config list` for every instance; for the game side, running instances whose module has the `get_planet_directory_json` remote, read through `instance send-rcon` by instance id | Per instance its configured planets, default and disabled planets and the planets the controller lists for it; for a running game the module's own planet directory (each planet's route status, target and reason), Gateway targets, unlocking technologies, module version and connected player count; planets listed by no server or several and servers whose applied policy differs from their configuration are flagged; exit 3 when every instance was read and something is flagged; exit 1 when a configuration or game could not be read, an instance is not running, or no instances are listed | Change configuration or game state, evaluate availability or routing itself, print settings other than `instance.name`, `surface_export.load_plugin` and the three planet settings, read instances at the same instant, decide whether a flagged planet matters, check that the controller pushed the current directory, or authorize running on a shared or production cluster |
| `node tools/surface-export/route-flight.mjs --from <instance> --to <instance> --planet <name> (--dry-run \| --yes) [--cluster dev\|<name>] [--allow-remote] [--shorten-flight] [--timeout-seconds 300] [--allow-players] [--keep] [--remove-on-failure] [--out <file>]` | Node 24 or newer; cluster access as for `ctl.mjs`; two running instances on the same module version with the `get_planet_directory_json` remote; `--dry-run`, or `--yes` (which takes the workflow lock), plus `--allow-remote` off dev and `--allow-players` while anyone is connected to either instance | Preconditions read from each instance's planet directory and the controller's gateway links (READY on a dry run, exit 3 when unmet); with `--yes`, one throwaway `route-flight-<hex>` platform created on `--from` with known cargo, given a stop at the planet and followed through the Gateway transfer, with timed observations, the controller's transfer record, absence on `--from`, presence on `--to` and a hub, thruster and item census on both sides; the platform is removed through the guarded probe cleanup after a PASS or a failure before any transfer started, otherwise kept and named (`--keep` always keeps it; `--remove-on-failure` removes a completed transfer's destination copy); exit 0 PASS, 1 FAIL, failed cleanup, an unknown or unreachable cluster or a held workflow lock, 2 usage or a refused cluster | Unlock, research or reconfigure anything to meet a precondition, retry or re-send a transfer, unlock a platform, clear a protection, remove a platform that is locked, mid-transfer, on both instances or not this run's `route-flight-<hex>`, remove the source copy once a transfer may have started, compare fluids or tiles, keep players from joining mid-run, prove a natural-speed flight with `--shorten-flight`, or authorize a run on a shared or production cluster |
| `node tools/tests/testkit/cli.mjs mutation --file <path> --find "<text>" --replace "<text>" [--baseline]` | Committed clean canonical source; eligible non-Lua file | Test verdict and restored source | Authorize mutating a live guard; use isolated execution or test doubles for those |
| `node tools/tests/testkit/cli.mjs mutation --lua --cases <file.json>` (or `--file --find --replace --test`) | Docker; committed exported paths (module/, gateway mod source, tests/) | KILLED/SURVIVED/INVALID/NOT APPLIED per case after a green baseline, from a read-only `git archive` copy | Modify the working tree or live mount, test uncommitted edits, or prove engine behaviour |
| `pwsh -NoProfile -File tools/tests/measure-rig.ps1 -Action run -PluginPath <isolated-package>` | Built package outside the live plugin mount, Docker | Disposable `sx-measure-*` observations and teardown | Measure the deployed development cluster |
| `node tools/clusterio/cluster-report.mjs [--since 15m\|all] [--lines 20] [--out <file>] [--json]` | Docker; the `surface-export-*` containers | One read-only report: container state and image, seeding marker, instance and host lists, warn/error records from every Clusterio log and container stdout in the window grouped by repeated message, each instance's Factorio log tail, and an ATTENTION list (unhealthy containers, incomplete seeding, duplicate or unassigned instances); exit 1 when a source could not be read | Search past the bounded line window, time-filter Factorio logs, change state, or prove that an empty window means nothing happened |
| `node tools/clusterio/tick-liveness.mjs` | Reachable configured cluster | External tick samples and liveness classification | Measure client FPS or isolate a stall's cause |
| `node tools/clusterio/online-players.mjs [--cluster dev\|<name>] [--json] [--require-empty]` | Cluster access as for `ctl.mjs`; `instance list`; one fixed read-only Lua command per running instance through `instance send-rcon` | Each instance's status and, for each running instance, its connected player names and whether its game is tick-paused, as a table or JSON; exit 0 with players online unless `--require-empty` is given, which makes that exit 3; exit 4 when an instance's state is unknown (or, with `--require-empty`, no instances are listed), 1 when the instance list cannot be read | Run a command given on the command line, change game state, count an unreadable, starting, stopping, unassigned or unknown instance or an empty instance list as nobody online, see players who join after their instance was read, or authorize stopping or deploying a cluster |
| `node tools/clusterio/run-lua.mjs --instance <name\|id> --file <path.lua> --write [--cluster dev\|<name>] [--set KEY=value ...] [--json] [--out <file.jsonl>]` | Cluster access as for `ctl.mjs`; a running instance; the Lua chunk in a file; `--write`, because the same `instance send-rcon` that `ctl.mjs` gates can change game state | The chunk run once with each `@KEY@` replaced by the raw `--set` text; its first return value as JSON (exit 0), the lines it printed, a Lua error, a reply without a result or a send failure as `{ok: false, error}` (exit 1), and one JSON line per run appended to `--out`; exit 2 before anything is sent for usage, a missing `--write`, a placeholder problem, a command over the byte limit or an `--out` that cannot be appended; exit 5 when the command was sent but its `--out` record was not written | Read Lua from the command line, run without `--write`, escape `--set` values, split or truncate a command over the byte limit, return Lua objects, tell whether the chunk ran after a timeout or lost reply, retry, undo what the chunk changed, or authorize running it on a shared or production cluster |
| `node tools/clusterio/loaded-build.mjs [--cluster dev\|<name>] [--json]` | Development controller container (it runs clusterioctl for both modes); cluster access as for `ctl.mjs`; `instance send-rcon` used only to read two remote interface members; for dev, the checkout named by the controller's compose `working_dir` label | Per instance (by id) the module version and build id its running game reports against the expected build (dev: that checkout's `module/build-id.lua` and `package.json`; remote: the surface_export version in the controller's plugin list, fetched over HTTP) as MATCH, MISMATCH, UNREADABLE or REPORTED; a stopped or otherwise not running instance is UNREADABLE; exit 1 on any MISMATCH or UNREADABLE or no instances, 3 when something was only reported (as on a remote cluster whose plugin list cannot be fetched) | Wait for, start or restart instances, change game state, compare build ids on a remote cluster, or prove which saves or plugin code the hosts loaded |
| `pwsh -NoProfile -File tools/tests/cleanup-test-surfaces.ps1 -DryRun` | Resolved test-cluster scope | Planned test-surface cleanup | Authorize bypassing transfer protections; inspect before a mutating run |
| `pwsh -NoProfile -File tools/shared/rebase-stacked.ps1 -OldBaseTip <sha> [-Push]` | Clean canonical branch and known former base tip | Rebased stack and optional push | Resolve conflicts or authorize a merge |
| `node tools/tests/testkit/cli.mjs inspect`, `log`, `check --live` | Arguments shown by the selected subcommand; cluster for live queries | Payload/query-path evidence | Prove restoration from a field's presence; an invalid query is not an absent field. Live checks can export fixtures |

Use `git config core.hooksPath .githooks` when setting up this checkout's hooks.
The commit-msg hook refuses agent session links and attribution. The post-commit
hook incrementally updates an existing graph; inspect
`graphify-out/update.log` if it fails. The graph is a navigation aid, not evidence
of current runtime behavior. Never use `|| fallback` for branch operations.

## Evidence and data integrity

Apply [.agents/skills/di-change/SKILL.md](.agents/skills/di-change/SKILL.md) to cargo,
identity, ownership, validation, deletion, recovery or mutating fault-hook changes.
Ordinary prose and unrelated UI/tooling changes do not require its full live ladder.

- Reproduce the symptom before implementing a speculative diagnosis. Inspect the
  full response/state family, including missing, late, duplicate and ambiguous replies.
- Look up Factorio API members at the pin. The testkit API lookup checks availability;
  valid API shape does not prove a reconstruction algorithm. Check Factorio runtime
  capabilities before introducing third-party Lua dependencies.
- Compare physical source/destination cargo and fixture state independently. The
  validator is not its own oracle. Do not subtract loss from expectations or weaken
  an assertion to match the result.
- Preserve canonical operations and persistent platform identity. Names and local
  indexes alone do not authorize deletion, unlock or replay.
- Missing/pruned status or a lost acknowledgement is uncertainty, not permission to
  import again. Keep active/unresolved ownership through queue waits and restarts.
- Belts can move between callbacks. Verify boundaries before splitting capture,
  restoration or validation. Selected entity disabling is not a frozen world.
- Measure milliseconds on local clocks. Exact ticks describe scheduling; do not
  convert them into stall time or align unrelated process clocks.
- Keep controls, original failures, raw measurements and fixture/version scope.
  Distinguish unit simulation, engine observation, deployment and published artifacts.
  An unexplained improvement is not a proven root-cause fix.
- Mutating probes own cleanup of temporary surfaces and persistent state. Missing
  fixtures, failed injection, invalid API calls and cleanup failures are not passes.
  Do not clear protections to force cleanup.
- Test fixtures are pads in the banked save files, already running when the save
  loads, and they are checked together in one run. Do not build fixtures in the game
  when a test runs: no entities, tiles or scratch areas created at run time. Use what
  a save already holds, or propose re-banking the saves with the new pad. The one
  exception is an end-to-end transfer test, which uses a platform of its own on its
  own surface and runs alongside the pads.
- Work done in one tick during a transfer stays bounded by a budget. Handling a whole
  belt network or a whole platform in one tick disconnects players and is not
  acceptable. Before changing how a transfer step is split across ticks, read the
  pull request that introduced the split (#392 for belt capture). A fix whose
  per-tick cost grows with platform or network size goes to the owner as a decision
  before any code.
- Never mutate production guards in a live mounted runtime. Commit the actual fix
  before mutation checks and use isolated execution or in-memory test doubles.
- Read and apply hub schedules and interrupts through `module/utils/platform-schedule.lua`.
  The schedule belongs to the `LuaSpacePlatform` (`get_schedule()`, `schedule`), not
  the hub entity; `LuaEntity.platform` does not exist at the pin.
- Preserve beacon pre-placement and beacon inventory restoration before crafters.
  Import completion orders hub, belts, state, inventories and held items before
  fluids. Fluids, the final cargo gate and activation share one callback.
- An unexpected import exception is not permission to replay or release the source
  guard. Match recovery actions to their operation and saved platform identity.
- `remote.call("surface_export", "unlock_platform", index, nil, expected_job_id)` requires the owning job
  for a transfer lock. The legacy jobless lock helper is not a matching test setup.
  Use `tests/lab-gallery/fixture-cleanup.mjs` for guarded fixture cleanup; refused
  unlocks must remain visible as cleanup failures.

## Documentation and style

- Human documentation belongs in `docs/users`, `docs/admins`, `docs/developers`
  and `docs/technical`. Maintain it when requested. Add no unsolicited planning
  pages, audit ledgers or incident narration. Experiments stay beside their tests;
  agent instructions stay outside `docs`.
- Do not recreate the retired API-notes/certification system or evidence-tier tags.
  Upstream sources and measured artifacts support claims; another internal document
  or a tag alone does not. Add no documentation-parsing tests.
- Code comments are restricted to machine-read markers and directives. Put requested
  educational explanations in human documentation.
- Match surrounding style: tabs, double-quoted JS strings, camelCase JS members,
  PascalCase classes and lowercase_underscore Lua names. Use explicit duration units.
- Preserve error evidence and run applicable guards. Each `*:allow` exception needs
  its manifest entry, reason and approver. Do not self-approve exceptions.
- Keep Clusterio Link methods bound and avoid a second installed `@clusterio/lib`
  within the same runtime process.
- No causal claim without a measurement that isolates the variable, an authoritative
  citation, or the words "cause not isolated". Run a control arm before claiming an
  improvement. Unverifiable closed-source explanations are expert analysis, never
  "Confirmed by" evidence.
- Give tools `requires:`, `produces:` and `does not:` metadata. Explain findings to
  the owner in chat, not commit-message essays. New or expanded documentation is
  by request only; otherwise suggest it and wait for the owner's decision.
- Build the smallest thing that satisfies what the owner described, restated in one
  or two plain sentences. Ask at most one plain-text question, and only when
  blocked. Report edge cases as limits; do not turn them into multiple-choice
  dialogs or build for them unasked.

## Review and delivery

- Run the full test suite and the mutation cases once, after the code is final. Use
  the one focused test file while editing. A pass started while the code is still
  changing has to be repeated and is wasted. Mutation cases cover the guards that
  start, block or release a transfer, not panel wording, layout or sort order.
- Report checks actually run, skips and unavailable evidence. Later changes
  invalidate affected results; old reports do not certify new source bytes.
- Use independent review where required by the data-integrity skill. Self-review
  or green CI is not independent review.
- Keep findings, fixes and verification together in private run evidence. No
  permanent planning/report document is required.
- Use `gh --body-file` for multiline PR bodies. Omit session links and attribution.
- Do not merge, publish releases or post review comments without applicable user
  authorization. Verify checks at the current head after stacked-branch updates.
- After an authorized merge, inspect `main`'s own post-merge checks.

## Repository map

The plugin lives in `docker/seed-data/external_plugins/surface_export/`; its
`module/` directory is save-patched Lua. Gateway prototypes/artwork live in
`docker/seed-data/mods-src/surfexp_gateways/`. Maintained helpers live in
`tools/clusterio`, `tools/surface-export`, `tools/tests` and `tools/shared`.
See [diagnostics](docs/developers/diagnostics.md) and [test selection](docs/developers/testing.md).
