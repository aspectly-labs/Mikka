import { describe, expect, it } from "vitest"
import { desktopAppSettings } from "./bridge"

describe("stored desktop preferences", () => {
  const saved = { startAtLogin: true, menuBarIcon: false, preventSleep: true }

  it("accepts the three persisted switches and rejects a forged OS capability", () => {
    expect(desktopAppSettings.parse(saved)).toEqual(saved)
    expect(desktopAppSettings.safeParse({ ...saved, loginSupported: true }).success).toBe(false)
  })

  it("refuses incomplete or corrupt settings before applying them", () => {
    expect(desktopAppSettings.safeParse({ startAtLogin: true }).success).toBe(false)
    expect(desktopAppSettings.safeParse({ ...saved, preventSleep: "false" }).success).toBe(false)
  })
})
