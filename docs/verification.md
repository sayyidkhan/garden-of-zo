# Verification

[Project overview](../README.md). Code paths and commands are relative to the project root.

Run `bun test` for changes. Bun tests live in `tests/unit/`. Run `bun run test:python` for Python tests in `tests/python/`; the script supplies the operations module path. Run credential-free checks with shell startup disabled and a clean environment containing only required variables. Feature-specific checks also appear in the corresponding reference docs. See [Migration](migration.md) for deployment acceptance evidence.

## Browser verification

Run `python3.12 tests/unified-list.browser.py` for private List state, navigation, responsive layouts and public privacy. Set `GARDEN_PRIVATE_TEST_URL=http://127.0.0.1:9100` and `GARDEN_PUBLIC_TEST_URL=http://127.0.0.1:9101` for the deployed gateways. Run `bun tests/atlas-camera.browser.ts` for desktop/mobile Atlas interaction; `ATLAS_TEST_URL` can point to a deployed Atlas URL. Browser output/screenshots belong under `_scratch/`.

Run `bun test` and `python3.12 tests/column-controls.browser.py` for column filter intersections, numeric/date ordering, saved state, menu keyboard behaviour, responsive layouts and public/private boundaries. The same gateway environment variables apply.

These local checks do not replace verification through Zo's external authenticated edge. Public homepages remain public and private homepages require owner sign-in. See the migration document for the recorded acceptance checks.
