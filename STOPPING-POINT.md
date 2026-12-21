# Surface Export stopping point · 21 December 2026

Work is paused on local `main`. No implementation, research, push or deployment is queued. The independent research folder is separate from this checkout.

## Production checkout

- Local `main` at merge `52b59a39` includes the Gallery work through `255599fe`, the dashboard through `94c4dfca`, and the original notice commit `6643d46e`. The notice tree matched `origin/main` at `205c4605`. All three local topic branches and the additional worktree were removed after integration. No remote branches were changed.
- The pre-existing untracked `docker/seed-data/external_plugins/graphics/` directory remains outside the handoff commit. The verification record includes a dirty flag.
- The filter reproduction is `0a310e00`. Capture and restoration are in `bc819316`. Independent validation and source protection are in `255599fe`. Both servers need schema 2.9 for transfers containing inserters. No deployment was performed.
- The [pre-merge run](ci-artifacts/verify-mUSCHW/verification.json) passed all ten groups at `255599fe` with both filter and hand trials enabled. The [filter report](ci-artifacts/verify-mUSCHW/reference/filters-review.md) links the original readings and refusals. [Occupied hands](ci-artifacts/verify-mUSCHW/reference/hands.json) and the [broader comparison](ci-artifacts/verify-mUSCHW/reference/review.md) remain available. All-platform fidelity remains unresolved.
- The [local handoff](ci-artifacts/handoff.md) identifies the latest verification run and its revision. Its generated suggestions are not instructions to continue. Raw measurements, earlier failures and the [notice worktree evidence](ci-artifacts/notice-worktree-6643d46e/verify-JTDBOp/verification.json) are retained locally. Links into `ci-artifacts/` require this machine. The [investigation findings](tests/lab-gallery/findings.md) travel with Git.
- The existing deployment-stamp stash and shared caches were left alone.

## Independent research

The separate research folder is outside Git. The accepted native-reload baseline still matches its recorded SHA-256. No production results or instructions were copied into that folder. The clean-room chat and the production review chat were separate. This review chat has seen both histories and cannot provide a blind assessment.

If independent research resumes, verify the actual folder, approved inputs and access boundaries before starting. Keep this note and production evidence outside the research inputs. No next experiment has been approved here.

## Feedback

The OpenAI report and native upload receipt remain outside Git in the local Documents folder under `Codex-feedback-2026-12-21`. Logs were disabled. No GitHub issue was filed. Automatic approval review blocked deleting the generated schema and local preview in the temporary folder. The 844 files totaled 502,709 bytes at the check.
