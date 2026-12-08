# CI and release artifacts

The [workflow](../../.github/workflows/ci.yml) runs on pull requests, pushes to
`main`, `v*` tags and manual dispatch. Read a result at its exact head revision;
a green run on an earlier revision does not cover later changes.

## Checks

Fast checks use Node 24, plugin lint/build and unit checks, root tooling tests and
Lua regressions. One live job runs the Gallery suite on a cluster it builds and
seeds itself.

The Factorio runtime is pinned by `factorio.version` in the seed instance
configuration, and Clusterio by `devDependencies` in the plugin's `package.json`.
`.env.example` selects the Docker image revision. CI creates the declared external client volume and waits for
seeding/readiness before invoking integration discovery.

On failure, inspect the first failed stage and its retained artifacts. Setup,
download, readiness, test, and cleanup failures mean different things. A captured
save can be stale or incomplete if flush checks failed; a file's presence is not
a valid reproduction by itself. The workflow uploads bounded failing evidence
and tears down its own cluster.

## Package and publication

Tags and manual dispatch also run the release job. It packs a staged copy of the
plugin once with `npm pack`. `tools/release/verify-package.mjs` checks the
tarball's name, version, bytes and npm distribution tag, and a dry-run publish
rehearses publication. Nothing installs the tarball or runs a transfer with it.

Tag publication additionally requires fast/integration checks and the
`npm-publish` environment. It publishes the same verified tarball with provenance;
it does not rebuild or repack. Prerelease versions use the derived prerelease
distribution tag rather than silently replacing the stable tag. A following job creates
the tag's GitHub Release with the same tarball attached, marked as a prerelease for
alpha, beta and rc versions. `tools/release/release-notes.mjs` writes its body: the
version's CHANGELOG section and a compatibility table read from the tagged files
(plugin and gateway versions, tested Clusterio version and peer range, the seed
Factorio pin and `CLUSTERIO_IMAGE_TAG`). A manual dry run
does not prove credentials, provenance exchange or actual registry publication.

Source version, packed tarball, deployed runtime and published release are
separate facts. Do not describe a local source edit as deployed or published.

## Local iteration

Use [isolated checks](workflow.md) and [test selection](testing.md) before full CI.
Investigate a reproduced failure locally where possible; don't repeat full
integration solely to rediscover an already isolated syntax or lint error.
After a stacked base merges, check that the rebased PR head actually has workflow
runs. After an authorized merge, inspect `main`'s own run.

Historical timings depend on fixture sizes, image caches and runner conditions.
The current workflow establishes what runs; it does not promise the duration of
the next CI run.
