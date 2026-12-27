# Use headless Chromium for hosted Web PR tests

- Date: 2026-12-04
- **Status:** Accepted
- Supersedes in part: [2026-11-27-1100-electron-e2e-ci-no-pixel-diff.md](2026-11-27-1100-electron-e2e-ci-no-pixel-diff.md), for hosted Web PR browser selection.
- Living standard: [Engineering Handbook](../../engineering/HANDBOOK.md#frontend-verification-local-visual-review-and-browser-e2e-ci-aspectly-labsmikka-hosted-ui).

Ready hosted UI PRs run path-routed Playwright tests against the compiled Fixture Mode app in headless Chromium. Desktop and touch viewport cases cover the product's primary Web engine. Native desktop startup and preload paths also run the matching Electron specs.

The check remains `Cloudflare Electron E2E` so the same result gates Mergify admission. Changes with unknown routing retain broad coverage. Main and Desktop releases retain the Electron golden smoke. Nightly continues to run every Electron spec and the full browser matrix, including WebKit for mobile browser compatibility.

Keep DOM and behavior assertions on the actual renderer, without CI pixel comparison. Keep failure artifacts private and visual review local to cloud Linux. Implementation takes effect when the hosted UI runner change reaches its `main` branch.
