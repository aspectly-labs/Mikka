# Archive the native mobile client

- **Status:** Accepted
- **Date:** 2026-12-26
- **Decision owner:** Alex

The [temporary pause](2026-12-04-1748-archive-native-ios.md) assumed the existing iOS app would resume. The owner has retired that implementation. Any future native app starts from a new design and implementation.

Keep the [client history](../mobile.md), prior acceptance evidence and published artifacts available. Leave native build and OTA workflows disabled. Exclude native-only work from current acceptance.

Web and Electron share the product interface, including phone-width layouts. Preserve the shared `/api/mobile` endpoints and their contract tests.
