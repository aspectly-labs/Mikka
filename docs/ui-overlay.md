# Shared Web and Electron frontend

Develop the [browser application](https://app.aspectlylabs.com/mikka) and the Electron renderer in [Mikka-frontend](https://github.com/aspectly-labs/Mikka-frontend). Both use the same React application. Mikka owns the server, the native shell and the integration build. The [marketing site](https://aspectlylabs.com/mikka) lives separately in `mikka-web`.

## What the build compiles

For an official build, check out the selected Mikka-frontend commit inside Mikka at `.hosted-ui/`. The directory name and the `overlaySource` field are retained build conventions. [Build ownership and release](operations/build-source-of-truth.md) describes how the release selects and verifies the two commits.

[The checkout contract](../lib/ui-overlay.mjs) requires these files inside the frontend repository.

| File | Role |
| --- | --- |
| `apps/web/index.html` | Vite document for both targets |
| `apps/web/src/main.tsx` | Shared application entry |
| `packages/ui/src/workspace.css` | Product styles |
| `packages/client/src/transport.ts` | Client transport |

[The application plugin](../apps/frontend/scripts/application-plugin.mjs) injects Mikka's browser runtime for Web. Electron supplies its preload bridge and uses [the same Vite build](../apps/desktop/scripts/build-renderer.mjs) with the desktop target. The build records the renderer inputs and used RPC actions in `renderer-manifest.json`.

### Local verification

With dependencies installed in Mikka and the intended frontend commit checked out at `.hosted-ui`, run from the Mikka root.

```sh
pnpm --dir .hosted-ui install --frozen-lockfile --ignore-scripts --ignore-pnpmfile
export MIKKA_UI_OVERLAY_DIR="$PWD/.hosted-ui"
export MIKKA_UI_OVERLAY_SHA="$(git -C .hosted-ui rev-parse HEAD)"
export MIKKA_REQUIRE_OFFICIAL_UI=1
pnpm --filter @mikka/frontend test
pnpm test:desktop-release-guard
```

The directory must resolve inside Mikka. Release builds check the full 40-character SHA against the checkout. The requirement switch makes a missing checkout fail tests that need the product UI. The desktop release compiles the renderer before loading signing credentials and packages the prebuilt output.

## Builds without a frontend checkout

Leave both overlay variables unset. [The installation build](../scripts/build-installation.mjs) defaults to the server, including its status and authentication pages. The standalone frontend and development desktop shell use [the headless page](../apps/frontend/src/headless.ts). Public CI can exercise the native shell in this mode. Official production Web and desktop builds require the frontend checkout.

## Paired changes

Run the [frontend checks](https://github.com/aspectly-labs/Mikka-frontend/blob/main/CONTRIBUTING.md) in Mikka-frontend. Verify the proposed pair together, including server methods, renderer RPC actions and the relevant browser and desktop journeys. A headless build alone provides no evidence of product UI behavior.

The release planner reads the reviewed frontend SHA from `overlaySource` in the operations repository's `deploy-build-inputs.json`. Keep the original backend and frontend revisions together when interpreting an existing release receipt or reproducing a historical build.

## Archived iOS client and shared API

The [native iOS client](design/mobile.md) is archived. Its source was under `mobile-next/apps/mobile` in `mikka-hosted-ui`. The native build and OTA workflows have been removed. The original public 1.x client was removed in [the 2026-11-25 decision](design/decisions/2026-11-25-0915-delete-legacy-apps-mobile.md).

The [shared API contract](design/work-domain-api.md#files-and-shared-browser-endpoints) lists the remaining `/api/mobile` paths. Web and Electron still use image reads and browser sign-in. Existing subscribers can inspect and revoke push bindings.

## Historical renderer

The [frontend decision](design/decisions/2026-12-25-0600-unify-warp-factory-and-stripe-standards.md) froze `mikka-hosted-ui` and `MikkaUI`. The [previous build guide](https://github.com/aspectly-labs/Mikka/blob/fc5e2798a7c4c2cd2a00b6226768e478303bbcd8/docs/ui-overlay.md) records the old renderer, component licenses, paired merge order and chat presentation. Keep private component source out of both public repositories.
