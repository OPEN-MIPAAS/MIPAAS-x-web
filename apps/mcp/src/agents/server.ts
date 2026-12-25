/**
 * The agents toolset: every agent of the MIPAAS agents service as an MCP tool, plus upload_image.
 *
 * Tools are read from the service's registry on every tools/list, so a new agent appears without a
 * restart and the toolset recovers by itself when the service starts after this server. McpServer's own
 * tool handlers serve the tools registered on it, so this sets custom tools/list and tools/call handlers
 * on its underlying Server, the way the SDK documents for custom request handlers.
 *
 * The patient chat service (apps/agents/chat_server.py) starts this toolset over stdio and offers two
 * of its tools to its model; developers can also add it to a desktop MCP client. It holds the service
 * key, so it is an operator tool: it is never served over HTTP.
 */
import { McpServer, ProtocolError, ProtocolErrorCode, type Tool } from '@modelcontextprotocol/server';
import { errorResult, jsonResult } from '../results.ts';
import { absolute, AgentsError, type AgentInfo, type AgentsService } from './service.ts';

export const AGENTS_SERVER_INFO = { name: 'mipaas-agents', version: '1.0.0', title: 'MIPAAS agents' };

const INSTRUCTIONS = [
  'These tools run MIPAAS agents on the agents service.',
  'Image agents take an upload_id: call upload_image with the image file path first.',
  'Results are machine output for clinician review, not diagnoses.',
].join(' ');

export const UPLOAD_TOOL: Tool = {
  name: 'upload_image',
  title: 'Upload an image',
  description:
    'Uploads a local image (PNG, JPEG, BMP, TIFF or DICOM) to the agents service and returns its upload_id with a quality report. Image agents take that upload_id.',
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string', description: 'Path of the image file on this machine.' } },
    required: ['path'],
  },
  // Stores a copy on the agents service; changes nothing else and reaches nothing outside it.
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

function toTool(agent: AgentInfo): Tool {
  return {
    name: agent.key,
    description: agent.description,
    inputSchema: agent.inputs as Tool['inputSchema'],
  };
}


function message(error: unknown): string {
  return error instanceof Error ? error.message : 'The agent failed.';
}


export function buildAgentsServer(service: AgentsService): McpServer {
  const mcp = new McpServer(AGENTS_SERVER_INFO, { instructions: INSTRUCTIONS });
  // No tool is registered on McpServer itself, so these are the only tools handlers.
  const { server } = mcp;
  server.registerCapabilities({ tools: {} });

  server.setRequestHandler('tools/list', async () => {
    try {
      return { tools: [UPLOAD_TOOL, ...(await service.list()).map(toTool)] };
    } catch (error) {
      // A protocol error, so a client can tell "service down" from "no agents".
      throw new ProtocolError(ProtocolErrorCode.InternalError, message(error));
    }
  });

  server.setRequestHandler('tools/call', async (request) => {
    const { name } = request.params;
    const args = request.params.arguments ?? {};
    try {
      const result =
        name === UPLOAD_TOOL.name ? await service.upload(args.path) : await service.run(name, args);
      return server.projectCallToolResult(jsonResult(absolute(result, service.baseUrl)), undefined);
    } catch (error) {
      if (error instanceof AgentsError && error.status === 404 && name !== UPLOAD_TOOL.name) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `unknown tool '${name}'`);
      }
      return errorResult(message(error));
    }
  });

  return mcp;
}
