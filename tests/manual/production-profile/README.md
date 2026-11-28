# Packaged installation and backup acceptance

This directory owns the Docker runtime used by the disposable acceptance fixture.
It is not an operator deployment product or a replacement for Clusterio or
clusterio-docker. The public installation path is the
[npm plugin installed into Clusterio](../../../docs/admins/deployment.md).
The `production-profile` directory name and historical records remain so earlier
failure artifacts and results can still be interpreted.

Build fixture images from an accepted package and a gateway archive matching
`runtime/pins.json`:

```text
node tests/manual/production-profile/build-runtime.mjs <accepted-artifact-dir> <accepted-commit> <version> <gateway.zip> <gateway-sha256> <new-output-dir>
```

The builder verifies package acceptance and archive hashes and stages only the
fixture recipe and supplied archives. Use its `runtime.json` with the commands
below. Fixture pins describe the test environment, not the latest published plugin
or gateway version. Run the cleanup proof before exercising the full fixture.

Contract fixed before running: use the actual resolved fixture Compose file and
baked images, create two fresh saves with the public CLI, verify disabled diagnostic
and experimental settings, real exported assets and authenticated browser views.
First transfer with the shipped startup and no fault hook. Stop the complete deployment,
archive and compare all twelve resolved volumes, then restore them into fresh owned volumes
and containers. Keep the original resources stopped until final cleanup. Require the same
authentication, cargo, history, hardening settings and authenticated assets, plus another transfer.
Temporarily disable instance auto-start, wait for the pinned host boot guard to finish,
then explicitly load the checkpoint, stopping the world first when the guard started it. A saved per-instance marker
must identify the backed-up generation; `already running` is not checkpoint proof. Restore
and read back the original auto-start setting. Then recreate the hosts
with the fault hook, withhold a successful source-deletion reply, kill/restart the controller container,
then require exact physical cargo, one import, held destination before acknowledgement,
completed recovery and retained history. Reuse the existing physical oracle unchanged.
After completion, recreate the controller from the same image and verify retained
history, physical cargo and exported assets through the authenticated browser.

Test-only changes: unique resource names/labels, random loopback ports, read-only fault
hook on hosts during the recovery arm and a private copy of the supplied licensed client volume. No seed worlds, product-source mounts,
receipt edits, timer changes or live-cluster operations. Diagnostic defaults stay off.
The fixture keeps auto-pause off so unattended destinations can process imports.

First run `--cleanup-proof`, deliberately failing after Compose startup. Require verified
zero owned resources before the full run. Ten-minute setup and twenty-minute restore limits,
bounded CLI commands, and cleanup in `finally` apply. Stop on invalid evidence or cargo
violation. Reports preserve image IDs, profile hashes, settings and physical observations.
Analyzer changes do not require another game run.

Archives are bounded at 2 GiB each, except the licensed production client archive at
8 GiB. The pinned local client measured 5,113,760,154 bytes; an initial full-restore run
stopped at the old 2 GiB limit after eleven volumes and cleaned up successfully
([retained failure](evidence/client-archive-bound-failure.json.gz)). The
larger cap applies only to the client store; exact hashes and archive comparisons remain
required for every volume.

The [startup failure](evidence/restored-startup-failure.json.gz) retained twelve successful
archive/restore comparisons, but the host boot guard had started `world.zip` and the
fixture kept retrying `start`. It failed and cleaned up. Explicit checkpoint selection
and the saved generation marker prevent accepting an arbitrary already-running world.

```
node tests/manual/production-profile/run.mjs --cleanup-proof <runtime.json> <existing-client-volume>
node tests/manual/production-profile/run.mjs --run <runtime.json> <existing-client-volume>
node tests/manual/production-profile/run.mjs --analyze <result.json>
```

This is fresh installation, same-image volume restoration and controller restart, not an upgrade, off-host
restore, mixed-generation reconciliation, public TLS endpoint or universal cargo proof.

## Complete restoration acceptance

[Retained native observations](evidence/complete-restore-0.10.281.json.gz),
`se-manual-mtx3dlbq-aea579fd`, passed all ten stages and removed every owned resource.
The run took 399.203 seconds including setup and cleanup; the complete restoration
stage took 112.734 seconds. These are one fixture's elapsed times, not service guarantees.
All twelve archives matched their stopped source volumes and fresh restored volumes.
Saved markers proved both instances loaded the intended checkpoint. Authentication,
controller/instance settings, recovery policy, history, physical cargo and assets matched;
another transfer and subsequent lost-reply/controller-restart recovery passed.
Settings browser checks passed before and after restoration, including intercepted
policy changes, permissions, and read/save failures. Restart requirements are exercised
separately by the [save-policy fixture](../transfer-reliability/README.md#configurable-save-recovery).

The exact accepted plugin was `0.10.281`, source `ae803548c0d871ea483909d4dfcf028eccb4c507`,
SHA-256 `db272eac88c2449d1225e44bd0d7658966cf466a082633ec1096664f05008f9e`.
The report records the pinned runtime image IDs and gateway ZIP digest. This acceptance
covers that source revision and package digest; later runtime changes require their own
acceptance and do not inherit this result. The regression
suite reads these physical observations and rejects altered cargo, missing stores,
wrong checkpoint generations, settings/authentication loss and failed cleanup.

## Historical acceptance: 2026-09-10

- [Intentional abort](evidence/cleanup-proof.json), `se-manual-mtvo2dl7-c940579e`:
  reached healthy startup with only Surface Export registered; injected abort and cleanup passed.
- [Full acceptance](evidence/accepted-0.10.281.json), `se-manual-mtvo3v75-5a55e9d8`:
  PASS in 182.416 seconds including setup and cleanup. This is one small-fixture run,
  not a transfer-time or recovery-time guarantee. Four physical samples preserved
  item/quality, belt-side, fluid and entity cargo. Exactly one import and a real source
  deletion retry were observed. Controller SIGKILL/restart completed recovery; subsequent
  same-image recreation retained the completed operation and six exported assets.
  Browser checks passed with two gateway nodes, the transfer log and no failed responses
  or page errors. Every owned container, volume and network was removed.

The report retains exact image IDs and package/gateway hashes. Diagnostic flags and
experimental codec were off, admission/shared Lua limits were one, and both instances
kept ticking without players. No per-test override of these profile settings was used.
The screenshots and bounded raw logs remain under the run's `ci-artifacts/` directory.

[Setup findings](evidence/setup-findings.json) retain the observed failures: local-only
host configuration refused through control, wrong CLI read verb, informational output
mixed into a read, automatic rediscovery of unwanted bundled plugins, and a build-check
log created with root ownership. The earlier successful cargo run still had bundled
plugin errors and is not the accepted profile. The final bounded logs contain none of
those unknown-context, unexpected-error or permission-denied messages.

The root test suite must run after the live lab releases `ci-artifacts/workflow.lock`:
its deploy-preflight tests also exercise that lock. A concurrent invocation tested lock
contention instead of its intended fixtures; no product change was needed for it.
