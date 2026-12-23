# Tests

Use the [verification checklist](verification-checklist.md) to plan a behavioral test
or review the evidence for a change.

## Which evidence answers the question?

| Question | Existing Gallery command | Evidence |
|---|---|---|
| What changed on the incoming and existing platforms? | `npm run gallery -- --reference` | Start with `reference/review.md` in the printed run directory. |
| Do the named cases survive the trip and return? | `npm run gallery` | `properties.json` and `gallery.log` for the control. |
| Does a specific loss prevent source deletion? | `npm run gallery -- --negative` | Both the control and `negative/gallery.log`, including each ghost refusal. |

These commands answer common questions from existing evidence or a disposable game.

| Question | Command |
|---|---|
| Why did a run fail? | `npm run handoff -- --run verify-XXXXXX` |
| What did the last runs read for one property? | `npm run handoff -- --property LuaEntity.energy` or any part of a path |
| What is left to decide or prove? | `node tools/tests/testkit/cli.mjs coverage status` |
| How does the game behave? | `node tools/tests/testkit/cli.mjs probe --offline "return game.tick"` |

The offline probe takes Lua or `.lua` files, asks them in order in one private copy of
the reference save and discards it. Use `--wait` to let time pass between questions and
`--save` for another save, which loses anything from mods other than Space Age and the
gateway mod. It shows what the engine does, not what a transfer keeps.

Check existing evidence before running a new experiment. The reference comparison
shares the Gallery build in transfer verification, `npm run verify -- --all` and CI.
Paths below are relative to `reference/`. A successful reference command means the observations,
fixture checks and deliberate changes completed. It leaves fidelity open for review.

Both games load the same [pinned save](lab-gallery/reference-save.json). First,
the identical wall and loader tags must cause a refusal. See `collision/comparison.json`
for both original owners, the unlocked source and the absence of an extra platform.
Once the resident has distinct tags, the same disposable pair tests two independent
speaker losses. In `collision/volume_signal_id/` and `collision/volume_controlled_by_signal/`,
`comparison.json` records the restored copy before and after the injected change,
the actual refusal, both originals and rollback. The staged change only touches
the live destination speaker immediately before the production entity checks.
For the successful transfer the runner starts two fresh games from that save and
gives only the resident wall and loader distinct tags before measuring. `tags.json`
records the owners on both sides of that transfer when the checks reach that stage.

Gallery also sets distinct decider output, speaker alert icon and speaker
volume signals in both games. `signal-setup.json` records the write attempts.
The runner checks both sets of selections twice before requesting transfer.
`signal-transfer.json` compares each platform with its own original using direct
reads, enumeration and the ordinary observer before the post-release controls.
Its playback readings include volumes of 0.375 on the source and 0.625 on the
resident, local playback, polyphony and signal control enabled.
See the [configured signal findings](lab-gallery/findings.md#configured-signal-transfer).

The reader uses attributes from the pinned API plus selected getters. It reads each
original twice, transfers one platform, then reads the released copy and resident
on the same destination tick. The resident can change during transfer. Review its
changes separately, even when the incoming copy matches the source.

The six linked comparisons keep changes to identifiers, clocks and moving values.
No drift is automatically forgiven. `comparison.json` records failed reads by
reason and sample. A type error alone cannot establish that state is unsupported.
The manifest lists absent prototypes. An empty belt cannot demonstrate belt cargo
preservation. The raw `.jsonl` batches retain exact numeric parts for
[`readSample`](lab-gallery/reference-diff.mjs).

### Wired speaker and client audio

The reference run uses the existing collision pair for the wired speaker.
Before the successful hub delivery transfer, Gallery connects a constant
combinator to each speaker. The incoming speaker selects C and the resident
selects F. The unselected signal stays at 97. T controls the note separately.
Gallery reads the actual red network, the speaker input, power, circuit settings
and trigger state in both originals, after delivery, and after restarting
the destination with the named save. It changes both drivers to 11 with T off
after saving. The first read after loading must find 37 and 63 with T on before
any driver write. See `reference/collision/delivery/speaker-circuit.json`.
The separate fresh pair still exercises a speaker without a circuit behavior.

The headless server cannot measure sound. For local audio evidence use
the existing full Linux client testkit with its matching client volume.
Run the following from the checkout in PowerShell, substituting the directory
name printed by Gallery for `verify-XXXXXX`.

```powershell
$env:SX_GALLERY_SPEAKER_SAVES='1'
try { npm run gallery -- --reference } finally { Remove-Item Env:SX_GALLERY_SPEAKER_SAVES }
node tools/tests/testkit/cli.mjs client speaker verify-XXXXXX
```

The optional saves stay under `ci-artifacts/client/`. The testkit checks
their hashes and opens isolated copies with its observation mod. With the
listener at each speaker the mod changes only the driver slots. SDL writes
stereo samples to disk without using the computer's speakers or microphone.
Each client records its own game log, `work/edges.jsonl` and `work/sdlaudio.raw`.

`speaker-audio.json` beside the circuit evidence records the 90, 20, 0, 20,
90 sequence with the note triggered independently each time. The test
compares the RMS signal level 150–450 ms after each trigger with the
same interval before it. The gaps exclude the trigger boundary and buffer
timing jitter. Zero must stay within twice the maximum background RMS.
Both 20 readings must exceed twice the louder of zero and background.
Both 90 readings must exceed twice the louder 20 reading. These separation
checks allow for variation in the alarm and ambient sound. They test a
repeatable change in volume, without assuming exact gain or digital silence.

### Independent observation coverage

The [reconciliation](lab-gallery/reference-coverage.mjs) checks each original
and resident sample before the successful transfer attempt, then each final
sample separately. Missing expected observation paths fail the reference check.
Read failures, ambiguous types and unexplained missing members remain open in
`coverage.json` and `review.md`. For the [three measured signals](lab-gallery/findings.md#direct-signal-measurements),
a successful direct nil and matching enumeration in that snapshot support
`confirmedUnset`. Without direct evidence the missing field stays in `nested`.
The coverage summary reports the two counts separately. A measurement
pass leaves preservation unresolved. The production deletion decision is unchanged.
See `coverage-incomplete.json` if reconciliation stopped the check.

Run the offline controls with `node --test tests/lab-gallery/reference-coverage.test.mjs`.
The small [retained excerpts](lab-gallery/reference-witnesses.json) are always tested.
To replay both older runs and the live signal controls from local artifacts, use PowerShell
with the run directories containing `verification.json` and `reference/`.

```powershell
$env:SX_GALLERY_REPLAY = 'ci-artifacts/verify-lMlO6I;ci-artifacts/verify-zOLWBD;ci-artifacts/verify-SX4o5I'
try { node --test tests/lab-gallery/reference-coverage.test.mjs }
finally { Remove-Item Env:SX_GALLERY_REPLAY }
```

The replay uses private copies for evidence corruption checks. It never upgrades
an old run to current evidence. See [findings](lab-gallery/findings.md) for the
historical inputs and limits. When repinning Factorio, retain the exact full
Wube `runtime-api.json` under `tests/lab-gallery/` and update the SHA-256 in
`reference-coverage.mjs` alongside the reader's compact index. Review changed
obligations and preserve the historical controls.

### Other same-save evidence

`controls.json` records deliberate changes **after** release and a simulated read
failure. `engine.json` and `crafting.json` describe separate engine experiments
with their own inputs and power schedule. Their results apply to those conditions.
Use `../verification.json` and `fixture.json` to identify the code and archive.

`drift.json` groups incoming and resident paths against the last completed local
comparison or the cached main branch observations in CI. The archive and engine
must match. Without a comparable run, differences are unpaired. `observations.json`
keeps the measured differences and read failures. Only a current readable match
can show that a previous difference disappeared. No group grants an exemption.

## Verification and handoff

Run `npm run doctor` for a read-only check of prerequisites, engine versions,
Gallery save hashes, local build freshness, container health and the loaded
development modules. Use `-- --offline` to omit the daemon and server probes
or `npm run --silent doctor -- --json` for structured output. Failures exit 1.
Stale local output and missing build stamps are warnings because verification
builds separately. An unstamped server cannot confirm the deployed commit.

Run `npm run verify` from the root with Node 24. It checks the branch against the
local `origin/main` (or `main`), including staged, unstaged and untracked files.
Use `npm run verify -- --plan` to preview the selection, `--base <ref>` to compare
with another branch, or `--all` for every group. Refresh the base before review.
On an unchanged checkout it runs the repository tests and static checks.

The plan compares decisions with the Git merge base. Each run saves
`scope.json` with old and new values, history, API files and behavioral checks
to inspect. A missing comparison needs investigation. Review the diff for
changes to what the tests actually require, including rationale edits.
On a PR, the separate **Owner decisions** job flags possible reductions.
Only the repository owner can accept one by commenting
`/approve-scope <full head SHA> <full base SHA>` and rerunning that job.
The check flags changes to its own workflow and comparator. It covers the
starting stacks, removing a board fixture, redirecting a measurement,
changing the operation, dropping or changing an existing assertion, accepting
a destination failure, skipping a fixture or paste field, and reducing a detailed audit to totals.
The required GitHub check on `main` enforces these decisions.
Local tests can still run. Decisions recovered before the first merge are
compared with their first committed version on the branch.

Plugin builds, lint and Lua checks require PowerShell 7.3+ and Docker. They use
the existing build dependency cache and separate outputs in `ci-artifacts/verify-*`.
The full run includes the Node/Lua and POSIX checks in Linux. The native Node
runner reports unavailable platform-specific tests as skipped. Static integrity
checks skip live anchors. The command stops at the first failing group, except that
the same-save comparison and the other Gallery checks run side by side and both finish.

Each run records its scope, source fingerprint and outcomes in
`ci-artifacts/verify-*/verification.json`. Run `npm run handoff` to combine
the latest record and a fresh diagnosis into `ci-artifacts/handoff.md`.
Each group's output is kept beside it, and a failed run's cause leads the handoff.
Local verification refreshes this offline after success or failure. Use
`npm run handoff -- --offline` to refresh it manually without a cluster probe.
Use `--objective "goal"` and repeat `--issue "follow-up"` to supply findings.
These redacted local notes survive refreshes until replaced or cleared with
`--clear`. Keep credentials out of notes. A focused run remains distinct from
the last full run. Check the checkout match before relying on earlier results.
The handoff highlights the latest matching comparison and its open questions.
The [investigation history](lab-gallery/findings.md) travels with the checkout.

| Directory or runner | Scope |
|---|---|
| `tests/integration/gallery-suite/` | Live Gallery regressions on the configured cluster; discover with `node tools/tests/run-integration-tests.mjs --list`. |
| `tests/lua/` | Standalone Lua regressions with simulated engine objects. |
| [Gallery](lab-gallery/) | Baked save manifests, pads and physical observations. |

Plugin Node regressions live under
`docker/seed-data/external_plugins/surface_export/test/`.

For local Lua checks, `./tools/tests/run-lua-tests.ps1 -List` lists the existing
CI selection; `-Test tests/lua/chunk-operation-isolation.lua` runs one check in
Lua 5.2 inside an isolated Docker container. Its elapsed time includes startup and
is not Factorio profiling. Host-only test loaders are not evidence of availability
inside Factorio's sandbox.

Use `npm run gallery` for an isolated acceptance run. This is included in
`npm run verify -- --all`. It builds into a fresh verification directory, uses
the repository's gateway source and CI seed data, warms the shared headless
engine cache if necessary, starts two private servers without published ports,
links them, records `gallery.log` and removes its own project and volumes. A failed run
first saves what the three servers logged, without tokens or passwords, in `servers.log`.
It requires Docker Compose 2.24+ and network access on cache misses.
Optional mods from local development are excluded.

Both disposable hosts start from the [pinned saves](../docker/seed-data/lab-saves/README.md).
The suite checks the loaded names, empty transfer history, recovery journals,
and actual fixture roster on both hosts. It reads the source chest and pickup
setting exactly as loaded. If a starting condition is missing, the batch stops
before transferring. Each scenario starts a new pair. The source board runs
between two readings of the same fixture and must leave it unchanged.

When `npm run verify` selects Gallery, it runs the same two scenarios as CI.
Use `npm run gallery -- --negative` to run just that pair of scenarios.
After a passing control, a second private pair
uses the same build with a fault in its temporary Lua copy. It must enable
the disabled setting exactly once on the destination and zero times on the
source, reject that mismatch, preserve the original
and discard the copy. Its readings and log live under `negative/` in the run
directory. They can only prove refusal.

The physical chest check reads both worlds through Factorio. Two rare magazines
have identical counts and different rounds remaining. The suite compares the
occupied slots, item names, counts, qualities, rounds, armor grid, battery energy and shield charge before
transfer, after arrival, after refusal and after returning home. Success requires a matching release receipt and source deletion.
A refusal must leave the original source unlocked and the destination absent.
The same four measurements check the burner inserter's left-lane pickup setting.
The required fixtures and checkpoints are selected from
[`requirements.json`](lab-gallery/requirements.json) before the run. Both CI and
local verification check the recorded observations, chest and ownership in
`properties.json`. Missing readings block verification even when the process
exits successfully. Unimplemented wanted properties stay visible as unknown.
Machine activity can change the other ships' totals between runs.

## Reading the existing dashboard and targeted checks

Run `npm run dashboard` and open [Transfer evidence](http://127.0.0.1:3199/).
**Round trip** shows the platform, inserter and chest at each checkpoint.
**Broken restore** shows the isolated rejection test from the newest run that had one.
If a measured change stops the trip, the dashboard shows the failure at that
checkpoint. Later checkpoints stay unknown. Separate runs count together only
on the same files, and a newer failed or unfinished run of the same kind replaces an older pass.
The simulation buttons recheck edited copies in memory. The protection section
uses real refusals from that run. Run `npm run gallery -- --negative` and
select **Refresh** to record both kinds of evidence.

The local board only checks that transfer scenarios are ready. The control run then
transfers every one of them and reads both ends. It fails while any is pending. A
scenario that changes a destination force waits while the ledger defers that value. A full control run checks
the five-plate rejection, the round trip, and one extra platform carrying the
[historical cases](lab-gallery/preservation.mjs). Gallery creates that temporary
platform from [known values](lab-gallery/state-cases.lua) and reads the live
properties again before export and after arrival. The two prototype screens
measure applicability only. The saved book has one page and the saved planner
has empty filters. The temporary platform exercises two distinct pages and
a steel chest filter. The log reports the shared transfer time and both
batched reads, including communication with the game.

Matching a fixture establishes the observed outcome on that engine and mod set.
**Detecting loss after arrival and preventing source deletion are separate claims.**
The negative run changes each inserter lane separately, swaps magazine rounds
in a steel chest and interrupts a slot read. Each fault must cause a refusal.
It also removes the loader tag from the temporary export. Gallery follows the
queued job on the source and records its reason, lock and platform state in
`negative/transfer-failure.json`. This expected export refusal occurs before
import. A matching destination report is required for the other cases.

The same temporary platform carries two assembler ghosts with different module
requests and a chest proxy requesting ten plates. The control checks all three
after arrival. The negative run clears each ghost's requests in a separate
transfer and reads the other ghost before validation. Each attempt must refuse
that specific loss, leave the original unlocked with its requests intact and
discard the copy. The proxy serves as a control. Every platform has a name, so
every transfer requires a destination that understands payload schema `2.13.0`.

Open [Property decisions](http://127.0.0.1:3199/#decisions) to edit the checklist.
The Wanted checkbox records a support decision. Use the menu for derived,
excluded or deferred properties. The ledger lists the owner's rulings on API members.
The few that fit no single member are in [the findings](lab-gallery/findings.md#differences-the-ledger-cannot-hold).
It can name any member of the pinned API. Each same-save review groups its
differences by the same names and marks the ones without a ruling.
Record a ruling outside the dashboard with
`node tools/tests/testkit/cli.mjs coverage mark LuaTile.hidden_tile <ruling> "<reason>"`. Pending edits stay visible under every filter. Save writes
all highlighted rows to
[`coverage-triage.json`](../tools/tests/testkit/coverage-triage.json).
The recovery used the original ledger at `74b004c3` and kept later decisions
through `2107d46e`. Filter by **Changed decisions or API** to review differences.

Run `npm run support` to regenerate `ci-artifacts/support.md`. The acceptance
run also writes a report beside its verification record. Both views use the same
API index, decisions, explicit Lua mappings and local readings. A passing
contract applies to its named fixture and engine version. Missing, changed
or incomplete evidence leaves verification unknown. Name tag claims require the
same-save readings. A checklist decision cannot establish transfer fidelity.

**Manual runner only.** Outside the private and GitHub-hosted runs, the raw Gallery suite replaces both worlds with the saves in the
[manifest](lab-gallery/manifest.json). Run it on disposable instances only.
The runner targets `surface-export-controller` and its two seeded hosts.
On a fresh cluster, link **Dev One** and **Dev Two** on the Gateways page first.
The [CI workflow](../.github/workflows/ci.yml) does this in “Link the two test servers”.
Both hosts can pass the readiness check while the first transfer is still blocked by a missing link.

```sh
node tools/tests/run-integration-tests.mjs --only '^gallery-suite$'
```
