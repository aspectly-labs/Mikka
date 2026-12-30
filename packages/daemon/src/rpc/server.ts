// Local control channel: JSON-RPC 2.0 (vscode-jsonrpc framing) over a Unix
// socket in the flavor's data dir, mode 0600. A connection must first call
// `daemon.hello` with the matching protocol version and the daemon secret;
// anything else is refused (ADR 0004).
import { timingSafeEqual } from "node:crypto"
import { chmodSync, rmSync } from "node:fs"
import { createServer, type Server, type Socket } from "node:net"

import {
  DAEMON_PROTOCOL_VERSION,
  DAEMON_RPC_ERRORS,
  daemonRpc,
  daemonRunActivity,
  type DaemonRpcMethod,
  type DaemonRpcResult,
  type HelloResult,
} from "@mikka/protocol"
import {
  createMessageConnection,
  ErrorCodes,
  ResponseError,
  SocketMessageReader,
  SocketMessageWriter,
  type MessageConnection,
} from "vscode-jsonrpc/node"
import type { z } from "zod"

import { DaemonError } from "../errors"
import type { Logger } from "../log"
import { assertSafeIpcPath } from "../safe-path"

type ParsedParams<M extends DaemonRpcMethod> = z.output<(typeof daemonRpc)[M]["params"]>
const methods: {
  [M in DaemonRpcMethod]: { params: z.ZodType<ParsedParams<M>> }
} = daemonRpc

export type RpcHandlers = {
  [M in Exclude<DaemonRpcMethod, "daemon.hello" | "daemon.watchRunActivity">]: (
    params: ParsedParams<M>
  ) => Promise<DaemonRpcResult<M>> | DaemonRpcResult<M>
}

export interface RpcServerOptions {
  socketPath: string
  secret: string
  hello: () => HelloResult
  handlers: RpcHandlers
  isRunActive?: () => boolean
  log: Logger
}

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function toResponseError(error: unknown, log: Logger): ResponseError<unknown> {
  if (error instanceof ResponseError) return error
  if (error instanceof DaemonError) {
    return new ResponseError(error.code, error.message, error.data)
  }
  if (error && typeof error === "object" && "issues" in error) {
    return new ResponseError(
      ErrorCodes.InvalidParams,
      "Invalid params",
      (error as { issues: unknown }).issues
    )
  }
  log.error({ err: error }, "rpc handler failed")
  return new ResponseError(
    ErrorCodes.InternalError,
    error instanceof Error ? error.message : "Internal error"
  )
}

export class RpcServer {
  private server: Server | null = null
  private sockets = new Set<Socket>()
  private activityWatchers = new Set<MessageConnection>()
  private boundSocketPath: string | null = null

  constructor(private readonly options: RpcServerOptions) {}

  async listen() {
    const socketPath = assertSafeIpcPath(this.options.socketPath, "RPC socket path")
    // We hold the data-dir lock, so a socket file here is stale.
    if (process.platform !== 'win32') rmSync(socketPath, { force: true })
    const server = createServer((socket) => this.accept(socket))
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(socketPath, () => resolve())
    })
    if (process.platform !== 'win32') chmodSync(socketPath, 0o600)
    this.boundSocketPath = socketPath
    this.server = server
  }

  publishRunActivity(active: boolean) {
    for (const connection of this.activityWatchers) {
      void connection.sendNotification(daemonRunActivity.method, { active }).catch(() => undefined)
    }
  }

  private accept(socket: Socket) {
    this.sockets.add(socket)
    socket.on("close", () => this.sockets.delete(socket))
    const { log, handlers } = this.options
    const connection = createMessageConnection(
      new SocketMessageReader(socket),
      new SocketMessageWriter(socket)
    )
    // "none" -> "authenticated" (secret ok, version mismatch: may only drain)
    // -> "handshaken" (secret and version ok: every method).
    let stage: "none" | "authenticated" | "handshaken" = "none"

    const dispatch = <M extends keyof RpcHandlers>(name: M, raw: unknown) =>
      handlers[name](methods[name].params.parse(raw ?? {}))

    connection.onRequest(async (method: string, raw: unknown) => {
      try {
        if (!Object.hasOwn(methods, method)) {
          throw new ResponseError(
            ErrorCodes.MethodNotFound,
            `Unknown method ${method}`
          )
        }
        const name = method as DaemonRpcMethod
        if (name === "daemon.hello") {
          const hello = methods[name].params.parse(raw)
          const own = this.options.hello()
          if (!sameSecret(hello.secret, this.options.secret)) {
            throw new ResponseError(
              DAEMON_RPC_ERRORS.unauthorized,
              "Bad daemon secret"
            )
          }
          stage = "authenticated"
          if (hello.protocolVersion !== DAEMON_PROTOCOL_VERSION) {
            throw new ResponseError(
              DAEMON_RPC_ERRORS.protocolMismatch,
              `Protocol mismatch: daemon speaks ${DAEMON_PROTOCOL_VERSION}, client ${hello.protocolVersion}`,
              own
            )
          }
          stage = "handshaken"
          return own
        }
        // A newer app asks an older daemon to step aside (ADR 0004); `daemon.drain`
        // is the one method every protocol version keeps.
        const allowed =
          stage === "handshaken" ||
          (stage === "authenticated" && name === "daemon.drain")
        if (!allowed) {
          throw new ResponseError(
            DAEMON_RPC_ERRORS.handshakeRequired,
            "Call daemon.hello first"
          )
        }
        if (name === "daemon.watchRunActivity") {
          methods[name].params.parse(raw ?? {})
          const { isRunActive } = this.options
          if (!isRunActive) throw new ResponseError(ErrorCodes.MethodNotFound, "Run activity unavailable")
          this.activityWatchers.add(connection)
          // Queue the initial snapshot on the same stream before subsequent edges.
          await connection.sendNotification(daemonRunActivity.method, { active: isRunActive() })
          return { ok: true }
        }
        return await dispatch(name, raw)
      } catch (error) {
        return toResponseError(error, log)
      }
    })
    connection.onError(([error]) =>
      log.debug({ err: error }, "rpc connection error")
    )
    connection.onClose(() => {
      this.activityWatchers.delete(connection)
      connection.dispose()
    })
    connection.listen()
  }

  async close() {
    for (const socket of this.sockets) socket.destroy()
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve()
      this.server.close(() => resolve())
    })
    this.server = null
    const socketPath = this.boundSocketPath
    this.boundSocketPath = null
    if (process.platform !== 'win32' && socketPath) rmSync(socketPath, { force: true })
  }
}
