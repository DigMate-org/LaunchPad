# Greeting CLI

The CLI accepts an optional display name as its first argument and prints one greeting to standard output. It trims surrounding whitespace and uses `world` when the name is absent or blank. It does not persist state.

`src/cli.ts` owns the command-line entry point. `src/greeting.ts` owns normalization and formatting. See [greeting verification](../verification/greeting.md) for example runs and tests.
