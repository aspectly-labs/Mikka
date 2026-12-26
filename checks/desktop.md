# Desktop runtime and fixture cleanup

Run on 2026-12-26 with PostgreSQL 17.11, Electron and Xvfb. Bundled and hosted modes used the same renderer. The local fixture used two synthetic identities and a loopback gateway without an external skills identity.

- Backend and harness `794132da7486db66b224c8b718be937f05cfbe98`
- Frontend `faf84fdfd574d434cda0b1afbfc5a917d8a50ac7`. The frontend merge at `6eb10a41f913d93cb1607b31ee5a41f5beb0327d` differs only in an unrelated test assertion.
- Bundled authentication and IPC smoke passed 9/9.
- Lifecycle passed 8/8, including offline cold start, reconnect, notification click, account isolation and sign-out. All 6 cleanup steps passed.
- Both Markdown readers rendered before capture. The four Markdown comparisons matched pixel-for-pixel. Fixture cleanup completed with zero page exceptions.

## Strict visual comparison

The 0.1% threshold is unchanged. The full comparison failed. 64 of 70 images passed. The three differing surfaces in each theme exercise the native versus Web sign-in, the bundled server selector, and distinct request identifiers for unavailable skills. No extra mask or exception was added.

| Theme | Screen | Pixels changed |
| --- | --- | ---: |
| light | sign-in | 2.36806% |
| dark | sign-in | 3.42076% |
| light | settings-account | 0.37492% |
| light | settings-skills-mcp | 0.14969% |
| dark | settings-account | 3.45409% |
| dark | settings-skills-mcp | 0.14985% |

The complete comparison ran from 2026-12-26T13:36:26.149Z to 2026-12-26T13:39:45.996Z. A prior capture was interrupted when a renderer exited during memory pressure. Its database retained the fixture, so the complete run used a new isolated database. The local run used a foreground daemon and scripted desktop dialog and notification interactions. It did not publish or notarize installers.
