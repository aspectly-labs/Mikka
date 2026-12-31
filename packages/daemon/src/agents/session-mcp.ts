// Native clients register stdio servers once per session. Forward that same
// stdio stream to the active turn's ordinary MCP child. Keep its run token,
// handoff and captures out of the longer-lived CLI process.
import { spawn, type ChildProcessByStdio } from "node:child_process"
import { mkdtempSync, rmSync, symlinkSync, unlinkSync } from "node:fs"
import { createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Readable, Writable } from "node:stream"
import { once } from "node:events"
import { MCP_SERVER_SCRIPT, type McpServerSpec } from "./run-context"

export class SessionMcp {
  private readonly dir = mkdtempSync(join(tmpdir(), "mikka-"))
  private readonly pipe = process.platform === "win32" ? "\\\\.\\pipe\\" + this.dir.split("\\").at(-1) : join(this.dir, "stdio")
  private readonly server = createServer(socket => {
    if (this.socket || !this.turn) { socket.destroy(); return }
    this.socket = socket
    socket.on("error", () => socket.destroy())
    socket.once("close", () => {
      if (this.socket !== socket) return
      this.stopChild()
      this.socket = undefined
    })
    this.connect()
  })
  private socket?: Socket
  private child?: ChildProcessByStdio<Writable, Readable, null>
  private turn?: { server: McpServerSpec; cwd: string }
  private github?: string
  readonly spec: McpServerSpec = {
    command: process.execPath, args: [MCP_SERVER_SCRIPT, "--pipe", this.pipe],
    env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {},
  }

  async listen() {
    this.server.listen(this.pipe)
    await once(this.server, "listening")
  }

  private removeGithubLink() {
    if (!this.github) return
    const link = this.github
    this.github = undefined
    try {
      unlinkSync(link)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }

  // Only the path passed to the CLI stays stable. The run owns the gh
  // directory and revokes its contents when its lease ends.
  gitEnvironment(env?: Record<string, string>) {
    const dir = env?.GH_CONFIG_DIR
    if (!dir) return env
    const link = join(this.dir, "github")
    this.removeGithubLink()
    symlinkSync(dir, link, process.platform === "win32" ? "junction" : "dir")
    this.github = link
    return Object.fromEntries(Object.entries(env!).map(([key, value]) => [key, value.replaceAll(dir, link)]))
  }

  bind(server: McpServerSpec, cwd: string) {
    this.turn = { server, cwd }
    this.connect()
  }

  private connect() {
    const socket = this.socket
    if (!this.turn || !socket) return
    const { command, args, env } = this.turn.server
    const child = this.child = spawn(command, args, {
      cwd: this.turn.cwd, stdio: ["pipe", "pipe", "ignore"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
    })
    const lost = () => { if (this.child === child) socket.destroy() }
    child.on("error", lost).once("close", lost)
    child.stdin.on("error", lost)
    socket.pipe(child.stdin)
    child.stdout.pipe(socket, { end: false })
  }

  private stopChild() {
    const child = this.child
    this.child = undefined
    if (!child) return
    this.socket?.unpipe(child.stdin)
    child.stdout.unpipe()
    child.stdin.end()
    child.kill()
  }

  unbind() {
    this.removeGithubLink()
    this.turn = undefined
    this.stopChild()
    this.socket?.pause()
  }

  close() {
    this.unbind()
    this.socket?.destroy()
    this.server.close()
    rmSync(this.dir, { recursive: true, force: true })
  }
}
