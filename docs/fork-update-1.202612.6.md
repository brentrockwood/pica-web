# PI WEB 1.202612.6 staging verification

The staging branch combines upstream `v1.202612.6` with the fork through PR #5. It retains the fork's one-minute and ten-minute [idle timeouts](config.md#idle-session-runtime-eviction) but uses upstream's checks and coordinated disposal. A failed spawn no longer masks the first human follow-up. The fork also updates `ws` to 8.23.4. No standalone Pi upgrade is required for Pi 1.10.0.

| Check | Staging result |
| --- | --- |
| Isolated ordinary suite | 10,350 passed, 38 skipped |
| Focused runtime suite | 92 passed, including regressions for a viewed run and failed spawn |
| Typecheck, lint, Knip, build | Passed |
| Artifacts and installed package | 23 artifact tests passed; npm 12.0.1 smoke passed |
| Browser matrix | 341 passed, 3 skipped, 2 failed (exit 1) |
| npm audit | Six moderate findings, four in production dependencies. No remaining ws finding. |

Both browser failures concern the final row's drop target in a scrolled navigation list. Repeating the case three times per profile on unmodified upstream source also failed once on Chromium and twice on touch. The earlier touch composer and edge autoscroll failures did not recur on the final staging run.

These are pre-deployment results, not a live service check. Follow the [activation and backup procedure](fork-updates.md#4-plan-activation-and-backup) before updating a running checkout.
