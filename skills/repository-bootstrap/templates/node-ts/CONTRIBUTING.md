# Contributing

Use Node.js 22.13 or newer. Run the same verification commands locally and in GitHub Actions.

```sh
npm ci
npm run check
npm test
```

`npm run check` checks types. `npm test` builds the TypeScript and runs the behavior tests. Use `npm run build` to build without testing.

For a bug fix, first show that the regression assertion fails against the old behavior, then show that it passes with the fix. Update the affected design and verification pages when observable behavior changes. Explain which paths are covered and which checks were left unrun in the PR.
