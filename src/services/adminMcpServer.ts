import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Client } from 'discord.js';
import {
  ADMIN_MCP_TOOLS,
  executeAdminMcpTool,
  getAdminMcpStatus,
} from './adminMcp.js';
import type { AdminMcpOptions } from './adminMcp.js';

const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8792;
const DEFAULT_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

let activeServer: Server | null = null;

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

export function verifyAdminMcpBearer(authHeader: string | undefined, expected: string): boolean {
  if (!expected || !authHeader?.startsWith('Bearer ')) return false;
  const received = Buffer.from(authHeader.slice(7).trim());
  const actual = Buffer.from(expected);
  return received.length === actual.length && timingSafeEqual(received, actual);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body exceeds 256 KiB limit.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function extractHostname(hostHeader: string | undefined): string {
  const raw = String(hostHeader ?? '').trim().toLowerCase();
  if (!raw) return '';
  return raw.startsWith('[') ? raw.slice(1).split(']')[0] : raw.split(':')[0];
}

function parseList(envValue: string | undefined): string[] {
  return String(envValue ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function handleJsonRpc(
  client: Client,
  msg: JsonRpcRequest,
  options: AdminMcpOptions,
): Promise<Record<string, unknown> | null> {
  const hasId = msg.id !== undefined;
  const id = hasId ? msg.id : null;
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC request' } };
  }

  const { method, params = {} } = msg;
  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return null;
  }
  if (method === 'initialize') {
    const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-03-26';
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: requestedVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'opus-system-admin-mcp', version: '1.0.0' },
      },
    };
  }
  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: ADMIN_MCP_TOOLS } };
  }
  if (method === 'tools/call') {
    const toolName = String(params.name ?? '');
    if (!toolName) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing tool name' } };
    }
    try {
      const data = await executeAdminMcpTool(client, toolName, params.arguments ?? {}, options);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          isError: false,
        },
      };
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ error: text.slice(0, 600) }) }],
          isError: true,
        },
      };
    }
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

export function createAdminMcpHttpServer(
  client: Client,
  config: {
    apiKey: string;
    port?: number;
    allowedHosts?: Set<string>;
    allowedOrigins?: Set<string>;
    options?: AdminMcpOptions;
  },
): Server {
  const allowedHosts = config.allowedHosts ?? new Set([...DEFAULT_HOSTS, ...parseList(process.env.ADMIN_MCP_ALLOWED_HOSTS).map((h) => h.toLowerCase())]);
  const allowedOrigins = config.allowedOrigins ?? new Set(parseList(process.env.ADMIN_MCP_ALLOWED_ORIGINS));
  const options = config.options ?? {};

  return createServer((req, res) => {
    void (async () => {
      const pathname = (req.url ?? '/').split('?')[0];
      if (pathname === '/health' && req.method === 'GET') {
        sendJson(res, 200, {
          status: 'ok',
          service: 'opus-system-admin-mcp',
          port: config.port ?? Number(process.env.ADMIN_MCP_PORT || DEFAULT_PORT),
          ...getAdminMcpStatus(options),
        });
        return;
      }

      if (pathname !== '/mcp') {
        res.writeHead(404).end('Not Found');
        return;
      }

      const hostname = extractHostname(req.headers.host);
      if (!hostname || !allowedHosts.has(hostname)) {
        res.writeHead(403).end('Forbidden Host');
        return;
      }

      const origin = req.headers.origin;
      if (origin && !allowedOrigins.has(origin)) {
        res.writeHead(403).end('Forbidden Origin');
        return;
      }
      if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      }

      if (req.method === 'OPTIONS') {
        res.writeHead(204).end();
        return;
      }

      if (!verifyAdminMcpBearer(req.headers.authorization, config.apiKey)) {
        res.writeHead(401, {
          'WWW-Authenticate': 'Bearer realm="opus-system-admin-mcp"',
          'content-type': 'application/json; charset=utf-8',
        });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }

      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST, OPTIONS' }).end('Method Not Allowed');
        return;
      }

      let rawBody: string;
      try {
        rawBody = await readBody(req);
      } catch (error) {
        sendJson(res, 413, { error: error instanceof Error ? error.message : 'Payload too large' });
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }

      if (Array.isArray(parsed)) {
        const responses = (
          await Promise.all(parsed.map((item) => handleJsonRpc(client, item as JsonRpcRequest, options)))
        ).filter((item): item is Record<string, unknown> => item !== null);
        if (!responses.length) {
          res.writeHead(202).end();
          return;
        }
        sendJson(res, 200, responses);
        return;
      }

      const response = await handleJsonRpc(client, parsed as JsonRpcRequest, options);
      if (response === null) {
        res.writeHead(202).end();
        return;
      }
      sendJson(res, 200, response);
    })().catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
      else if (!res.writableEnded) res.end();
    });
  });
}

export function startAdminMcpServer(client: Client): Server | null {
  if (activeServer) return activeServer;
  const apiKey = process.env.ADMIN_MCP_API_KEY?.trim() || '';
  if (apiKey.length < 16) {
    console.warn('[admin-mcp] Disabled: set ADMIN_MCP_API_KEY (>= 16 chars) in .env to enable loopback Admin MCP.');
    return null;
  }
  const host = process.env.ADMIN_MCP_HOST?.trim() || DEFAULT_HOST;
  const allowRemote = String(process.env.ADMIN_MCP_ALLOW_REMOTE_BIND ?? '').trim().toLowerCase() === 'true';
  if (!LOOPBACK_HOSTS.has(host) && !allowRemote) {
    console.error(`[admin-mcp] Refusing to bind non-loopback host "${host}" without ADMIN_MCP_ALLOW_REMOTE_BIND=true.`);
    return null;
  }
  const port = Number(process.env.ADMIN_MCP_PORT || DEFAULT_PORT);
  const server = createAdminMcpHttpServer(client, { apiKey, port });
  server.listen(port, host, () => {
    const status = getAdminMcpStatus();
    console.log(`[admin-mcp] Listening at http://${host}:${port}/mcp (guilds=${status.allowedGuildIds.join(',')}, write=${status.writeEnabled}, privileged=${status.allowPrivilegedPermissions})`);
  });
  server.on('error', (error) => {
    console.error('[admin-mcp] Server error:', error instanceof Error ? error.message : String(error));
  });
  activeServer = server;
  return server;
}

export async function stopAdminMcpServer(): Promise<void> {
  if (!activeServer) return;
  const server = activeServer;
  activeServer = null;
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
