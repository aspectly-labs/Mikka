// vscode-jsonrpc over newline-delimited JSON instead of its default
// Content-Length framing: `codex app-server` speaks one JSON message per line.
import {
  AbstractMessageReader,
  AbstractMessageWriter,
  createMessageConnection,
  type DataCallback,
  type Disposable,
  Message,
} from "vscode-jsonrpc/node"

import { onLines } from "./child"

class JsonlReader extends AbstractMessageReader {
  // vscode-jsonrpc gives onRequest just the params and a cancellation token.
  // Codex's serverRequest/resolved identifies the original JSON-RPC envelope.
  readonly requestIds = new WeakMap<object, number | string>()
  constructor(private readonly stream: NodeJS.ReadableStream) {
    super()
    stream.on("close", () => this.fireClose())
    stream.on("error", (error: Error) => this.fireError(error))
  }

  listen(callback: DataCallback): Disposable {
    onLines(this.stream, (line) => {
      let message: Message
      try {
        message = JSON.parse(line) as Message
      } catch (error) {
        this.fireError(error)
        return
      }
      if (Message.isRequest(message) && message.id !== null && message.params && typeof message.params === 'object')
        this.requestIds.set(message.params, message.id)
      callback(message)
    })
    return { dispose: () => undefined }
  }
}

class JsonlWriter extends AbstractMessageWriter {
  constructor(private readonly stream: NodeJS.WritableStream) {
    super()
    stream.on("error", (error: Error) => this.fireError(error))
    stream.on("close", () => this.fireClose())
  }

  write(message: Message): Promise<void> {
    return new Promise((resolve, reject) => {
      this.stream.write(`${JSON.stringify(message)}\n`, (error) =>
        error ? reject(error) : resolve()
      )
    })
  }

  end() {
    this.stream.end()
  }
}

export function jsonlConnection(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream
) {
  const reader = new JsonlReader(input)
  return { rpc: createMessageConnection(reader, new JsonlWriter(output)), requestIds: reader.requestIds }
}
