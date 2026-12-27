import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { verifyExpectedOrigin } from "../src/fs-browse"

describe("verifyExpectedOrigin", () => {
  const root = mkdtempSync(join(tmpdir(), "mikka-fs-"))
  const repo = join(root, "app")
  mkdirSync(join(repo, "src"), { recursive: true })
  mkdirSync(join(root, "plain"))
  execFileSync("git", ["init", "-q", repo])
  execFileSync("git", [
    "-C",
    repo,
    "remote",
    "add",
    "origin",
    "git@github.com:o/app.git",
  ])

  it("checks the exact checkout and GitHub origin against the asserted remote", async () => {
    expect(await verifyExpectedOrigin(repo, "https://github.com/o/app")).toBe(true)
    expect(await verifyExpectedOrigin(repo, "https://github.com/o/other")).toBe(false)
    expect(await verifyExpectedOrigin(join(repo, "src"), "https://github.com/o/app")).toBe(false)
    expect(await verifyExpectedOrigin(repo, "https://user:secret@github.com/o/app")).toBe(false)
    expect(await verifyExpectedOrigin(join(root, "plain"), "https://github.com/o/app")).toBe(false)
  })
})
