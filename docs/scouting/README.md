# Scouting docs

Scouting is an operator-only area in the platform portal, one client at a time, built from
that client's own data. Code: `src/scouting/`.

| Doc                                                                 | Covers                                                                                                     |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| [Operator guide](../guides/scouting.md)                             | Turning it on, uploads, settings, what each source feeds, what "n/a" and "needs a scouting report" mean    |
| [ADR 0025](../architecture/0025-operator-scouting.md)               | Why it is per client and operator-only, where data is stored, what is not supported yet                    |
| [Schools, Pathways and the client's own view](scouting-pathways.md) | The method: results reader, tiers, ages, formats, Milestones, Improvers, player journeys, Schools, Pyramid |
| [Professional team](scouting-professional-team.md)                  | The method: squad detection, ratings and signals, Call-ups, Exits, Matches, ball-by-ball, charts           |
| [API contract](../api/tenant.md#operator-scouting-operator-only)    | The seven `/platform/tenants/:slug/scouting/*` routes                                                      |
| [POPIA](../guides/popia-compliance.md#scouting)                     | Profiling of players (juniors included), data held, erasure and residuals                                  |

The two method docs describe the analytics: ratings, benchmarks, tiers, signals. They were
written for the standalone prototype and have been updated for the per-client model. Where
they still mention `src/scouting-local/`, glob loading, sample data, the admin tab or the
platform-wide match library, that is history: none of it exists on `main`. Data now comes from
the client's synced scorecards, fixtures, register and clearances, plus the CSVs an operator
uploads on the client's Scouting data page.
