# Revisión de buenas prácticas MCP — mcp-nevent (diciembre 2026)

Fecha: 2026-12-03
Alcance: comparación del servidor `mcp-nevent` (v1.8.2, `@modelcontextprotocol/sdk` 1.32.2, desplegado en https://mcp.nevent.ai) con las buenas prácticas y la especificación MCP vigentes.

> Especificación vigente: **2026-07-28** (final desde el 28-07-2026). Nosotros negociamos hasta **2025-11-25** (default del SDK 1.32).
> Los puntos marcados con ⚠️ vienen de fuentes no primarias o no confirmadas: tratarlos como hipótesis a validar.

## Resumen y priorización

| # | Mejora | Área | Impacto | Esfuerzo | Fase |
|---|--------|------|---------|----------|------|
| 1 | Caducidad de sesión por inactividad + 404 en sesión desconocida | UX / robustez | Alto | Bajo | Ahora |
| 2 | Validar `Origin` + CORS restringido + protección DNS rebinding | Seguridad | Medio | Bajo | Ahora |
| 3 | Límite de escrituras por usuario en modo OAuth | Seguridad | Alto | Bajo | Ahora |
| 4 | Corregir textos desfasados (instrucciones, nº de tools, `serverInfo.version`) | Calidad | Medio | Bajo | Ahora |
| 5 | Truncado de respuestas + `response_format` | Tokens / UX | Medio | Bajo-medio | Ahora |
| 6 | Login en español / según idioma del navegador | Adopción | Medio | Bajo | Ahora |
| 7 | `idempotentHint`, `title` a nivel de tool, iconos | Directorios | Medio | Bajo | Ahora |
| 8 | Separar token MCP de token nev-api (`aud` + validación) | Seguridad | Alto | Medio | Siguiente |
| 9 | Marcar datos de terceros como datos (prompt injection) | Seguridad | Medio | Medio | Siguiente |
| 10 | Confirmación real para `schedule_campaign` (handle de confirmación) | Seguridad | Alto | Medio | Siguiente |
| 11 | Prompts MCP para flujos guiados | Adopción | Medio | Medio | Siguiente |
| 12 | Consolidar herramientas (64 → menos, orientadas a tareas) | Adopción / tokens | Alto | Alto | Tras evals |
| 13 | Evals de uso de herramientas | Calidad | Alto | Medio | En paralelo |
| 14 | `outputSchema` / `structuredContent` | Calidad | Medio | Medio | Siguiente |
| 15 | Migración SDK v2 + protocolo 2026-07-28 (stateless) | Plataforma | Alto | Alto | Medio plazo |
| 16 | Client ID Metadata Documents (DCR deprecado) | Auth | Medio | Medio | Medio plazo |
| 17 | Métricas / OpenTelemetry / error tracking (GlitchTip) | Observabilidad | Medio | Medio | Medio plazo |
| 18 | Publicación en directorios Anthropic y OpenAI | Distribución | Alto | Medio | Medio plazo |

## 🔴 Ahora — quick wins

### 1. Sesiones: caducidad por inactividad y 404
- **Estado actual:** la limpieza cierra sesiones autenticadas a los 30 min **desde su creación**, no desde el último uso (`src/transports/http.ts:1332-1365`). Una sesión desconocida (tras reinicio/deploy) devuelve **HTTP 400** (`http.ts:1213`). Sesiones solo en memoria, sin event store.
- **Por qué importa:** la spec indica 404 para que el cliente re-inicialice; con 400 el cliente no se recupera y el usuario ve "el conector se ha roto". Cortar sesiones activas a los 30 min provoca el mismo síntoma.
- **Propuesta:** TTL por inactividad (actualizar `lastActivity` en cada request) y 404 para sesión desconocida/expirada.

### 2. Origin, CORS y DNS rebinding
- **Estado actual:** `MCP_ALLOWED_ORIGINS` no está configurado en la task definition → CORS `*` (`http.ts:692-709`). No hay validación de `Origin` ni protección de DNS rebinding.
- **Por qué importa:** la spec de transporte HTTP exige validar `Origin`.
- **Propuesta:** validar `Origin` cuando venga (rechazar orígenes no permitidos con 403), allowlist configurable con valores por defecto sensatos (claude.ai, chatgpt.com, etc.), sin romper clientes server-to-server que no envían `Origin`.

### 3. Límite de escrituras por usuario (OAuth)
- **Estado actual:** el limitador de 30 escrituras/hora (`src/tools/write-rate-limit.ts`) solo se aplica en `bearer-passthrough` (`src/server.ts:279`). En OAuth (producción, `FULL`) no hay tope. `nevent_schedule_campaign` solo exige `confirmed: true` (`src/schemas/campaign-actions.ts:367`), que rellena el propio modelo.
- **Por qué importa:** la spec pide limitar invocaciones por usuario; un modelo en bucle puede crear/enviar sin control.
- **Propuesta:** aplicar el limitador también en OAuth, configurable por variable de entorno, con mensaje de error accionable.

### 4. Textos desfasados
- Instrucciones del servidor (`src/server-instructions.ts`): dicen 9 herramientas de short URLs (son 10) y omiten `quote_campaign`, métricas de campaña y media.
- `getToolCount()` (`src/server.ts:392-461`) devuelve 63; se registran 64 (falta la herramienta de contexto regional). Afecta a `/health`, manifest y ficheros de discovery.
- `serverInfo` fijo a `{name:'nevent-mcp', version:'1.0.0'}` (`src/server.ts:238`) en vez de la versión del paquete.

### 5. Tamaño de respuestas
- **Estado actual:** `ok()` serializa el resultado completo sin truncar (`src/tools/helpers.ts:34-40`). Ej.: `get_template` devuelve MJML + HTML íntegros.
- **Buena práctica (Anthropic, sep-2025):** paginar/filtrar/truncar con defaults sensatos, indicar cómo obtener más, y parámetro opcional `response_format: "concise" | "detailed"`. Claude Code trunca respuestas a 25k tokens por defecto.
- **Propuesta:** tope de tamaño en `ok()` con aviso de truncado y pista de cómo pedir el resto; `response_format` en las herramientas más voluminosas.

### 6. Login en español
- **Estado actual:** la página de login es `lang="en"` (`src/auth/login-page.ts:228`). Usuarios: promotores hispanohablantes.
- **Propuesta:** textos en español por defecto, o selección según `Accept-Language` (es/en).

### 7. Metadatos para directorios
- **Estado actual:** ninguna herramienta declara `idempotentHint`; `title` va dentro de `annotations`, no a nivel de tool; sin `icons`.
- **Por qué importa:** OpenAI exige anotaciones explícitas en todas las tools; Anthropic exige `title` y anotaciones correctas.
- **Propuesta:** `idempotentHint` explícito en todas, `title` top-level, icono del servidor.

## 🟠 Siguiente — seguridad

### 8. Separar el token del MCP del de nev-api
- **Estado actual:** el access token del MCP es un JWT HS256 firmado con el mismo secreto que nev-api, sin `aud` (`src/auth/token-service.ts:171-176`), y se reenvía tal cual a nev-api y data-api (`http.ts:1107-1127`). `resource` se guarda pero no se valida. TTL 24 h, no revocable.
- **Por qué importa:** la spec prohíbe aceptar o reenviar tokens no emitidos para el propio servidor (token passthrough) y exige validar audiencia. Hoy un token del MCP sirve contra nev-api y viceversa.
- **Propuesta:** `aud=https://mcp.nevent.ai` + validación; hacia nev-api usar el token propio de nev-api del usuario (o token exchange). Requiere coordinación con nev-api.

### 9. Prompt injection en datos de terceros
- **Estado actual:** contenido de plantillas y datos de contactos se devuelven tal cual. `docs/anthropic-submission/BLOCKERS.md:30` ya señala 21 descripciones con forma de instrucción.
- **Propuesta:** envolver/etiquetar contenido de terceros como datos; revisar descripciones para que no den órdenes al modelo.

### 10. Confirmación real de envíos
- **Hecho para los envíos de la fase 3** (`nevent_send_push`, `nevent_resend_sms`, `nevent_submit_whatsapp_template`): la vista previa devuelve un `confirmation_token` (HMAC-SHA256 sin estado sobre organización, usuario, tool, parámetros y hechos leídos: audiencia, recuento de SMS, contenido de la plantilla; caduca a los 10 minutos). La llamada con `confirmed: true` debe devolverlo; el servidor vuelve a leer los hechos y, si faltan, caducó o difieren, no envía y responde una vista previa nueva. La `Idempotency-Key` del push se deriva del token. Un timeout del envío responde `outcome_unknown`.
- **Límite conocido del token:** prueba que se generó una vista previa de esa acción exacta para ese usuario y organización y que nada cambió desde entonces, pero **no** que la persona haya aceptado: el modelo recibe el token y puede devolverlo sin enseñarle la vista previa. La solución real es la elicitación de MCP (el servidor pide al cliente que pregunte directamente a la persona); trabajo futuro, y también para `nevent_schedule_campaign`.
- **Endurecimiento (revisión PR #96):** el token tiene una única grafía válida (issued-at y MAC canónicos; cualquier otra se rechaza como `malformed`), la `Idempotency-Key` se deriva de los bytes del MAC verificado, y sin organización o usuario identificables no se emite ni se envía nada (`confirmation_identity_unavailable`). `confirmation_token` se redacta en el log de llamadas.
- **Pendiente (seguimiento):** aplicar lo mismo a `nevent_schedule_campaign` (hoy sigue con `confirmed` sin ligar) y, después, a las acciones con `confirmed` de las fases 1-2.
- **Propuesta:** `quote_campaign` emite un handle de confirmación opaco, ligado al usuario y con caducidad; `schedule_campaign` lo exige. Cuando los clientes soporten MRTR (`resultType: "input_required"`, spec 2026-07-28), usarlo para la confirmación del usuario.

## 🟡 Adopción

### 11. Prompts MCP
- Hoy no hay prompts, resources ni completions. Propuesta: flujos guiados ("Informe semanal de campañas", "Crear Magic Link para una campaña", "Preparar envío a un segmento").
- ⚠️ Validar antes cómo los expone claude.ai/ChatGPT.

### 12. Consolidar herramientas
- 64 herramientas, ~36k caracteres de descripciones (~9k tokens) + ~1,5k tokens de instrucciones.
- Guía de Anthropic: menos herramientas orientadas a tareas, no un mapeo 1:1 de la API. Candidatos: Paid Media (11), short URLs (10), plantillas (8).
- ⚠️ Fuentes secundarias apuntan a problemas de contexto en claude.ai con muchos conectores. Hacerlo solo con evals (#13).

### 13. Evals
- No hay evals de uso de herramientas. Propuesta: tareas reales de promotor ejecutadas con un bucle de agente, midiendo acierto, tokens, nº de llamadas y errores, con conjunto reservado.

### 14. Salida estructurada
- Ninguna herramienta usa `outputSchema`/`structuredContent`. Añadirlos (manteniendo el JSON en texto por compatibilidad) mejora la fiabilidad y ayuda a la app de ChatGPT.

## 🔵 Medio plazo

### 15. SDK v2 + protocolo 2026-07-28
- Protocolo stateless: desaparecen `initialize` y `Mcp-Session-Id`; `server/discover`; cabeceras `Mcp-Method`/`Mcp-Name`; estado entre llamadas mediante handles explícitos; `tools/list` solo puede variar por token.
- Resuelve de raíz el #1 y permite escalar a más de una tarea en ECS.
- El SDK TypeScript v2 (`@modelcontextprotocol/server`) sirve ambas versiones (`createMcpHandler`, `legacy:'stateless'`). Claude está desplegando la nueva versión sin fechas: hay que servir las dos.
- Impacto en el diseño actual: filtrado de tools por sesión (cliente restringido, bearer-passthrough) debe pasar a depender del token.

### 16. Client ID Metadata Documents
- DCR queda deprecado; CIMD es el mecanismo recomendado. Además: validar `iss` (RFC 9207), scopes incrementales (step-up). Hoy solo existe `mcp:tools` y no se aplica (`requiredScopes: []`).

### 17. Observabilidad
- Hay logs pino + log por llamada + colección `mcp_tool_calls`. Faltan métricas, trazas y error tracking.
- Convenciones semánticas OpenTelemetry para MCP (estado Development): spans `{mcp.method.name} {target}`, `gen_ai.tool.name`, métrica `mcp.server.operation.duration`.

### 18. Directorios
- Anthropic: `title` + anotaciones, nombres ≤64, docs públicas, cuenta de prueba, separación lectura/escritura, descripciones sin instrucciones al modelo.
- OpenAI: anotaciones explícitas, cuenta demo sin 2FA, política de privacidad, nombres con verbo.
- Pendientes de `BLOCKERS.md`: política de privacidad, icono, tenant para revisores.

## Fuentes
- Changelog spec 2026-07-28: https://modelcontextprotocol.io/specification/2026-07-28/changelog (jul-2026)
- Security best practices: https://modelcontextprotocol.io/specification/2026-07-28/basic/security_best_practices
- Tools (spec): https://modelcontextprotocol.io/specification/2026-07-28/server/tools
- Server discover: https://modelcontextprotocol.io/specification/2026-07-28/server/discover
- Anuncio 2026-07-28: https://blog.modelcontextprotocol.io/posts/2026-07-28/
- Claude y 2026-07-28: https://claude.com/blog/bringing-mcp-2026-07-28-to-claude (28-07-2026)
- Migración SDK TS v2: https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28
- Writing tools for agents (Anthropic): https://www.anthropic.com/engineering/writing-tools-for-agents (11-09-2025)
- Criterios de revisión de conectores (Anthropic): https://claude.com/docs/connectors/building/review-criteria
- Apps SDK submission guidelines (OpenAI): https://developers.openai.com/apps-sdk/app-submission-guidelines
- OpenTelemetry semconv MCP: https://github.com/open-telemetry/semantic-conventions-genai (docs/gen-ai/mcp.md)
