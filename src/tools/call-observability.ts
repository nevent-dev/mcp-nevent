/**
 * Per-invocation observability for MCP tool calls.
 *
 * Wraps every handler registered after `applyCallObservability` so that:
 *  1. The handler runs inside a `ToolCallContext`, which lets the HTTP clients
 *     tag `Upstream API error` logs with tool, userId and tenantId.
 *  2. One structured `Tool call` line is logged per invocation: tool name,
 *     userId, tenantId, outcome (`ok` | `error`), error code and duration.
 *
 * Unlike `tools/logging.ts` (MongoDB persistence, only when MONGODB_URI is set)
 * this always runs and writes to the process logger, so it is available in
 * CloudWatch for every deployment. Only ids are logged: no emails, tokens,
 * parameters or response bodies.
 *
 * Apply it BEFORE the other wrappers so it is the outermost one (the first
 * wrapper applied runs first and finishes last), which means that denials from
 * the rate limiter or the operation-mode guard are logged as well.
 *
 * @module tools/call-observability
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { runWithToolCallContext, type ToolCallContext } from '../call-context.js';
import { logger } from '../logger.js';

/** Identity sources for the wrapper; all getters are read at call time. */
export interface CallObservabilityOptions {
  /** User id from the session (JWT `sub`), or `null` when unknown. */
  userId: string | null;
  /** Tenant the session acts on right now. */
  getTenantId: () => string | null;
  /** Tenant the session started in. */
  getHomeTenantId: () => string | null;
  /** Mask personal data in tool results (default `true`: fail-closed when the caller does not say). */
  maskPersonalData?: boolean;
}

type ToolResult = { content?: Array<{ type: string; text?: string }>; isError?: boolean };
type ToolHandler = (...args: unknown[]) => Promise<ToolResult> | ToolResult;

/** Extract the machine error code from an error result, without trusting its shape. */
function errorCodeOf(result: ToolResult): string | null {
  const text = result.content?.[0]?.text;
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown } };
    return typeof parsed.error?.code === 'string' ? parsed.error.code : null;
  } catch {
    return null;
  }
}

/**
 * Patch `server.tool()` so every tool registered afterwards is wrapped.
 *
 * @param server  - The `McpServer` to patch (before registering tools).
 * @param options - Identity sources for the log lines and the call context.
 */
export function applyCallObservability(server: McpServer, options: CallObservabilityOptions): void {
  const originalTool = server.tool.bind(server) as (...a: unknown[]) => unknown;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).tool = (...args: unknown[]): unknown => {
    const toolName = args[0] as string;
    const handlerIndex = args.length - 1;
    const handler = args[handlerIndex] as ToolHandler;
    if (typeof handler !== 'function') return originalTool(...args);

    const ctx: ToolCallContext = {
      toolName,
      userId: options.userId,
      getTenantId: options.getTenantId,
      getHomeTenantId: options.getHomeTenantId,
      maskPersonalData: options.maskPersonalData ?? true,
    };

    const wrapped = async (...handlerArgs: unknown[]): Promise<ToolResult> => {
      const start = Date.now();
      const fields = () => ({
        tool: toolName,
        userId: options.userId,
        tenantId: options.getTenantId(),
        homeTenantId: options.getHomeTenantId(),
        durationMs: Date.now() - start,
      });
      try {
        const result = await runWithToolCallContext(ctx, () => handler(...handlerArgs));
        if (result?.isError === true) {
          logger.info({ ...fields(), outcome: 'error', errorCode: errorCodeOf(result) }, 'Tool call');
        } else {
          logger.info({ ...fields(), outcome: 'ok' }, 'Tool call');
        }
        return result;
      } catch (thrown) {
        logger.info({ ...fields(), outcome: 'error', errorCode: 'handler_exception' }, 'Tool call');
        throw thrown;
      }
    };

    const newArgs = [...args];
    newArgs[handlerIndex] = wrapped;
    return originalTool(...newArgs);
  };
}
