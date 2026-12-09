---
name: repository-bootstrap
description: Prepare a new repository or add missing development foundations to an existing repository. Use for scaffolding, the first commit, or an explicit request to add agent instructions, contributor docs, tests, or CI.
---

# Repository bootstrap

1. Establish the target owner, repository name, visibility, stack, and whether the target has any existing files or commits. For existing repositories, inspect the trusted base branch for instructions, docs, package and lock files, test commands, and CI. List what works and what is missing, with paths as evidence.
2. For a new project, use the bundled Node.js + TypeScript template when it fits. Follow [the template runbook](references/node-ts.md) for the generator and checks. For other stacks, adapt the same deliverables to the project's supported toolchain. For an existing project, preserve its conventions and prepare only the agreed additions in a normal PR.
3. Ensure the result has a root `AGENTS.md`, runnable README, contributor guide, design and verification indexes, a behavior test, a dependency lock file, and CI that invokes the documented commands. In `AGENTS.md`, put shared rules first and route each task type to its workflow. In each workflow, link to the feature or subsystem reference only where a step needs it. Use `layered-ci-gates` for CI design. Keep feature verification pages focused on entry point, setup, expected behavior, and evidence.
4. Verify the result in a clean directory. Run the documented install, check, test, and start commands. If you cannot execute a step, report it as unverified and give the command and reason.
5. Report the files and checks, any outstanding settings, and the repository URL and commit if already published. Repository creation and the first push require the maintainer's authorized GitHub workflow. For an installed repository, follow LaunchPad's onboarding and task delivery flow for confirmed changes.
