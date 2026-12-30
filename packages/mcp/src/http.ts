import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { handleMcpPayload } from "./protocol.ts";
import type { McpContext } from "./protocol.ts";

const MAX_BODY_BYTES = 1024 * 1024;

export interface McpHttpOptions {
  host?: string;
  port?: number;
  path?: string;
  token?: string;
}

function isAuthorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const provided = header.slice("Bearer ".length).trim();
  if (provided.length === 0) return false;
  const expectedDigest = createHash("sha256").update(token, "utf8").digest();
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(status, {
    ...extraHeaders,
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function rpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  context: McpContext,
  options: McpHttpOptions,
): Promise<void> {
  const pathname = options.path ?? "/mcp";
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== pathname) {
    sendJson(res, 404, rpcError(null, -32600, "Not found"));
    return;
  }
  if (req.method !== "POST") {
    sendJson(
      res,
      405,
      rpcError(null, -32600, "Method not allowed; POST JSON-RPC to this endpoint"),
      { allow: "POST" },
    );
    return;
  }
  if (options.token !== undefined && options.token.length > 0 && !isAuthorized(req, options.token)) {
    sendJson(res, 401, rpcError(null, -32001, "Unauthorized"), {
      "www-authenticate": "Bearer",
    });
    return;
  }
  const text = await readBody(req);
  if (text === null) {
    sendJson(res, 413, rpcError(null, -32600, "Request body too large"));
    return;
  }
  if (text.trim().length === 0) {
    sendJson(res, 400, rpcError(null, -32700, "Parse error"));
    return;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text) as unknown;
  } catch {
    sendJson(res, 400, rpcError(null, -32700, "Parse error"));
    return;
  }
  const response = await handleMcpPayload(payload, context);
  if (response === null) {
    res.writeHead(202, { "cache-control": "no-store" });
    res.end();
    return;
  }
  sendJson(res, 200, response);
}

export function createMcpHttpServer(
  context: McpContext,
  options: McpHttpOptions = {},
): Server {
  return createServer((req, res) => {
    handleRequest(req, res, context, options).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, rpcError(null, -32603, "Internal error"));
      } else {
        res.end();
      }
    });
  });
}
