import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, symlinkSync, renameSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { conflictPath, createDriveMirror, createRunDrive, localDrivePath, type DriveCall } from "./run-drive"

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex")
const scopeId = "0f8fad5b-d9cb-469f-a165-70867728950e"
const runId = "1a2b3c4d-0000-4000-8000-000000000000"

/** An in-memory Drive folder with the server's compare-and-swap on its head digest. */
function fakeDrive() {
  const files = new Map<string, Buffer>()
  let volumeId: string | null = null
  const head = () => sha(JSON.stringify([...files.entries()].sort().map(([path, bytes]) => [path, sha(bytes)])))
  const calls: string[] = []
  const deletes: string[] = []
  const call: DriveCall = async (name, args) => {
    calls.push(name)
    if (name === "drive_list") return { isError: false, value: { volumes: volumeId ? [{ id: volumeId, headDigest: head(), entryCount: files.size }] : [], volume: volumeId ? { id: volumeId, headDigest: head(),
      entries: [...files.entries()].map(([path, bytes]) => ({ path, sizeBytes: bytes.length, sha256: sha(bytes) })) } : null } }
    if (name === "drive_read") {
      const bytes = files.get(String(args.path))
      return bytes ? { isError: false, value: { content: bytes.toString("base64") } } : { isError: true, value: { error: "interop_not_found" } }
    }
    if (name === "drive_write") {
      if (args.content === undefined) deletes.push(String(args.path))
      volumeId ??= "vol_A"
      if (args.expectedDigest !== head()) return { isError: true, value: { error: "interop_drive_conflict", headDigest: head() } }
      if (args.content === undefined) files.delete(String(args.path))
      else files.set(String(args.path), Buffer.from(String(args.content), "base64"))
      return { isError: false, value: { volumeId, headDigest: head() } }
    }
    throw new Error(name)
  }
  return { files, call, calls, deletes, seed: (path: string, text: string) => { volumeId ??= "vol_A"; files.set(path, Buffer.from(text)) } }
}

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function mirror(drive: ReturnType<typeof fakeDrive>, write = true, run = runId, call = drive.call) {
  const root = mkdtempSync(join(tmpdir(), "run-drive-"))
  roots.push(root)
  return { root, folder: join(root, "thread", scopeId), drive: createDriveMirror({ root, runId: run, scopes: [{ scope: "thread", scopeId, write }], call }) }
}

describe("run Drive mirror", () => {
  it("uploads local edits but never sends a delete from a missing file", async () => {
    const remote = fakeDrive()
    remote.seed("notes/plan.md", "v1")
    remote.seed("old.txt", "gone soon")
    const { folder, drive } = mirror(remote)
    await drive.pull()
    expect(readFileSync(join(folder, "notes/plan.md"), "utf8")).toBe("v1")
    writeFileSync(join(folder, "notes/plan.md"), "v2")
    writeFileSync(join(folder, "new.md"), "fresh")
    rmSync(join(folder, "old.txt"))
    await drive.push()
    expect(remote.files.get("notes/plan.md")?.toString()).toBe("v2")
    expect(remote.files.get("new.md")?.toString()).toBe("fresh")
    expect(remote.files.get("old.txt")?.toString()).toBe("gone soon")
    expect(remote.deletes).toEqual([])
    remote.calls.length = 0
    await drive.push()
    expect(remote.calls).toEqual([]) // nothing changed, no request
  })

  it.each(["missing folder", "oversize file", "symlink", "directory"] as const)(
    "keeps a synchronized file when its local observation is a %s", async reason => {
      const remote = fakeDrive()
      remote.seed("keep.txt", "remote original")
      const { folder, drive } = mirror(remote)
      await drive.pull()
      const local = join(folder, "keep.txt")
      if (reason === "missing folder") renameSync(folder, folder + "-offline")
      else if (reason === "oversize file") writeFileSync(local, Buffer.alloc(4 * 1024 * 1024 + 1))
      else {
        rmSync(local)
        if (reason === "directory") mkdirSync(local)
        else symlinkSync("not-a-mirror-file", local)
      }
      expect(await drive.push()).toBe(false)
      expect(remote.deletes).toEqual([])
      expect(remote.files.get("keep.txt")?.toString()).toBe("remote original")
    },
  )

  it("retains the baseline and disables stale writes after the scope becomes unreadable", async () => {
    const remote = fakeDrive()
    remote.seed("keep.txt", "remote")
    let denied = false
    const call: DriveCall = (name, args) => denied && name === "drive_list"
      ? Promise.resolve({ isError: true, value: { error: "interop_not_found" } })
      : remote.call(name, args)
    const { folder, drive } = mirror(remote, true, runId, call)
    await drive.pull()
    denied = true
    expect(await drive.pull()).toBe(false)
    rmSync(join(folder, "keep.txt"))
    writeFileSync(join(folder, "new.txt"), "stale view")
    expect(await drive.push()).toBe(false)
    expect([...remote.files.keys()]).toEqual(["keep.txt"])
    expect(remote.deletes).toEqual([])
  })

  it("a truncated remote listing is not proof of removal, even when a local file changed", async () => {
    const remote = fakeDrive()
    remote.seed("keep.txt", "original")
    let partial = false
    const call: DriveCall = async (name, args) => {
      const reply = await remote.call(name, args)
      if (partial && name === "drive_list") (reply.value.volume as { entries: unknown[] }).entries = []
      return reply
    }
    const { folder, drive } = mirror(remote, true, runId, call)
    await drive.pull()
    writeFileSync(join(folder, "keep.txt"), "mine")
    partial = true
    expect(await drive.pull()).toBe(false)
    expect(readFileSync(join(folder, "keep.txt"), "utf8")).toBe("mine")
    expect(await drive.push()).toBe(false)
    expect(remote.files.get("keep.txt")?.toString()).toBe("original")
    expect(remote.deletes).toEqual([])
  })

  it("a previously mirrored file over the remote read bound remains incomplete at checkpoints until a full pull", async () => {
    const remote = fakeDrive()
    remote.seed("keep.txt", "old")
    const { folder, drive } = mirror(remote)
    expect(await drive.pull()).toBe(true)
    remote.files.set("keep.txt", Buffer.alloc(1024 * 1024 + 1))
    expect(await drive.pull()).toBe(false)
    expect(readFileSync(join(folder, "keep.txt"), "utf8")).toBe("old")
    remote.calls.length = 0
    expect(await drive.push()).toBe(false)
    expect(remote.calls).toEqual([])
    expect(remote.deletes).toEqual([])
    remote.seed("keep.txt", "readable again")
    expect(await drive.pull()).toBe(true)
    expect(await drive.push()).toBe(true)
    expect(readFileSync(join(folder, "keep.txt"), "utf8")).toBe("readable again")
  })

  it("the same count from a different head cannot advance the saved checkpoint", async () => {
    const remote = fakeDrive()
    remote.seed("keep.txt", "remote")
    let mismatched = false
    const { root, folder, drive } = mirror(remote, true, runId, async (name, args) => {
      const reply = await remote.call(name, args)
      if (mismatched && name === "drive_list") (reply.value.volumes as { headDigest: string }[])[0]!.headDigest = sha("different snapshot")
      return reply
    })
    expect(await drive.pull()).toBe(true)
    const saved = join(root, ".state", `thread-${scopeId}.json`)
    const original = readFileSync(saved, "utf8")
    mismatched = true
    remote.seed("keep.txt", "newer")
    expect(await drive.pull()).toBe(false)
    expect(readFileSync(saved, "utf8")).toBe(original)
    expect(readFileSync(join(folder, "keep.txt"), "utf8")).toBe("remote")
    writeFileSync(join(folder, "keep.txt"), "local")
    expect(await drive.push()).toBe(false)
    expect(remote.calls).not.toContain("drive_write")
    expect(remote.files.get("keep.txt")?.toString()).toBe("newer")
  })

  it.each([{ volumeId: "another-volume", headDigest: sha("other") }, { volumeId: "vol_A", headDigest: "not-a-digest" }])(
    "a malformed or wrong-volume write receipt cannot advance the saved checkpoint", async receipt => {
      const remote = fakeDrive()
      remote.seed("note.md", "original")
      const { folder, root, drive } = mirror(remote, true, runId, (name, args) => name === "drive_write"
        ? Promise.resolve({ isError: false, value: receipt }) : remote.call(name, args))
      expect(await drive.pull()).toBe(true)
      const saved = join(root, ".state", `thread-${scopeId}.json`)
      const original = readFileSync(saved, "utf8")
      writeFileSync(join(folder, "note.md"), "local edit")
      expect(await drive.push()).toBe(false)
      expect(readFileSync(saved, "utf8")).toBe(original)
      expect(readFileSync(join(folder, "note.md"), "utf8")).toBe("local edit")
      expect(remote.files.get("note.md")?.toString()).toBe("original")
    },
  )

  it("the daemon's actual MCP entry point reports an incomplete push without issuing a delete", async () => {
    const remote = fakeDrive()
    remote.seed("keep.txt", "unchanged")
    const root = mkdtempSync(join(tmpdir(), "run-drive-rpc-"))
    roots.push(root)
    const endpoint = new URL("http://127.0.0.1/api/mcp")
    const drive = await createRunDrive({
      root, endpoint, signal: new AbortController().signal,
      assignment: { runId, issueId: "issue", deviceId: "device", repoId: "repo", baseBranch: "main", harness: "mock", prompt: "Synthetic",
        mcp: { url: endpoint.href, token: "mkw_" + randomBytes(32).toString("base64url"), mailbox: true } },
      fetch: async (_url, init) => {
        const packet = JSON.parse(String(init?.body))
        if (packet.method === "notifications/initialized") return new Response(null, { status: 202 })
        let result: unknown
        if (packet.method === "initialize") result = { protocolVersion: "2025-03-26" }
        else {
          expect(packet.method).toBe("tools/call")
          const reply = packet.params.name === "drive_sync_scopes"
            ? { isError: false, value: { scopes: [{ scope: "thread", scopeId, write: true }] } }
            : await remote.call(packet.params.name, packet.params.arguments)
          result = { isError: reply.isError, content: [{ type: "text", text: JSON.stringify(reply.value) }] }
        }
        return Response.json({ jsonrpc: "2.0", id: packet.id, result })
      },
    })
    expect(drive).toBeDefined()
    expect(await drive!.pull()).toBe(true)
    const folder = drive!.folders[0]!.path
    rmSync(join(folder, "keep.txt"))
    writeFileSync(join(folder, "empty.md"), "")
    expect(await drive!.push()).toBe(false)
    expect(remote.files.get("keep.txt")?.toString()).toBe("unchanged")
    expect(remote.files.has("empty.md")).toBe(true) // zero bytes is a put, not a deletion
    expect(remote.deletes).toEqual([])
  })

  it("a folder over the walk limit makes no writes or deletions", async () => {
    const remote = fakeDrive()
    remote.seed("keep.txt", "remote")
    const call: DriveCall = (name, args) => {
      if (name === "drive_write") throw new Error("partial scan attempted a write")
      return remote.call(name, args)
    }
    const observed: string[] = []
    const { folder, drive } = mirror(remote, true, runId, async (name, args) => {
      observed.push(name)
      return call(name, args)
    })
    await drive.pull()
    rmSync(join(folder, "keep.txt"))
    for (let i = 0; i < 2001; i++) writeFileSync(join(folder, String(i)), "")
    expect(await drive.push()).toBe(false)
    expect(observed).not.toContain("drive_write")
    expect(remote.deletes).toEqual([])
    expect(remote.files.get("keep.txt")?.toString()).toBe("remote")
  })

  it("a changed remote file remains untouched when the local copy disappears", async () => {
    const remote = fakeDrive()
    remote.seed("keep.txt", "base")
    const { folder, drive } = mirror(remote)
    await drive.pull()
    remote.seed("keep.txt", "newer remote")
    rmSync(join(folder, "keep.txt"))
    expect(await drive.push()).toBe(false)
    expect(remote.deletes).toEqual([])
    expect(remote.files.get("keep.txt")?.toString()).toBe("newer remote")
  })

  it("creates an empty scope's folder on the first write", async () => {
    const remote = fakeDrive()
    const { folder, drive } = mirror(remote)
    await drive.pull()
    writeFileSync(join(folder, "a.md"), "first")
    await drive.push()
    expect(remote.files.get("a.md")?.toString()).toBe("first")
  })

  it("a newer remote version wins the path; the local one is kept beside it", async () => {
    const remote = fakeDrive()
    remote.seed("plan.md", "base")
    const { folder, drive } = mirror(remote)
    await drive.pull()
    remote.files.set("plan.md", Buffer.from("theirs"))
    writeFileSync(join(folder, "plan.md"), "mine")
    await drive.push()
    expect(remote.files.get("plan.md")?.toString()).toBe("theirs")
    expect(remote.files.get(conflictPath("plan.md", runId))?.toString()).toBe("mine")
    expect(readFileSync(join(folder, "plan.md"), "utf8")).toBe("theirs")
    expect(readFileSync(join(folder, "plan.conflict-1a2b3c4d.md"), "utf8")).toBe("mine")
  })

  it("a refused conflict-copy write never wipes the only local copy, even on a later pull", async () => {
    const remote = fakeDrive()
    remote.seed("plan.md", "base")
    const { folder, drive } = mirror(remote)
    await drive.pull()
    remote.seed("plan.md", "new remote")
    remote.seed(conflictPath("plan.md", runId), "another edit")
    writeFileSync(join(folder, "plan.md"), "unpublished")
    expect(await drive.push()).toBe(false)
    expect(await drive.pull()).toBe(false)
    expect(readFileSync(join(folder, "plan.md"), "utf8")).toBe("unpublished")
    expect(remote.files.get("plan.md")?.toString()).toBe("new remote")
    expect(remote.files.get(conflictPath("plan.md", runId))?.toString()).toBe("another edit")
    expect(remote.deletes).toEqual([])
  })

  it("two stale paths in one checkpoint cannot overwrite each other's remote winner", async () => {
    const remote = fakeDrive()
    for (const path of ["a.md", "b.md"]) remote.seed(path, "old")
    const { folder, drive } = mirror(remote)
    await drive.pull()
    for (const path of ["a.md", "b.md"]) {
      remote.seed(path, "their change")
      writeFileSync(join(folder, path), "mine")
    }
    expect(await drive.push()).toBe(true)
    for (const path of ["a.md", "b.md"]) {
      expect(remote.files.get(path)?.toString()).toBe("their change")
      expect(remote.files.get(conflictPath(path, runId))?.toString()).toBe("mine")
    }
    expect(remote.deletes).toEqual([])
  })

  it("a concurrent change to another path is merged, not reported as a conflict", async () => {
    const remote = fakeDrive()
    remote.seed("a.md", "a")
    const { folder, drive } = mirror(remote)
    await drive.pull()
    remote.files.set("b.md", Buffer.from("someone else"))
    writeFileSync(join(folder, "a.md"), "a2")
    await drive.push()
    expect(remote.files.get("a.md")?.toString()).toBe("a2")
    expect(remote.files.get("b.md")?.toString()).toBe("someone else")
    expect([...remote.files.keys()].some(path => path.includes(".conflict-"))).toBe(false)
  })

  it("a remote deletion removes the mirrored file; a read-only folder never writes", async () => {
    const remote = fakeDrive()
    remote.seed("a.md", "a")
    const { folder, drive } = mirror(remote, false)
    await drive.pull()
    remote.files.delete("a.md")
    await drive.pull()
    expect(existsSync(join(folder, "a.md"))).toBe(false)
    writeFileSync(join(folder, "b.md"), "local only")
    remote.calls.length = 0
    await drive.push()
    expect(remote.calls).toEqual([])
  })

  it("never maps a Drive path outside its folder and never uploads a link", async () => {
    expect(localDrivePath("/x/f", "../etc/passwd")).toBeNull()
    expect(localDrivePath("/x/f", "/abs")).toBeNull()
    expect(localDrivePath("/x/f", "a/./b")).toBeNull()
    expect(localDrivePath("/x/f", "a/b.md")).toBe("/x/f/a/b.md")
    const remote = fakeDrive()
    const { folder, drive } = mirror(remote)
    await drive.pull()
    mkdirSync(join(folder, "sub"), { recursive: true })
    symlinkSync("/etc/hostname", join(folder, "sub", "link"))
    await drive.push()
    expect(remote.files.size).toBe(0)
  })
})
