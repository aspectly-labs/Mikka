import { execFile } from "node:child_process"
import { realpath } from "node:fs/promises"
import { promisify } from "node:util"

const run = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await run("git", ["-C", cwd, ...args], {
      timeout: 5_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    })
    return stdout.trim() || null
  } catch {
    return null
  }
}

/** Verify the user-asserted public GitHub identity against this checkout's origin. */
export async function verifyExpectedOrigin(path: string, expected: string): Promise<boolean> {
  const key = (value: string) => /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(value)?.slice(1).join('/').toLowerCase()
  const top = await git(path, ["rev-parse", "--show-toplevel"])
  const origin = await git(path, ["config", "--get", "remote.origin.url"])
  if (!top || !origin || !key(expected) || key(expected) !== key(origin)) return false
  try { return await realpath(path) === await realpath(top) } catch { return false }
}
