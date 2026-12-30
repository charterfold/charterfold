import type { Readable, Writable } from "node:stream";
import type { CharterfoldBackend } from "./backend.ts";
import { executeTool, listTools, ToolError } from "./tools.ts";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export interface McpContext {
  backend: CharterfoldBackend;
  enableMutations: boolean;
  serverName?: string;
  serverVersion?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorResponse(
  id: string | number | null,
  code: number,
  message: string,
): Record<string, unknown> {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function requestId(raw: Record<string, unknown>): string | number | null {
  const id = raw.id;
  return typeof id === "string" || typeof id === "number" || id === null ? id : null;
}

function instructionsFor(context: McpContext): string {
  const mutationNote = context.enableMutations
    ? "Mutating tools are enabled and require confirm: true on every call; apply/prompt/model changes are backed up and recorded in history with hashes only."
    : "Mutating tools are disabled in this session; restart with explicit opt-in to enable confirm-gated mutations.";
  return `Charterfold control-plane MCP server. Read-only tools inspect a fold (validation, plan, prompts, jobs, watch, history, model/secrets metadata) without exposing secret values. ${mutationNote}`;
}

export async function handleMcpMessage(
  raw: unknown,
  context: McpContext,
): Promise<Record<string, unknown> | null> {
  if (!isRecord(raw) || raw.jsonrpc !== "2.0" || typeof raw.method !== "string") {
    const id = isRecord(raw) ? requestId(raw) : null;
    return errorResponse(id, -32600, "Invalid Request");
  }
  const hasId = Object.prototype.hasOwnProperty.call(raw, "id") && raw.id !== undefined;
  if (!hasId) {
    // Notifications (initialized, cancelled, progress) never receive a response.
    return null;
  }
  const id = requestId(raw);
  const method = raw.method;
  const params = raw.params;
  try {
    switch (method) {
      case "initialize": {
        const requested =
          isRecord(params) && typeof params.protocolVersion === "string"
            ? params.protocolVersion
            : undefined;
        const protocolVersion =
          requested !== undefined && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
            ? requested
            : MCP_PROTOCOL_VERSION;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: {
              name: context.serverName ?? "charterfold",
              version: context.serverVersion ?? "0.0.0",
            },
            instructions: instructionsFor(context),
          },
        };
      }
      case "ping":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: listTools(context.enableMutations) } };
      case "tools/call": {
        if (!isRecord(params) || typeof params.name !== "string") {
          return errorResponse(id, -32602, "tools/call requires params.name as a string");
        }
        if (params.arguments !== undefined && !isRecord(params.arguments)) {
          return errorResponse(id, -32602, "tools/call arguments must be an object");
        }
        try {
          const value = await executeTool(params.name, params.arguments ?? {}, context.backend, {
            enableMutations: context.enableMutations,
          });
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
              isError: false,
            },
          };
        } catch (error) {
          const message =
            error instanceof ToolError
              ? error.message
              : error instanceof Error
                ? error.message
                : String(error);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: `Error: ${message}` }],
              isError: true,
            },
          };
        }
      }
      case "resources/list":
        return { jsonrpc: "2.0", id, result: { resources: [] } };
      case "prompts/list":
        return { jsonrpc: "2.0", id, result: { prompts: [] } };
      default:
        return errorResponse(id, -32601, `Method not found: ${method}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return errorResponse(id, -32603, `Internal error: ${message}`);
  }
}

export async function handleMcpPayload(
  payload: unknown,
  context: McpContext,
): Promise<unknown | null> {
  if (Array.isArray(payload)) {
    if (payload.length === 0) return errorResponse(null, -32600, "Invalid Request");
    const responses: unknown[] = [];
    for (const entry of payload) {
      const response = await handleMcpMessage(entry, context);
      if (response !== null) responses.push(response);
    }
    return responses.length > 0 ? responses : null;
  }
  return handleMcpMessage(payload, context);
}

function writeResponse(output: Writable, value: unknown): void {
  output.write(`${JSON.stringify(value)}\n`);
}

export function runStdioServer(
  context: McpContext,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): void {
  input.setEncoding("utf8");
  let buffer = "";
  let queue = Promise.resolve();
  const processLine = (line: string): void => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    queue = queue.then(async () => {
      let payload: unknown;
      try {
        payload = JSON.parse(trimmed) as unknown;
      } catch {
        writeResponse(output, errorResponse(null, -32700, "Parse error"));
        return;
      }
      try {
        const response = await handleMcpPayload(payload, context);
        if (response !== null) writeResponse(output, response);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        writeResponse(output, errorResponse(null, -32603, `Internal error: ${message}`));
      }
    });
  };
  input.on("data", (chunk: string | Buffer) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      processLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
    }
  });
  input.on("end", () => {
    if (buffer.trim().length > 0) processLine(buffer);
    buffer = "";
    void queue;
  });
}
