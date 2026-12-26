# Pause native iOS for the current phase

- **Status:** Superseded on 2026-12-26 by the [native mobile archive](../mobile.md). The former resumption instructions are historical.
- **Date:** 2026-12-04
- **Decision owner:** Alex

Native iOS development is paused for the current phase. The roadmap retains future iOS work. Frontend development and acceptance focus on Web and Electron, including their narrow layouts.

## During the pause

- Mark iOS-only work `paused` and leave it out of Agent work and current acceptance checklists.
- Keep source, tests, prior acceptance evidence, release workflows and access to already published artifacts available.
- Keep the native validation, build and OTA GitHub Actions workflows manually disabled for this phase.
- Continue to maintain shared backend logic, presentation contracts, locales and tokens for Web and Electron. The `/api/mobile` namespace has active callers in both frontends.

## Resume native work

When the roadmap returns to iOS, resume the retained work items and enable the existing native workflows. Revalidate the existing build and release requirements before publishing a new version.

See the [native client reference](../mobile.md) and [build source of truth](../../operations/build-source-of-truth.md).
