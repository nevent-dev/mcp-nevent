# Cobertura de la API en el MCP — gap analysis y plan (diciembre 2026)

Fecha: 2026-12-03
Base: nev-api `origin/development` (083a34cba, 2026-12-02), nev-data-api `origin/development` (0b701b7, 2026-12-02), mcp-nevent `main` (e5fd007, 2026-12-03, 64 tools).

Decisión de producto (Samuel, 2026-12-03): **incluir todo** lo relevante para promotores, priorizando la adopción.

## Principios de diseño

1. **Herramientas agrupadas por tarea**, no una por endpoint (ver `docs/mcp-best-practices-review-2026-12.md`, punto 12). Objetivo: cubrir los ~70 endpoints relevantes con ~20-25 tools nuevas usando un parámetro `view` / `action`.
2. **Separación lectura / escritura**: una tool con `action` nunca mezcla lectura y escritura (requisito del directorio de Anthropic). Las tools de escritura van aparte de las de lectura.
3. **Anotaciones honestas** (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) y clasificación en `TOOL_OPERATIONS`.
4. **Vocabulario del admin** ("Also known as") en todas las descripciones.
5. **Ficheros** (CSV/XLSX/PDF): devolver una URL temporal o un resumen + instrucción de cómo descargar desde el admin; nunca binarios en el texto.
6. **Precondiciones**: endpoints que exigen fichas publicadas (#464) o token de usuario (fans-listing, fan-event-activity) deben comprobarse con el token del MCP y devolver un error explicativo si no aplican.
7. **Bearer-passthrough (helpbot)**: las tools nuevas de lectura entran en la política de lectura; ninguna de escritura entra en `BEARER_WRITE_ALLOWLIST_HUMAN` sin decisión explícita.

## Fase 1 — Eventos, ventas y contactos (lectura)

| Tool propuesta | Endpoints | Fuente | Nuevo |
|---|---|---|---|
| `nevent_get_event` (`view`: details, tickets, availability, attendance, abandoned_carts, ratings, lineup, web_traffic, campaign_performance) | `GET /events/{id}`, `/tickets/types`, `/availability`, `/admin/events/{id}/ratings[/stats]`, `/daily-lineup`, `/music-profile`; data-api `/events/{id}/attendance`, `/events/{id}/carts`; `/api/web-analytics/ga4/events/{id}/traffic`; `/api/campaign-event-links/events/{id}/performance` | nev-api + data-api | parte 🆕 |
| `nevent_list_sales` | `GET /purchases/admin` (cursor, incl. Shopify), `GET /purchases/{id}/full` | nev-api | 🆕 2026-09-30 |
| `nevent_event_sales_provenance` (ampliar con `view: purchases` y export CSV) | data-api `sales-provenance/purchases`, `export.csv` | data-api | 🆕 2026-09-28 |
| `nevent_list_editions` / detalle | `/editions` (lectura) | nev-api | 🆕 2026-09-24 |
| `nevent_search_contacts` | `GET /users/search` | nev-api | — |
| `nevent_get_contact` (`view`: profile, purchases, events, event_activity, attendance, interactions) | `/users/{id}`, `/unified-profile`, `/{id}/purchases`, `/{id}/events`, `/users/{id}/event-activity/*`; data-api `/fan-attendance/{userId}`, `/analytics/user-interactions` | nev-api + data-api | parte 🆕 |
| `nevent_fan_stats` | `/users/fan-stats`, `/full/metrics`; data-api `/fans-listing-metrics/rank` (top fans) | nev-api + data-api | parte 🆕 |
| `nevent_audience_reach` | data-api `/segments/audience-preview` | data-api | — |
| `nevent_list_custom_fields` | `/properties`, `/admin/property-definitions`, data-api `/custom-fields/properties` | nev-api + data-api | — |
| `nevent_list_labels` | `/labels`, `/{id}/users`, `/{id}/campaigns` | nev-api | — |

Mejoras a tools existentes:
- `nevent_campaign_report` y `nevent_analytics_query`: `timeZone` y moneda de reporting (`reporting_amount`).
- `nevent_dimension_values`: `level` ("Compra en tienda").
- Segmentos: documentar `threshold_currency` en criterios de gasto.
- `nevent_get_campaign_metrics`: métricas de push y SMS (`/{id}/push-analytics`, `/sms-analytics`, `/sms-metrics/campaign/{id}`).

## Fase 2 — Acciones (escritura)

> **Estado: implementada** (PR `feat/mcp-coverage-phase2-actions`, 73 → 86 tools). Ver la columna «Resultado» y las adaptaciones debajo de la tabla.

| Tool propuesta | Endpoints | Notas | Resultado |
|---|---|---|---|
| `nevent_campaign_action` (`action`: pause, cancel, reschedule, clone, stop) | `/campaigns/{id}/actions/*` | cancel/stop destructivas | ✅ DELETE; `confirmed` en cancel, stop y reschedule (reprogramar un pausado lo reanuda). `enable` no se expone |
| `nevent_manage_labels` (`action`: create, assign, unassign) | `/labels`, `/labels/assign/{entityId}` | | ✅ WRITE; items `events, users, campaigns, segments, templates, merch, subscribers` |
| `nevent_update_contact` | `PATCH /users/{id}/admin/personal-data`, `PUT …/admin/custom-fields`, `PUT …/admin/communication-preferences` | 🆕 2026-10-26; consentimientos = datos personales | ✅ WRITE; las rutas llevan `/admin/` (el doc no lo decía); `confirmed` en consentimientos y al vaciar un valor; **los 4 canales (email, push, SMS, WhatsApp) solo se pueden desactivar** (decisión 2026-12-03: el MCP nunca concede ni reactiva consentimiento) |
| `nevent_create_coupons` / `nevent_list_coupons` | `{id}/coupons`, `/coupons/bulk`, `/coupons/paginated`, `/coupons/export` | list es READ, tool aparte | ✅ create WRITE, list READ; el export es una tool aparte, `nevent_export_coupons` (READ, excluida de bearer-passthrough y de clientes read-only por decisión 2026-12-03: genera un XLSX en S3 y entrega URL firmada) |
| `nevent_invite_attendees` | `POST /{id}/attendants/invite` | envía comunicaciones reales | ✅ DELETE; `confirmed` literal, `notify_invitees` sin default, hasta 25 por llamada con resultado por persona |
| `nevent_ticket_support` (`action`: resend, assign) | `/tickets/{id}/resend`, `/tickets/{id}/assign/change` | | ✅ DELETE; `/tickets/{id}/assign` es la ruta del fan (exige ser el dueño): el admin usa `/assign/change` |
| `nevent_event_lifecycle` (`action`: clone, publish, hide, unhide, set_state) | `/events/{id}/clone`, `/publish`, `/hide`, `/state/{state}` | publish/hide visibles al público | ✅ DELETE; `confirmed` en todas. **`draft` descartada** (`POST /events/draft` crea un evento desde cero con un `NewEvent` completo, no es una transición). `set_state` solo ACTIVE/PAUSED y nunca sobre un DRAFT. El clon se crea ACTIVO, no borrador |
| `nevent_update_event_assistant_content` | `PUT /events/{id}/assistant-content` | FAQ del chatbot | ✅ WRITE; `faqs` reemplaza la lista entera (`confirmed`); `nevent_get_event` details ahora devuelve `accessRules` y `faqs` |
| `nevent_compare_segments` / gestión avanzada | `/segments/{id}/clone`, `/compare`, `/usage`, `/refresh` | separar READ de WRITE | ✅ `nevent_segment_analysis` (READ: overlap, usage) y `nevent_manage_segment` (WRITE: clone, refresh) |
| `nevent_import_status` | `/users/load/history`, `/users/load/{jobId}/status` | lectura | ✅ READ; **`rejected-rows`, `diagnostic-report` y `skipped-records` descartados** (CSV con datos personales de los contactos rechazados): se devuelven conteos y motivos y se indica descargar desde el admin |

Hallazgos del contraste con nev-api `origin/development` (4a0896ab5), a vigilar en el backend:
- `POST /events/{id}/coupons`: el control de código duplicado compara el código con el **tenantId** (no con el eventId), así que nunca salta; el MCP lo comprueba antes. `POST …/coupons/bulk`: el controlador no valida el body (`@Valid` ausente) y un `usesLimit` nulo lanza NPE en cada cupón.
- `POST /events/{id}/clone` crea el evento como ACTIVE con las entradas generadas, aunque el texto OpenAPI dice «draft».
- `PUT /events/{id}/state/ACTIVE` sobre un DRAFT lo activa sin generar entradas (se salta `publish`).
- `POST /segments/{id}/refresh` no tiene `@PreAuthorize` ni en el controlador ni en el servicio (solo exige estar autenticado; el tenant sí se valida por el JWT).
- `POST /tickets/{id}/assign` (fan) y `/assign/change` (admin) son rutas distintas.

## Fase 3 — Canales: WhatsApp, push, SMS

| Tool propuesta | Endpoints |
|---|---|
| `nevent_list_whatsapp_templates` / `nevent_manage_whatsapp_template` | `/admin/whatsapp/templates` (CRUD, submit, preview, approved), `/admin/whatsapp/config/pricing-analytics` |
| `nevent_send_push` (+ preview de audiencia) | `/campaigns/push-broadcasts`, `audience-preview` |
| `nevent_resend_sms` (+ preview) | `/campaigns/{id}/sms/resend`, `resend-preview` |
| `nevent_newsletter_stats` | `/newsletters` (subscribers, stats, analytics) |
| `nevent_review_registrations` | `/admin/landing-registrations` (approve/reject) |
| `nevent_sending_setup` (lectura) | `/sender-identities`, `/sending-domains` 🆕 2026-10-21 |

## Fase 4 — IA y analítica avanzada (lectura)

| Tool propuesta | Endpoints |
|---|---|
| `nevent_churn_risk` | `/ai/predictive/churn/high-risk`, `channel-mix/{segmentId}` |
| `nevent_best_send_time` | `/ai/strategy/send-time` |
| `nevent_campaign_benchmark` | `/campaign-analytics/benchmark`, `/{id}/pulse`, `/{id}/analyze` |
| `nevent_roi_forecast` | `/ai/roi/forecast/{campaignId}` |
| `nevent_anomalies` | `/ai/anomalies` |
| `nevent_generate_ab_variants` | `/ai/ab-variants/generate` |
| `nevent_analyze_template` | `/templates/{id}/analyze`, `/versions` |
| `nevent_monthly_report` | `/campaign-reports/monthly[/pdf]` |
| `nevent_app_activity` (`view`: summary, realtime) | data-api `/analytics/app-activity`, `/app-activity/realtime` |
| `nevent_analytics_export` | data-api `/analytics/export` (XLSX) |
| `nevent_export` | `/export/event/{id}/attendants`, `/sales`, `/export/segment/{id}/members` |

## Fase 5 — Bandeja, chatbot, fidelización, integraciones, paid media

| Tool propuesta | Endpoints |
|---|---|
| `nevent_list_inbox_threads` / `nevent_reply_conversation` (`action`: reply, resolve, takeover) | `/admin/inbox/threads`, `counters`; `/ai/handoff/*` 🆕 |
| `nevent_instagram_comments` (lectura) / `nevent_moderate_instagram_comment` (reply, hide, private-reply) | `/admin/inbox/instagram/comments` 🆕 2026-11-11 |
| `nevent_chatbot_metrics` | `/admin/support-chatbot/feedback/metrics`, `/corrections`, `/conversations`, `/sales-links/metrics` 🆕 |
| `nevent_loyalty` (lectura) / `nevent_adjust_loyalty_points` | `/loyalty-accounts/{t}/{u}`, `adjust-points`, `/rewards`, `/seasons`, `/loyalty/tiers` |
| `nevent_challenge_stats` | `/admin/challenges` (stats, participants) |
| `nevent_merch_sales` | `/merch` (sales, delivery), `/admin/game/*` |
| `nevent_integration_status` | Vivenu, Tixr, Shopify, `/tenants/integrations`, `/sync/executions/running` 🆕 |
| Paid media: `nevent_paid_roas`, `nevent_sync_ad_audience`, orgánico | `/api/ads/.../conversions/roas`, `/status`, `/audiences/sync`, `/organic/profiles/{id}/*`, `/ads/{id}/insights` |
| Short URLs: validate, delete, reconcile | `/admin/short-url/validate`, `DELETE /{id}`, `/{code}/reconcile[/stats]` |
| `nevent_update_regional_settings` | `PUT /tenants/{id}/regional-context` |
| `nevent_event_complement` | `PUT /events/{id}/complement` 🆕 2026-11-30 |

## Excluido por decisión (Samuel, 2026-12-03)

- **Ajustes de saldo cashless (`/user-wallet/admin/user/{id}/{add,subtract}-balance`)**: es dinero; el directorio de Anthropic no acepta conectores que transfieren dinero. Solo se expone la lectura de movimientos (`/user-wallet/.../movements`, fase 5).
- **Invitaciones de administradores (`/tenants/admin-invitations`)**: dan acceso al tenant. Fuera del MCP.

## Excluido

Webhooks, `/internal/**`, health/diagnostics, auth/MFA/signup, `/public/**` y `/widget/v1/**` (lado fan), `/platform/**` y endpoints SUPERADMIN, billing, mantenimiento de cachés, `/segments/execute-ids`, auditoría.

## Entrega

Un PR por fase (merge a `main` despliega a producción). Cada PR: tests, evals manuales de descripción, actualización de `nevent_help`, instrucciones del servidor, glosario y `TOOL_OPERATIONS`.
