# Working on Surface Export

Read [MANIFESTO.md](MANIFESTO.md) first — it is the single source of truth for product rules,
scope, and repealed historical rules. When code, tests, or docs disagree with the manifesto,
the manifesto wins.

- **Follow the engineering standards:** Use [.agents/best-practices.md](.agents/best-practices.md)
  and [.agents/bad-practices.md](.agents/bad-practices.md) when writing or reviewing code.
- **Read subsystem tricks before touching Lua or transfer phases:** Every Factorio 2.1 engine
  quirk and the tests pinning it live in [docs/factorio-subsystems.md](docs/factorio-subsystems.md).
- **Protect the source on real uncertainty:** Keep unknown/failed required reads distinct from
  false, zero, or empty. Never unlock or delete a source platform without live confirmation.
- **Keep per-tick work bounded:** Never replace a budgeted multi-tick phase with a 1-tick
  whole-platform sweep.
- **Keep this public repo self-contained:** Never add runtime or CI dependencies on private
  local paths or external tools.
- **Fix the root cause:** Reproduce bugs with a failing test first, fix the first place behavior
  diverges, and keep structural moves separate from behavior changes.

## Hard-won Factorio lessons

- **The game mutates live state on stopped ships:** Circuits rewrite filters, recipes, and limits;
  accumulators, combinators, hubs, and cargo pods keep ticking. Write and compare live values in
  the same tick.
- **Restore order matters:** foundation → other tiles → built entities → ghosts; modules and
  running beacons before burner heat and ingredients; hub cargo before open orders; item request
  proxies last.
- **Fresh machines are not empty:** They can spawn with random `backer_name`, free starter wood,
  or default circuit sections. Explicitly restore "none" as well.
- **Filters without a quality mean any quality:** Never default omitted quality to `normal`.
- **Read back after writing:** Factorio can silently clamp a write without throwing.
- **Shared state belongs to the destination:** Join existing named logistic groups without
  overwriting them, and never permanently mutate destination forces or research.
- **Use stable IDs:** Platform names repeat and platform indices are reused.

## Working with the tools

- Use the 5 root commands: `npm run check`, `npm run test`, `npm run verify`, `npm run gallery`,
  and `npm run doctor`.
- Lua sent over RCON runs on one line, so `--` comments discard the rest of the command.
- Do not edit tracked files while a verification run is in progress.
- Always report command exit codes — the last log line can look clean after an earlier failure.
- Run `npm run doctor` before trusting a live dev server: it may still be running an older build.
- Test observable behavior and fail on empty/missing output rather than matching prose strings.
