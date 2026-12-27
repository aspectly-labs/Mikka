import { describe, expect, it } from "vitest"

import { hostedApiUpgrade, hostedApiUpgradeRequired, meetsMinimumVersion } from "./version"

describe("client version gate", () => {
  it("compares semantic versions numerically", () => {
    expect(meetsMinimumVersion("0.0.1", "0.0.1")).toBe(true)
    expect(meetsMinimumVersion("0.10.0", "0.9.9")).toBe(true)
    expect(meetsMinimumVersion("0.9.9", "0.10.0")).toBe(false)
    expect(meetsMinimumVersion("1.0.0-beta.1", "1.0.0")).toBe(true)
    expect(meetsMinimumVersion(undefined, "0.0.1")).toBe(false)
    expect(meetsMinimumVersion("banana", "0.0.1")).toBe(false)
    expect(meetsMinimumVersion("1.2", "0.0.1")).toBe(false)
    expect(() => meetsMinimumVersion("1.0.0", "x")).toThrow()
  })
})

describe('hosted API compatibility floor', () => {
  it('refuses old installed clients with a cause and accepts the floor or a newer reader', () => {
    for (const [version, code] of [[null, 'api_version_missing'], ['0', 'api_version_below_floor'], ['banana', 'api_version_invalid']] as const) {
      const headers = new Headers({ 'x-mikka-client': 'mobile', ...(version === null ? {} : { 'x-mikka-api-version': version }) })
      const refusal = hostedApiUpgradeRequired(headers, 1)
      expect(refusal).toMatchObject({ error: 'update_required', minApiVersion: 1, cause: { code, minimum: 1 } })
      expect(hostedApiUpgrade(refusal)).toEqual(refusal)
    }
    for (const version of ['1', '2']) expect(hostedApiUpgradeRequired(new Headers({ 'x-mikka-api-version': version }), 1)).toBeNull()
    for (const version of ['01', '-1', '1.2', '1e3', '9007199254740992']) {
      expect(hostedApiUpgradeRequired(new Headers({ 'x-mikka-api-version': version }), 1)?.cause.code).toBe('api_version_invalid')
    }
    for (const kind of ['desktop', 'mobile', 'daemon', 'cli']) {
      expect(hostedApiUpgradeRequired(new Headers({ 'x-mikka-client': kind }), 1)?.cause.code).toBe('api_version_missing')
    }
    expect(hostedApiUpgradeRequired(new Headers({ 'x-mikka-client': 'desktop' }))).toBeNull()
    expect(hostedApiUpgradeRequired(new Headers(), 1)).toBeNull()
    const unknown = new Headers({ 'x-mikka-client': 'watch' })
    expect(hostedApiUpgradeRequired(unknown, 1)).toBeNull()
    unknown.set('x-mikka-api-version', '0')
    expect(hostedApiUpgradeRequired(unknown, 1)?.cause.code).toBe('api_version_below_floor')
    expect(hostedApiUpgradeRequired(new Headers({ 'x-mikka-client-version': '0.0.456' }), 1)?.cause.code).toBe('api_version_missing')
    expect(hostedApiUpgradeRequired(new Headers({ 'x-mikka-client-kind': 'mobile' }), 1)?.cause.code).toBe('api_version_missing')
    expect(hostedApiUpgrade({ error: 'unrelated' })).toBeNull()
    expect(hostedApiUpgrade({ error: 'update_required', minVersion: '1', message: 'Update' })).toBeNull()
  })
})
