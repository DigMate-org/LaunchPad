---
name: repository-bootstrap
description: Prepare a new repository or add missing development foundations to an existing repository. Use for scaffolding, the first commit, or an explicit request to add agent instructions, contributor docs, tests, or CI.
---

# Repository bootstrap

1. Read the [repository creation standard](references/repository-standard.md). Confirm the project goal, target, runtime, first usable behavior, and whether a repository already exists.
2. For a new Node.js + TypeScript project, follow [the template runbook](references/node-ts.md). Use the scaffold for the baseline, then adapt it to the real project and verify the standard. For other stacks, use their supported toolchain to meet the same acceptance criteria.
3. For an existing repository, inspect the trusted base branch for instructions, docs, build and test commands, and CI. List gaps with paths as evidence. Preserve established conventions and deliver the agreed additions in a normal PR.
4. Verify in a clean checkout, then report the completion record. Publish through the authorized GitHub connection when requested. Use LaunchPad onboarding after the repository has a commit and the App is installed.
