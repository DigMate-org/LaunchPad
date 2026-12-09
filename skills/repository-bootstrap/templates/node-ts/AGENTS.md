# Repository guide

Read [CONTRIBUTING.md](CONTRIBUTING.md) for development commands. Application code lives in `src/` and behavior tests in `test/`. Start with the relevant page in the [design index](docs/design/README.md) and [verification index](docs/verification/README.md).

Run `npm ci`, `npm run check`, and `npm test` before handing off code. The test command builds the project. When observable behavior changes, update the affected design and verification pages in the same PR. Record the behavior, actual results, and checks you could not run.
