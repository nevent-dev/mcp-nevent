/**
 * Per-tool-invocation context, propagated with `AsyncLocalStorage`.
 *
 * The HTTP clients live below the tool handlers and know nothing about who is
 * calling. Without this context an `Upstream API error` log line cannot be
 * attributed to a user, a tenant or a tool. The tool-call wrapper
 * (`tools/call-observability.ts`) opens a context around every handler and
 * `BaseClient` reads it when logging.
 *
 * Only ids are exposed here (user id, tenant ids, tool name). Never put
 * emails, tokens or request bodies in the context.
 *
 * @module call-context
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/** Identity of the tool invocation in flight. Getters are evaluated lazily at log time. */
export interface ToolCallContext {
  /** MCP tool name, e.g. `nevent_create_short_url`. */
  toolName: string;
  /** User id from the session (JWT `sub`), or `null` when unknown. */
  userId: string | null;
  /** Tenant the call acts on (active tenant; may differ from home after a switch). */
  getTenantId: () => string | null;
  /** Tenant the session started in, or `null` when unknown. */
  getHomeTenantId: () => string | null;
}

/** Log fields derived from the current context (empty outside a tool call). */
export interface ToolCallLogFields {
  tool?: string;
  userId?: string | null;
  tenantId?: string | null;
  homeTenantId?: string | null;
}

const storage = new AsyncLocalStorage<ToolCallContext>();

/** Run `fn` with `ctx` as the current tool-call context. */
export function runWithToolCallContext<T>(ctx: ToolCallContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

/**
 * Structured log fields for the tool call in flight.
 * Returns `{}` when called outside a tool invocation (e.g. at startup).
 */
export function getToolCallLogFields(): ToolCallLogFields {
  const ctx = storage.getStore();
  if (!ctx) return {};
  return {
    tool: ctx.toolName,
    userId: ctx.userId,
    tenantId: ctx.getTenantId(),
    homeTenantId: ctx.getHomeTenantId(),
  };
}
