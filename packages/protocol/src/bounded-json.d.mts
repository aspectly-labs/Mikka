export function boundedBytes(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array<ArrayBuffer> | null>
export function boundedJson(request: Request | Response, limit: number): Promise<unknown>
