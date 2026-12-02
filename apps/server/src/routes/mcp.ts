import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import { ExternalJobError } from '../services/external-ai-jobs.service';
import { MAX_CONTENT_JSON_BYTES } from '../services/page-limits';
import { authMiddleware, type AppEnv } from '../middleware/auth';
import { audit, withIdempotency } from '../middleware/agent-auth';
import { isMcpEnabled } from '../services/app-preferences';
import { toolDescriptors, callTool } from '../mcp/tools';

/**
 * Minimal MCP over Streamable HTTP (JSON-RPC 2.0).
 *
 * Hand-written instead of pulling in an SDK so it maps 1:1 onto Hono's Web
 * Standard Request/Response and has zero new runtime dependencies. Covers the
 * surface every desktop agent needs: initialize, ping, tools/list, tools/call.
 * Cloud deployment: POST https://<host>/mcp with Authorization: Bearer <agent token>.
 */
export const mcpRoutes = new Hono<AppEnv>();
mcpRoutes.use('*', authMiddleware);

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'zhipane', version: '0.1.0' };

type RpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

function reply(id: RpcRequest['id'], result: unknown) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}
function failure(id: RpcRequest['id'], code: number, message: string) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

/** Turn any tool failure into an actionable, non-ambiguous envelope. */
function classifyToolError(err: unknown, message: string) {
  const traceId = randomUUID();
  const pgCode = err && typeof err === 'object' && 'code' in err
    ? String((err as { code: unknown }).code) : '';
  let code = 'INTERNAL_ERROR';
  let retryable = true;
  let hint = '查看服务端日志后重试';
  if (err instanceof ZodError) {
    code = 'VALIDATION_ERROR'; retryable = false;
    hint = '参数不合法，按 tools/list 的 inputSchema 修正，勿用相同参数重试';
  } else if (pgCode === '42804' || /is of type .* but expression is of type/.test(message)) {
    code = 'DB_TYPE_MISMATCH'; retryable = false;
    hint = '服务端缺陷（SQL 类型不匹配），勿重试参数，请检查服务端日志';
  } else if (err instanceof ExternalJobError) {
    code = 'EXTERNAL_JOB_ERROR'; retryable = false;
    hint = '检查作业状态/页面版本后再处理；勿用相同参数重试';
  } else if (/PAYLOAD_TOO_LARGE/.test(message)) {
    code = 'PAYLOAD_TOO_LARGE'; retryable = false;
    hint = `contentJson 超过 ${MAX_CONTENT_JSON_BYTES} 字节上限；拆分笔记或减少嵌入元素`;
  } else if (pgCode === '23503') {
    code = 'FK_VIOLATION'; retryable = false;
    hint = '引用的对象不存在或不属于当前知识库';
  } else if (/Version conflict/.test(message)) {
    code = 'VERSION_CONFLICT';
    hint = '重新读取对象取最新 contentVersion 后重试';
  } else if (/AI is disabled/i.test(message)) {
    code = 'AI_DISABLED'; retryable = false;
    hint = '当前空间禁用了 AI，请换用全文检索或在空间设置中开启 AI';
  } else if (/Token lacks scope|Forbidden|not allowed to access/.test(message)) {
    code = 'FORBIDDEN'; retryable = false;
    hint = '在全局设置补齐 Token 权限，或换用绑定了正确知识库的 Token';
  } else if (/not found/i.test(message)) {
    code = 'NOT_FOUND'; retryable = false;
    hint = '确认 id 是否正确、对象是否已被删除';
  }
  return { code, message, retryable, hint, traceId };
}

mcpRoutes.post('/', async (c) => {
  if (!(await isMcpEnabled())) return c.json({ error: 'MCP endpoint is disabled' }, 403);
  let req: RpcRequest;
  try { req = await c.req.json(); } catch { return c.json(failure(null, -32700, 'Parse error'), 400); }
  if (req.jsonrpc !== '2.0' || !req.method) {
    return c.json(failure(req.id, -32600, 'Invalid Request'));
  }
  // Notifications have no id and must not receive a response body.
  const isNotification = req.id === undefined || req.id === null;

  switch (req.method) {
    case 'initialize': {
      const sessionId = c.req.header('mcp-session-id') ?? randomUUID();
      c.header('Mcp-Session-Id', sessionId);
      return c.json(reply(req.id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {
          tools: { listChanged: false },
          experimental: {
            zhipane: {
              version: SERVER_INFO.version,
              toolCount: toolDescriptors().length,
              discovery: '/api/routes',
              structuredErrors: true
            }
          }
        },
        serverInfo: SERVER_INFO
      }));
    }
    case 'ping':
      return isNotification ? c.body(null, 204) : c.json(reply(req.id, {}));
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return c.body(null, 204);
    case 'tools/list':
      return c.json(reply(req.id, {
        tools: toolDescriptors(),
        _meta: {
          version: SERVER_INFO.version,
          toolCount: toolDescriptors().length,
          capabilities: ['structuredErrors', 'idempotencyKey', 'richBlocks', 'serviceDiscovery'],
          discovery: '/api/routes'
        }
      }));
    case 'tools/call': {
      const params = req.params ?? {};
      const name = String(params.name ?? '');
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const userId = c.get('user').id;
      const tokenId = c.get('agentTokenId');
      try {
        const data = args.dryRun === true
          ? await callTool(c, name, args)
          : await withIdempotency(
              tokenId, args.idempotencyKey as string | undefined,
              () => callTool(c, name, args)
            );
        void audit(userId, tokenId, name, args, 'ok');
        return c.json(reply(req.id, {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }]
        }));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        void audit(userId, tokenId, name, args, 'error', message);
        return c.json(reply(req.id, {
          content: [{ type: 'text', text: JSON.stringify(classifyToolError(err, message)) }],
          isError: true
        }));
      }
    }
    default:
      return isNotification
        ? c.body(null, 204)
        : c.json(failure(req.id, -32601, `Method not found: ${req.method}`));
  }
});

// A GET lets an agent verify reachability without issuing a JSON-RPC call.
mcpRoutes.get('/', (c) => c.json({ name: SERVER_INFO.name, protocolVersion: PROTOCOL_VERSION, transport: 'streamable-http' }));
