// device.json keeps one device id for the machine (ADR ORV-284).
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { deviceStatusFile, loadDeviceFile, loadDeviceStatusFile, writeDeviceStatusSnapshot } from "../src/device-file"

describe("loadDeviceFile", () => {
  it("drops the per-workspace ids of older files and keeps the current id", () => {
    expect(
      loadDeviceFile({
        credential: "c",
        deviceId: "d-1",
        workspaceId: "w-1",
        deviceIds: { "w-1": "d-1", "w-2": "d-2" },
      })
    ).toEqual({ credential: "c", deviceId: "d-1", workspaceId: "w-1" })
  })

  it("takes a saved id when the file has no current one", () => {
    expect(loadDeviceFile({ deviceIds: { "w-2": "d-2" } })).toEqual({
      deviceId: "d-2",
    })
  })

  it("reads a missing or broken file as empty", () => {
    expect(loadDeviceFile(undefined)).toEqual({})
    expect(loadDeviceFile("nope")).toEqual({})
  })
})

describe("device status projection", () => {
  it("keeps only the non-secret identity the desktop may read", () => {
    expect(deviceStatusFile({ credential: "secret", deviceId: "d-1", workspaceId: "w-1", repos: [] })).toEqual({
      deviceId: "d-1",
      workspaceId: "w-1",
      signedIn: true,
    })
  })

  it("drops malformed and unexpected persisted fields", () => {
    expect(loadDeviceStatusFile({ deviceId: 42, workspaceId: "w-1", signedIn: "yes", credential: "secret" })).toEqual({
      workspaceId: "w-1",
      signedIn: false,
    })
  })
})


describe("writeDeviceStatusSnapshot", () => {
  it("reports failure instead of throwing", () => {
    const blocker = join(process.cwd(), `device-status-blocker-${process.pid}`)
    writeFileSync(blocker, "not a directory")
    expect(writeDeviceStatusSnapshot(join(blocker, "device-status.json"), { credential: "secret" })).toBeInstanceOf(Error)
    rmSync(blocker, { force: true })
  })
})
