/**
 * Tool results, shared by both toolsets (MCP specification, "Tools": tool results and error handling).
 *
 * Data goes out twice: as structured content for clients that read it, and as the same JSON in a
 * text block for clients that read only text. Failures the model should read and recover from
 * (no consent, not found, service down) are results with `isError: true`, not protocol errors;
 * protocol errors are kept for requests that are malformed (an unknown tool, bad arguments).
 */
import type { CallToolResult } from '@modelcontextprotocol/server';

export function jsonResult(data: unknown): CallToolResult {
  const structured =
    data !== null && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : { result: data };
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: structured };
}


export function errorResult(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}
