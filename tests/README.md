# Tests

Run these commands from the project root with shell startup disabled and a clean environment containing only the required variables.

| Suite | Location | Command |
| --- | --- | --- |
| Bun unit and integration tests | `unit/` | `bun test --timeout 15000` |
| Python discovery, evidence and backup tests | `python/` | `bun run test:python` |
| Browser checks | `*.browser.py`, `*.browser.ts`, `atlas-interaction.browser.js` | See [Verification](../docs/verification.md) and the relevant feature docs |

`unit/paths.ts` resolves the project root independently of the test file location. Runtime source remains under `operations/` and `client/`. Python tests receive `PYTHONPATH=operations` from the package script. Tests use disposable fixtures; keep screenshots and temporary files under the ignored project `_scratch/` folder. Private runtime metadata, live databases and backups stay outside Git.
