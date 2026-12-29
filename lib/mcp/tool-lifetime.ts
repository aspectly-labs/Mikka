import type { McpServer, ServerContext, StandardSchemaWithJSON, ToolCallback } from '@modelcontextprotocol/server'
import { afterJob } from '@/lib/background'

type ToolConfig = Parameters<McpServer['registerTool']>[1]

/** Observe settlement immediately, leaving the original result or rejection
 * to the SDK even if the response closes before the tool finishes. */
function retained<Args extends [unknown, ServerContext], Result>(callback: (...args: Args) => Result): (...args: Args) => Result {
  return (...args) => {
    // The SDK can finish async input validation after the HTTP exchange has
    // closed. Never begin a new side effect or attach after work at that point.
    args[1].mcpReq.signal.throwIfAborted()
    const result = callback(...args)
    const settled = Promise.resolve(result).then(() => undefined, () => undefined)
    afterJob('after:mcp_tool_settlement', () => settled)
    return result
  }
}

/** Both OAuth and worker catalogues use complete Standard Schema inputs. */
export function requestOwnedMcpTools(server: McpServer) {
  return {
    registerTool<Input extends StandardSchemaWithJSON>(name: string,
      config: Omit<ToolConfig, 'inputSchema' | 'outputSchema'> & { inputSchema: Input; outputSchema?: StandardSchemaWithJSON }, callback: ToolCallback<Input>) {
      // The SDK's conditional ToolCallback type loses its generic input when
      // passed through a wrapper; retained() preserves both arguments/result.
      const owned = retained(callback) as ToolCallback<Input>
      return server.registerTool<StandardSchemaWithJSON, Input>(name, config, owned)
    },
  }
}
