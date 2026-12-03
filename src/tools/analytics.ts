/**
 * Sprint 1: Analytics + Segmentation tools for the Nevent MCP Server.
 *
 * Registers 9 tools against the nev-data-api (data.nevent.es):
 *
 *  Analytics (5 tools):
 *   1. nevent_analytics_query         — Execute BigQuery analytics query
 *   2. nevent_analytics_capabilities  — Discover available tables
 *   3. nevent_analytics_table_schema  — Get column schema for a table
 *   4. nevent_analytics_filter_values — Discover distinct field values
 *   5. nevent_campaign_report         — Comprehensive campaign report (v3.19.0)
 *
 *  Segmentation (4 tools):
 *   6. nevent_segmentation_criteria   — List all segment criteria
 *   7. nevent_segment_preview         — Preview audience size (non-persisting)
 *   8. nevent_segment_execute         — Execute segment, get paginated contacts
 *   9. nevent_dimension_values        — Autocomplete values for a criterion
 *
 * Each tool handler:
 *  1. Checks operation mode (all Sprint 1 tools are READ — always allowed)
 *  2. Calls the DataClient method
 *  3. Returns `{ content: [{ type: "text", text: JSON.stringify(result) }] }`
 *  4. On error: returns `{ content: [...], isError: true }` with structured error
 *
 * Updated for nev-data-api v3.19.0:
 *  - nevent_analytics_query passes all new optional fields to the API
 *  - dryRun parameter is forwarded as a query param (?dryRun=true)
 *  - nevent_campaign_report tool added
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { reportingValuation, type DataClient } from '../clients/data-client.js';
import { ok, err, toErrorEnvelope, checkMode } from './helpers.js';
import {
  AnalyticsQuerySchema,
  AnalyticsCapabilitiesSchema,
  AnalyticsTableSchemaInputSchema,
  AnalyticsFilterValuesSchema,
  SegmentationCriteriaSchema,
  SegmentPreviewSchema,
  SegmentExecuteSchema,
  DimensionValuesSchema,
  CampaignReportSchema,
} from '../schemas/analytics.js';

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

/**
 * Register all Sprint 1 analytics + segmentation tools on the MCP server.
 *
 * Call this function once during server initialization before connecting
 * the transport.
 *
 * @param server — The `McpServer` instance to register tools on.
 * @param client — The `DataClient` instance connected to data.nevent.es.
 */
export function registerAnalyticsTools(server: McpServer, client: DataClient): void {

  // -------------------------------------------------------------------------
  // Tool 1: nevent_analytics_query
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_analytics_query',
    'Query event marketing analytics. Supports dimensions, metrics, time ranges, and filters across campaigns, purchases, fans (user_tenants), and more. Also known as: Analytics (Campañas > Analytics), informes, estadísticas. Optional timeZone (business time zone) and reporting_currency (metric reporting_amount of purchases) apply only when the organization adopted them: see nevent_get_regional_settings. ' +
    'MANDATORY RULES: ' +
    '(1) ALWAYS call nevent_analytics_table_schema BEFORE querying to discover exact field names. NEVER guess field names. ' +
    '(2) For BOOLEAN fields, use operator "eq" (or "neq") with the boolean value true or false; "is_true"/"is_false" are segmentation operators and analytics rejects them. ' +
    '(3) For enum fields (state, status), check the field description for valid values. Common values: purchases.state = SUCCEEDED|COMPLETE|PENDING|FAILED; campaigns.status = EXECUTED|DRAFT|PAUSED|STOPPED.',
    AnalyticsQuerySchema,
    { title: 'Query analytics data', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async (params) => {
      const denied = checkMode('nevent_analytics_query');
      if (denied) return err(denied);

      try {
        const result = await client.queryAnalytics(
          {
            collection: params.collection,
            dimensions: params.dimensions,
            metrics: params.metrics,
            timeRange: params.timeRange,
            filters: params.filters as typeof params.filters,
            having: params.having as typeof params.having,
            sort: params.sort,
            limit: params.limit,
            compareDimensions: params.compareDimensions,
            // v3.19.0 new fields — all optional, only included when provided
            distinct: params.distinct,
            timeGranularity: params.timeGranularity,
            groupBy: params.groupBy,
            comparePeriods: params.comparePeriods,
            ctes: params.ctes,
            sourceTable: params.sourceTable,
            // Business time zone and reporting currency — only sent when given, so the request is unchanged otherwise.
            ...(params.timeZone !== undefined ? { timeZone: params.timeZone } : {}),
            ...(params.weekStart !== undefined ? { weekStart: params.weekStart } : {}),
            ...(params.reporting_currency !== undefined
              ? { valuation: reportingValuation(params.reporting_currency) }
              : {}),
          },
          // dryRun is forwarded as a query param, not in the body
          params.dryRun
        );
        return ok(result);
      } catch (caught) {
        return err(toErrorEnvelope(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 2: nevent_analytics_capabilities
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_analytics_capabilities',
    'Discover available analytics tables and their summary metadata. Call this before nevent_analytics_query, then use nevent_analytics_table_schema to learn valid field names for a selected table.',
    AnalyticsCapabilitiesSchema,
    { title: 'Discover analytics capabilities', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async (_params) => {
      const denied = checkMode('nevent_analytics_capabilities');
      if (denied) return err(denied);

      try {
        const fullResult = await client.getCapabilities();

        // Slim down the response — the full payload is ~865KB (19 tables × 200 fields)
        // which is too large for LLM tool responses. Return table summaries only.
        // Use nevent_analytics_table_schema for field details of a specific table.
        const raw = fullResult as unknown as Record<string, unknown>;
        const dataObj = (raw['data'] ?? raw) as Record<string, unknown>;
        const rawTables = dataObj['tables'];
        const tables = Array.isArray(rawTables) ? rawTables : [];

        const summary = tables.map((t: Record<string, unknown>) => ({
          name: t['name'],
          description: t['description'] ?? null,
          timeField: t['timeField'] ?? null,
          tenantField: t['tenantField'] ?? null,
          fieldCount: Array.isArray(t['fields']) ? (t['fields'] as unknown[]).length : 0,
        }));

        return ok({
          tables: summary,
          count: summary.length,
          hint: 'Use nevent_analytics_table_schema with a specific table name to get the full list of fields.',
        });
      } catch (caught) {
        return err(toErrorEnvelope(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 3: nevent_analytics_table_schema
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_analytics_table_schema',
    'Get the full column schema for a specific analytics table including column names, types, and descriptions.',
    AnalyticsTableSchemaInputSchema,
    { title: 'Get analytics table schema', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async (params) => {
      const denied = checkMode('nevent_analytics_table_schema');
      if (denied) return err(denied);

      try {
        const result = await client.getTableSchema(params.table);
        return ok(result);
      } catch (caught) {
        return err(toErrorEnvelope(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 4: nevent_analytics_filter_values
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_analytics_filter_values',
    'Get distinct values available for a field in an analytics table. Useful for building valid filter values before querying.',
    AnalyticsFilterValuesSchema,
    { title: 'Get analytics filter values', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async (params) => {
      const denied = checkMode('nevent_analytics_filter_values');
      if (denied) return err(denied);

      try {
        const result = await client.getFilterValues(params.collection, params.filters);
        return ok(result);
      } catch (caught) {
        return err(toErrorEnvelope(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 5: nevent_campaign_report (v3.19.0)
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_campaign_report',
    'Generate the monthly campaign report of the current brand for a calendar month (year + month). Executes 13 parallel queries in one call: marketing campaign metrics for that month and the previous one, ROI and attribution, revenue, variable costs, 24-month purchase history, transactional campaigns, segments and industry benchmarks. Optional timeZone cuts the month in the organization\'s business time zone and reporting_currency values the money in its reporting currency (both only take effect when the organization adopted them; check nevent_get_regional_settings). For a single campaign use nevent_get_campaign_insights. Also known as: informe mensual de campañas.',
    CampaignReportSchema,
    { title: 'Generate campaign analytics report', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async (params) => {
      const denied = checkMode('nevent_campaign_report');
      if (denied) return err(denied);

      try {
        const result = await client.getCampaignReport(params.year, params.month, {
          ...(params.timeZone !== undefined ? { timeZone: params.timeZone } : {}),
          ...(params.reporting_currency !== undefined ? { reportingCurrency: params.reporting_currency } : {}),
        });
        return ok(result);
      } catch (caught) {
        return err(toErrorEnvelope(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 6 (was 5): nevent_segmentation_criteria
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_segmentation_criteria',
    'List all available audience segmentation criteria including their IDs, operators, and value types.',
    SegmentationCriteriaSchema,
    { title: 'List segmentation criteria', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async (_params) => {
      const denied = checkMode('nevent_segmentation_criteria');
      if (denied) return err(denied);

      try {
        const result = await client.getSegmentationCriteria();
        return ok(result);
      } catch (caught) {
        return err(toErrorEnvelope(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 7 (was 6): nevent_segment_preview
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_segment_preview',
    'Preview estimated audience size for a segment definition without saving it. Returns fan count and sample contacts. Also known as: previsualizar audiencia / segmento. ' +
    'SEMANTICS: criteria in the same stanza are OR-combined — a fan matches the stanza if ANY criterion matches. ' +
    'Stanzas are AND-combined — a fan must match EVERY stanza. ' +
    'To require A AND B, put them in separate stanzas; to accept A OR B, put both in the same stanza. ' +
    'MANDATORY RULES: ' +
    '(1) ENTITY operators (is/is_not) accept a single string OR an array of strings (e.g. value: "EVENT_ID" or value: ["EVENT_1","EVENT_2"]). ' +
    '(2) Do NOT include modifiers unless specifically asked for frequency or recency filtering. If included, time_range.value MUST be > 0. ' +
    'KNOWN LIMITATION: Do NOT combine attendance criteria (attended_event, ticket_type) with spending criteria (total_spent, ticket_spent, cashless_recharge_amount) in the SAME stanza. Put them in SEPARATE stanzas. ' +
    'Example — attended EVENT_ID AND spent >= 200, because a fan must match EVERY stanza: { stanzas: [{ criteria: [{ criterion_id: "attended_event", operator: "is", value: "EVENT_ID" }] }, { criteria: [{ criterion_id: "total_spent", operator: "gte", value: 200 }] }] }.',
    SegmentPreviewSchema,
    { title: 'Preview segment audience', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async (params) => {
      const denied = checkMode('nevent_segment_preview');
      if (denied) return err(denied);

      try {
        const result = await client.previewSegment(params.definition);
        return ok(result);
      } catch (caught) {
        return err(toErrorEnvelope(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 8 (was 7): nevent_segment_execute
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_segment_execute',
    'Execute a segment definition and retrieve matching contacts with pagination. ' +
    'SEMANTICS: criteria in the same stanza are OR-combined — a fan matches the stanza if ANY criterion matches. ' +
    'Stanzas are AND-combined — a fan must match EVERY stanza. ' +
    'To require A AND B, put them in separate stanzas; to accept A OR B, put both in the same stanza.',
    SegmentExecuteSchema,
    { title: 'Execute segment and get contacts', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async (params) => {
      const denied = checkMode('nevent_segment_execute');
      if (denied) return err(denied);

      try {
        const result = await client.executeSegment(
          params.definition,
          params.page ?? 0,
          params.page_size ?? 20
        );
        return ok(result);
      } catch (caught) {
        return err(toErrorEnvelope(caught));
      }
    }
  );

  // -------------------------------------------------------------------------
  // Tool 9 (was 8): nevent_dimension_values
  // -------------------------------------------------------------------------
  server.tool(
    'nevent_dimension_values',
    'Autocomplete values for a segmentation criterion. Useful for discovering valid values when building segment definitions. For the shop-purchase criterion («Compra en tienda») pass level (product, variant, collection or product_type) to list one level of its options. Also known as: valores de un criterio de segmentación.',
    DimensionValuesSchema,
    { title: 'Get dimension values', readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async (params) => {
      const denied = checkMode('nevent_dimension_values');
      if (denied) return err(denied);

      try {
        const result = await client.getDimensionValues(params.criterion_id, params.search, params.level);
        return ok(result);
      } catch (caught) {
        return err(toErrorEnvelope(caught));
      }
    }
  );
}
