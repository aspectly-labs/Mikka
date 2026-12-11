import type { UIMessageChunk } from 'ai'

// Completed tool calls as emitted by the native daemon adapters. An error is
// progress (a response arrived), not evidence that the requested work passed.
export const nativeToolResultTypes = ['tool-output-available', 'tool-output-error'] as const satisfies readonly UIMessageChunk['type'][]

// Only the progress reader continues to recognize the historical stored spelling.
export const watchdogToolResultTypes = [...nativeToolResultTypes, 'tool_output'] as const
