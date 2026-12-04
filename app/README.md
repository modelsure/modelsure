# ModelSure app

The web app for ModelSure: React, TypeScript and Vite. Every screen reads through one interface,
`src/data/DataSource.ts`, which has two implementations:

- `FixtureDataSource` plays the demo scenarios in `../fixtures/data`. Nothing leaves the browser.
- `HttpDataSource` calls the `/api/v1` API of `modelsure serve`.

The page chooses one when it loads. `modelsure serve` adds a
`<script id="modelsure-config">` tag to `index.html` with `{"data":"http"}` and what the server can
do. `modelsure demo` adds `{"data":"fixture"}`. With no tag (the dev server, a static host), the
build setting `VITE_DATA` decides: `http` uses the API, anything else uses the demo scenarios.

## Develop

From the repository root:

```sh
pnpm install
pnpm --filter app dev            # demo scenarios on http://localhost:5173
```

To work against a real server, start one in another terminal, then run the dev server in http
mode. Vite forwards `/api` to `MODELSURE_URL` (default `http://localhost:4000`):

```sh
cd engine && uv run modelsure serve
VITE_DATA=http pnpm --filter app dev
```

## Check

```sh
pnpm --filter app typecheck
pnpm --filter app test
pnpm lint                        # from the root
```

## Ship with the engine

`node scripts/build-app.mjs` (from the root) builds the app and copies it into
`engine/src/modelsure/api/static/`. That folder is git-ignored, and the engine's wheel always
includes it. Run the script before building the wheel or the Docker image.
