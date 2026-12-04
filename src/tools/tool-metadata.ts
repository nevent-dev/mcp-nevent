/**
 * Tool metadata applied uniformly at registration time.
 *
 * Directory reviewers (Anthropic, OpenAI) require every tool to carry explicit
 * annotations and a human title. Rather than hand-edit 64 registrations (and
 * rely on every future tool remembering), `applyToolMetadata` wraps
 * `server.tool()` once and, for each tool:
 *
 * - adds an explicit `idempotentHint` (see {@link idempotentHintFor}) unless the
 *   registration already set one;
 * - copies `annotations.title` to the top-level `title` field of the tool
 *   definition (spec 2025-06-18+), keeping `annotations.title` for older clients.
 *
 * Names, descriptions and input schemas are never touched.
 *
 * @module tools/tool-metadata
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getToolOperationType } from '../config/operation-mode.js';

/**
 * Tools that change data but are safe to repeat: calling them again with the
 * same arguments leaves the system in the same state (an update that sets
 * fields, a delete of something already gone, resetting the tenant).
 */
const IDEMPOTENT_WRITES: ReadonlySet<string> = new Set([
  'nevent_update_segment',
  'nevent_update_template',
  'nevent_rename_template',
  'nevent_update_short_url',
  'nevent_delete_image',
  'nevent_reset_tenant',
  // Phase 2: set the same values again and nothing changes (consents, personal data, assistant content).
  'nevent_update_contact',
  'nevent_update_event_assistant_content',
  // Phase 5: recomputing the stored counters, setting the same regional values or the same complement flag again changes nothing.
  'nevent_reconcile_short_url',
  'nevent_update_regional_settings',
  'nevent_event_complement',
]);

/**
 * Whether repeating a call with the same arguments has no additional effect.
 *
 * - READ tools: always `true`.
 * - Writes: `true` only for the explicit allowlist above. Creates, sends,
 *   schedules and uploads are `false` (each call creates or sends something
 *   new). Unclassified tools default to `false` (conservative).
 */
export function idempotentHintFor(toolName: string): boolean {
  const op = getToolOperationType(toolName);
  if (op === 'READ') return true;
  return IDEMPOTENT_WRITES.has(toolName);
}

interface AnnotationsLike {
  title?: string;
  idempotentHint?: boolean;
  [key: string]: unknown;
}

/** `true` for the annotations argument of a `server.tool()` call (not a zod shape or handler). */
function isAnnotations(value: unknown): value is AnnotationsLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    ('readOnlyHint' in value || 'destructiveHint' in value || 'openWorldHint' in value || 'title' in value) &&
    // A zod raw shape maps names to schema objects with a `_zod`/`_def` member.
    !Object.values(value).some((v) => typeof v === 'object' && v !== null && ('_zod' in v || '_def' in v))
  );
}

/**
 * Patches `server.tool()` so every registered tool gets an explicit
 * `idempotentHint` and a top-level `title`. Apply it BEFORE any
 * `register*Tools()` call and before the other `server.tool` patches, so it is
 * the innermost wrapper and sees the final arguments.
 */
export function applyToolMetadata(server: McpServer): void {
  const originalTool = server.tool.bind(server);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).tool = (...args: any[]): unknown => {
    const toolName = args[0] as string;
    const newArgs = [...args];
    let title: string | undefined;

    // Annotations sit between the description/schema and the callback.
    for (let i = 1; i < newArgs.length - 1; i++) {
      if (isAnnotations(newArgs[i])) {
        const annotations = newArgs[i] as AnnotationsLike;
        title = annotations.title;
        newArgs[i] = {
          ...annotations,
          idempotentHint: annotations.idempotentHint ?? idempotentHintFor(toolName),
        };
        break;
      }
    }

    const registered = (originalTool as (...a: unknown[]) => unknown)(...newArgs) as { title?: string } | undefined;
    if (registered && title !== undefined) {
      registered.title = title;
    }
    return registered;
  };
}
