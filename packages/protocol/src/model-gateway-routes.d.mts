export function isLiteLlmRoute(method: string, path: string, search?: string): boolean
export function liteLlmRequest(request: Request, binding?: { fetch(request: Request): Promise<Response> }): Response | Promise<Response>
