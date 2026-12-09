---
name: repository-development
description: Implement a feature or fix a defect in a repository, verify it at its real entry points, and prepare the behavior and evidence for a pull request.
---

# Repository development

1. Read the task's acceptance criteria and the trusted `AGENTS.md`. Open only the relevant subsystem and verification pages. Trace the actual entry point, affected callers, state, and failure paths in source. For an unfamiliar or complex task, use the existing planning and debugging skills as needed.
2. Turn the acceptance criteria into observable behavior. For a bug fix, reproduce the behavior on the old implementation and show that the regression test fails for the expected reason before the fix and passes afterward. A compilation error or skip is not evidence of the bug. If the old behavior cannot be exercised, record the reason and the check you ran instead.
3. Make the smallest complete change for the task. Use the repository's own check and test commands. Verify applicable success, failure, empty-input, and persistence paths at their real entry points. When an interface, state transition, or failure behavior changes, update the owning design or verification page in the same PR. Keep verification instructions scoped to the feature and include setup, commands, and observable results.
4. Deliver a PR description with the trigger, before and after behavior, affected interface or subsystem, and actual validation results. Name the reviewed commit when available. Report failed and unrun checks with their reasons. Follow the existing LaunchPad delivery and independent QA flow.

See [verification evidence](references/verification.md) for the record to hand to the reviewer.
