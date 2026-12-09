# Verification evidence

Use one entry per affected behavior. Link the owning design or verification page when it exists.

- **Entry point and setup** — the command, API call, or user path and any state, fixture, or environment it needs.
- **Expected outcome** — the visible result, resulting state, or error a caller observes. Add another case when it exercises a distinct relevant branch.
- **Evidence** — command or steps, tested SHA when available, and the actual pass, fail, or unrun result. For a regression test include how it failed against the old implementation. Use a disposable checkout or fixture when comparing with the old code.
- **Follow-up** — any environment, platform, or live integration that still needs verification. Keep a pre-existing baseline failure distinct from the result for the change.

Use the lightest evidence that proves the behavior. A CLI may need only an exit status and an output assertion. An interactive flow may need a targeted assertion plus confirmation that data survives reload. Avoid counting an unrelated passing suite as coverage of the changed behavior.
