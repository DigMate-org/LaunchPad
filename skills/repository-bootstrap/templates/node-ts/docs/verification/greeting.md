# Verify the greeting CLI

**Setup** — Run `npm ci` and `npm run build` in a clean checkout.

| Entry point | Expected evidence |
| --- | --- |
| `npm start -- "  Ada  "` | The CLI prints `Hello, Ada!`. |
| `npm start` or `npm start -- "  "` | The CLI prints `Hello, world!`. |

`npm test` builds and exercises the same CLI with these inputs. The assertions are in `test/greeting.test.mjs`.
