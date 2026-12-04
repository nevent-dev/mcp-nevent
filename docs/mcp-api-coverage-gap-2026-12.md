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

> **Estado: implementada** (PR `feat/mcp-coverage-phase3-channels`, 86 → 96 tools). Contraste con nev-api `origin/development` (495811295, 2026-12-03).

| Tool propuesta | Endpoints | Resultado |
|---|---|---|
| `nevent_list_whatsapp_templates` (READ) | `/admin/whatsapp/templates/filter`, `/approved`, `/{id}`; `/admin/whatsapp/config/pricing-analytics` | ✅ vistas `list`, `approved`, `get`, `pricing` (mensajes y coste facturados por Meta, con totales; sin el teléfono del negocio). **`/preview` descartado**: personaliza con un contacto de muestra y devuelve su nombre y e-mail; sin contacto devuelve el texto tal cual, que `get` ya da |
| `nevent_manage_whatsapp_template` (WRITE) | `POST/PUT/DELETE /admin/whatsapp/templates[/{id}]` | ✅ create / update / delete de borradores de plantilla de **texto** (cabecera de texto, pie, botones QUICK_REPLY / URL / PHONE_NUMBER). `delete` con `confirmed`. Fuera: carrusel, cabeceras con imagen / vídeo / documento (necesitan subida), plantillas AUTHENTICATION, edición de aprobadas (`/pending`, `/edit-and-resubmit`), clone y sync |
| `nevent_submit_whatsapp_template` (**DELETE**) | `POST /admin/whatsapp/templates/{id}/submit` | ✅ **tool aparte**: una tool tiene una sola clase y enviar a Meta es irreversible (queda PENDING y no se puede editar ni borrar) e inicia la facturación por mensaje. `confirmed` + `confirmation_token` obligatorios (el token de la vista previa liga la plantilla; si se edita entre medias se rechaza), solo DRAFT; un timeout responde «resultado desconocido» |
| `nevent_send_push` (**DELETE**) | `GET /campaigns/push-broadcasts/audience-preview`, `POST /campaigns/push-broadcasts` | ✅ push a **toda** la base de usuarios de la app (el backend no admite segmentos ni programación). `confirmed` + `confirmation_token` obligatorios; la primera llamada devuelve audiencia, texto completo, consecuencias y el token (ligado a usuario, organización, texto y tamaño de audiencia; 10 min; si la audiencia cambia se rechaza con una vista previa nueva); se rechaza si el preview trae bloqueadores o la audiencia es 0. `Idempotency-Key` (obligatoria en el backend) derivada del token: un reintento de la misma confirmación reutiliza la clave. Un timeout responde «resultado desconocido» |
| `nevent_resend_sms` (**DELETE**) | `GET /campaigns/{id}/sms/resend-preview`, `POST /campaigns/{id}/sms/resend` | ✅ `confirmed` + `confirmation_token` obligatorios, ligados al recuento del objetivo elegido (si cambia se rechaza); solo campañas EXECUTED / STOPPED; un timeout responde «resultado desconocido» |
| `nevent_preview_channel_send` (READ) | los dos `GET` anteriores | ✅ el «preview» pedido como tool de lectura propia (audiencia del push y bloqueadores; SMS fallidos / atascados) para que lo vean también los clientes de solo lectura |
| `nevent_newsletter_stats` (READ) | `/newsletters`, `/{id}`, `/{id}/analytics/daily`, `/{id}/analytics/temporal` | ✅ solo agregados. **Descartados**: `/{id}/subscribers` (lista de personas), `/{id}/stats` (recalcula y guarda al leer), `/{id}/widget/analytics` (cifras de ejemplo fijas), `/{id}/metrics` (listas vacías) |
| `nevent_list_registrations` (READ) / `nevent_review_registrations` (WRITE) | `/admin/landing-registrations` (GET, `/{id}/approve`, `/{id}/reject`) | ✅ lectura y escritura en tools separadas. La lista enmascara a las personas (`a***@dominio`, iniciales) y queda **fuera de bearer-passthrough y de clientes de solo lectura**. Aprobar o rechazar: hasta 25 por llamada; `confirmed` en rechazos y en lotes. Antes de cualquier escritura se relee la lista PENDING_APPROVAL y se rechaza la llamada entera si algún id no está pendiente; la confirmación muestra por id evento, nº de entradas y asistentes enmascarados |
| `nevent_sending_setup` (READ) | `/sender-identities`, `/sender-identities/campaign-options`, `/sending-domains`, `/sending-domains/{id}` | ✅ vistas `senders`, `domains`, `domain` (con registros DNS), `campaign_options` (sin los bloqueadores solo para operadores). Nada de crear, verificar, activar o retirar |

Decisiones de clasificación: DELETE (solo modo FULL, `confirmed` obligatorio) para lo que llega a personas o a Meta (push, SMS, envío de plantilla a Meta); WRITE para borradores de plantilla y decisiones sobre registros. Ninguna de las tools de escritura está en `BEARER_WRITE_ALLOWLIST_HUMAN` (test). `nevApiComputePost` no se amplía: ninguna lectura necesita POST.

Coste: WhatsApp se lee en `pricing` (lo facturado). **Push y SMS: los previews del backend dan recuentos pero ningún importe** (el de push solo añade el bloqueador `INSUFFICIENT_CREDITS`; el de SMS cuenta fallidos y atascados), así que las tools muestran destinatarios y avisan de que se debitan créditos por mensaje.

Arrastre de la revisión de fase 2: `nevent_create_coupons` compara ahora el descuento fijo con el tipo de entrada **más barato** (activo, con precio, o los restringidos), no con el más caro: un descuento que iguala el precio de cualquiera de ellos deja esa entrada gratis y pide `confirmed`.

Hallazgos del contraste con nev-api `origin/development`, a vigilar en el backend:
- `GET /newsletters/{id}/widget/analytics` devuelve **cifras de ejemplo fijas** (1250 vistas, 89 altas, 7,12 %: «Por ahora retornar datos de ejemplo»). `GET /newsletters/{id}/metrics` devuelve `dailyViews`, `dailySubscriptions` y `topDomains` vacíos (`TODO` en `NewsletterFacade`). `GET /newsletters/{id}/stats` es un GET que **recalcula y guarda** los contadores antes de responder.
- `POST /admin/landing-registrations/{id}/approve|reject`: **no envía ningún e-mail** (las llamadas están en `TODO` en `LandingRegistrationAdminService`), no comprueba el aforo del tipo de entrada, y un registro de otro tenant responde 400 (no 404). `GET /admin/landing-registrations` no está paginado y devuelve la entidad `Purchase` entera (nombres, e-mails, teléfonos, DNI, fecha de nacimiento, respuestas del formulario, líneas de pago): convendría un DTO.
- `POST /campaigns/push-broadcasts`: la audiencia es siempre `ALL_APP_USERS`; el 429 del guard responde `{error, blocker, retryAfterSeconds}` (el resto de la API usa `retryAfter`); los nombres de los bloqueadores no están documentados; un plan sin `MODULE_SUPERAPP` responde 403 con el texto «Tu plan actual no incluye acceso…».
- `POST /campaigns/{id}/sms/resend`: no hay importe en el preview; el `skipped` incluye los destinatarios que descarta `CampaignDedupGuard` (clave campaña + teléfono, TTL 24 h), así que un reenvío poco después del envío original puede saltarse muchos de los FAILED.
- `POST /admin/whatsapp/templates/{id}/preview` devuelve nombre y e-mail del contacto de muestra (`userEmail`, `userDisplayName`); `PUT /{id}` reemplaza cabecera, pie y botones (lo que no se envía se pierde) y con `templateType` distinto de STANDARD cambia el tipo borrando el carrusel; los `422 whatsapp_template_invalid` traen la lista `violations`, de la que el cliente HTTP del MCP solo conserva el primer mensaje.

## Fase 4 — IA y analítica avanzada (lectura)

> **Estado: implementada** (PR `feat/mcp-coverage-phase4-ai-analytics`, 96 → 104 tools). Contraste con nev-api `origin/development` (9c66ebcb, 2026-12-04) y nev-data-api (a8c18ff0).

| Tool propuesta | Endpoints | Resultado |
|---|---|---|
| `nevent_churn_risk` (READ) | `GET /ai/predictive/churn/high-risk` | ✅ lectura de predicciones **ya guardadas** (job nocturno, máx. 1000 contactos por tenant, validez 7 días; reglas, sin LLM). Devuelve recuentos por nivel, frecuencia de motivos y distribución de puntuación; los contactos (solo `userId`) únicamente en sesiones Admin / Owner (`shouldMaskPersonalData()`, fail-closed). **`channel-mix/{segmentId}` descartado**: es un **stub** (cuotas fijas EMAIL 0,60 / SMS 0,20 / PUSH 0,15 / WHATSAPP 0,05 para cualquier segmento, `sampleSize` 0) y además **guarda una fila por llamada**, incluso con un id inexistente |
| `nevent_best_send_time` (READ) | `GET /ai/strategy/send-time`, `/send-time/analysis` | ✅ vistas `recommendation` y `breakdown` (tasa de apertura por hora y por día). Con `confidence` 0 nev-api responde el martes 10:00 por defecto: la tool lo marca como tal |
| `nevent_campaign_benchmark` (READ) | `GET /campaign-analytics/benchmark`, `/{id}/pulse` | ✅ vistas `benchmark` (las tasas llegan como texto «21.30%»: se convierten) y `pulse`. **`POST /{id}/analyze` descartado**: borra los insights guardados, llama a Gemini sin medir ni limitar (hasta 120 s) y escribe insights, puntuación de plantilla y anomalías |
| `nevent_roi_forecast` | `POST /ai/roi/forecast/{campaignId}` | ❌ **descartada**: es un POST (no GET) que guarda una fila `roi_forecasts` por llamada y, con menos de 5 campañas, devuelve medias fijas (21,0 % apertura, 2,5 % clic). Existen lecturas hermanas (`GET /ai/roi/forecasts`, `/accuracy`, `/benchmark`) que quedan para una fase posterior |
| `nevent_anomalies` (READ) | `GET /ai/anomalies`, `/stats`, `/campaign/{id}`, `/severity/{s}` | ✅ cuatro vistas; **`POST /{id}/resolve` no se expone** (escribe). Listas sin paginar en el backend: se recortan aquí |
| `nevent_generate_ab_variants` | `POST /ai/ab-variants/generate` | ❌ **descartada**: guarda experimento y variantes, **descuenta cuota de generaciones de IA** del tenant y encadena 2-4 generaciones LLM (minutos, supera los 30 s del cliente). Sus lecturas (`GET /experiments`, `/variants/{id}`) quedan para más adelante |
| `nevent_analyze_template` → **`nevent_template_history`** (READ) | `GET /templates/{id}/versions`, `/analyses`, `/analyses/latest` | ✅ renombrada: **`POST /templates/{id}/analyze` descartado** (Gemini sin medir, guarda un análisis por llamada, puede pasar de 30 s); se leen los análisis ya guardados. Las versiones se devuelven sin HTML / MJML |
| `nevent_monthly_report` (READ) | `GET /campaign-reports/monthly` | ✅ agregados. Es un GET «lee o dispara»: sin informe en caché, nev-api responde 202 y lanza una generación (BigQuery + Gemini del propio Nevent, sin cuota del tenant, se guarda en `monthly_reports`); la tool responde `GENERATING`. Solo para tenants con la funcionalidad activada (si no, 404). **`/monthly/pdf` descartado**: devuelve los bytes del PDF (no hay URL) y solo si el informe está COMPLETE; se indica `has_pdf` y descargarlo desde el admin. Decisión (agregados, sin personas): el informe se queda disponible también para el bot de soporte y clientes de solo lectura |
| `nevent_app_activity` (READ) | nev-api `GET /admin/app-activity/interaction`, `/realtime` (proxy de nev-data-api `POST /analytics/app-activity[/realtime]`) | ✅ vistas `summary` y `realtime`. Se usa el proxy de nev-api (rol, `MODULE_SUPERAPP`, tope de 90 días, propiedad del evento, enriquecimiento) en lugar de los POST de nev-data-api; sin personas (todo son recuentos). BigQuery facturable (~15 consultas, caché 5 min): rango máximo de 31 días. Solo dos tenants tienen fuente de datos de la app (HOLIKA, Boombastic: `appAnalyticsSources.ts`); el resto recibe un mensaje explicativo |
| `nevent_analytics_export` | nev-data-api `POST /analytics/export` | ❌ **descartada**: devuelve el XLSX en bytes (no URL), vuelca columnas arbitrarias de ~40 tablas (incluye `tickets`, `purchases`, `user_tenants`: e-mails y nombres), escribe un registro de auditoría y lanza un job de BigQuery por llamada |
| `nevent_export` (**WRITE**) | `GET /export/event/{id}/attendants`, `/sales`, `/export/segment/{id}/members` | ✅ **WRITE**, no READ (a diferencia del export de cupones): cada llamada **sube un XLSX a S3** (sin caducidad en el código), escribe auditoría y devuelve una URL firmada de **10 minutos**, sin límite de filas; contiene nombres, e-mails, teléfonos, fecha de nacimiento y, en segmentos, el DNI y redes sociales. `confirmed` + `confirmation_token` obligatorios (la vista previa lee el evento / segmento, lo nombra y falla antes de pedir permiso si el id no existe), solo URL + caducidad (el nº de filas no está disponible), fuera del bot de soporte y de clientes de solo lectura (`EXCLUDED_*`) y de modo solo lectura. No es XLSX/CSV a elección: el backend solo genera XLSX |

Hallazgos del contraste con el backend, a vigilar:
- `GET /ai/predictive/channel-mix/{segmentId}` guarda en `channel_mix_results` cualquier `segmentId` sin validar que exista ni sea del tenant; `GET /ai/predictive/churn/{userId}` calcula y guarda una predicción y no comprueba que el usuario sea del tenant.
- `POST /campaign-analytics/{id}/analyze` borra los insights **antes** de llamar a Gemini: si falla, el resultado previo se pierde y responde 404. Gemini se llama directo (`GeminiClient`) en `analyze`, `TemplateReviewAgent` y `MonthlyReportNarrativeService`: ni `checkCanGenerateAI` ni registro de uso.
- `CampaignPulseFacade`: `templateId` se rellena con el id de la campaña y `templatePerformance.campaignsUsed` cuenta todo el índice del tenant (`countByTenantId`); `GET /campaign-analytics/benchmark` formatea las tasas como cadenas.
- `POST /ai/strategy/{id}/dismiss` escribe antes de comprobar el tenant. `GET /ai/ab-variants/experiments/{id}` devuelve el MJML completo de cada variante.
- Los tres exports: sin tope de filas, objeto S3 sin borrado en el código, el XLSX de segmentos incluye `fiscalId`; el texto de Swagger dice CSV pero solo existe XLSX.
- nev-data-api `/analytics/export`: `SENSITIVE_COLUMNS` solo se aplica a `user_campaign_history`; el ejemplo del propio código exporta `email` y `name`. `POST /analytics/app-activity/realtime` responde **200** con `status:'error'` cuando GA4 no está disponible.
- `GET /campaign-reports/monthly/pdf` documenta 202 para un informe PARCIAL pero responde 404.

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
