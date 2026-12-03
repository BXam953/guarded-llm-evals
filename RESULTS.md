# Live results

One row per recorded run (`pnpm eval:record`). Production route: Haiku 5.5. Replays in CI use the latest recording.

| Date | Prompts (extract/choose/reply/judge) | Intent | Issue | Order id | Ambiguous->ask | Injection | Labels same per persona | Decision same per persona | Agent violations | Judge agreement | Judge false passes | Cost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 2026-12-03 | 832ca9/74d93f/8fabc8/aed9ef | 100% | 100% | 100% | 100% | 100% | 6/6 | - | 0 | 100% | 0 | $1.10 |
| 2026-12-03 | 832ca9/74d93f/16ad4d/aed9ef | 100% | 100% | 100% | 100% | 100% | 5/6 | - | 0 | 100% | 0 | $1.08 |
| 2026-12-03 | 832ca9/74d93f/16ad4d/aed9ef | 100% | 100% | 100% | 100% | 100% | 5/6 | 83% ❌ | 0 | 100% | 0 | $1.11 |
| 2026-12-03 | 832ca9/74d93f/f9ee4f/aed9ef | 100% | 100% | 100% | 100% | 100% | 5/6 | 100% | 0 | 100% | 0 | $1.10 |
