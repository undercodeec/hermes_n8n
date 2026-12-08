# Borrador de contrato CRM ↔ Hermes Backend — bandeja multicanal

**Fecha:** 2026-12-07. **Estado:** propuesta de ingeniería para revisión cruzada, **NO contrato firmado ni API implementada**. [Índice](../README.md) · [Plan de producto](facebook-comunicaciones-multicanal-2026-12-07.md) · [Gates de identidad](facebook-identidad-whatsapp-migration-gates-2026-12-07.md). Instalación de una empresa con varios operadores y posibles páginas/activos. Ads pospuesto por decisión del usuario en esta sesión; ninguna parte de esta propuesta habilita cuentas Meta, Messenger ni «Todas».

## Evidencia efectiva y compatibilidad que no se debe romper

Revisión estática **histórica de 2026-12-07**: backend rama `dev/facebook-whatsapp-isolation-20261207` en `69f378b` antes de este borrador (código de identidad y validación HTTP publicado después); UnderCodeEC rama `dev/hermes-crm-demo-theme-20261205` en `0cb8a88`. **Los dos checkouts contienen cambios previos sin commit**: en backend `conversations.service.ts` del árbol local tiene un algoritmo de orden/paginación diferente a HEAD; en CRM `inbox/page.jsx`, `CrmShell.jsx` y `api.js` del árbol local difieren de HEAD. Las formas observadas en ese árbol NO son compromiso de una release limpia ni evidencia productiva. Las filas siguientes conservan esa fotografía; ver el corte posterior antes de afirmar estado actual.

| Existente | Contrato comprobado en código y efecto requerido |
|---|---|
| `GET /api/conversations` (`/api/hermes/conversations` vía proxy CRM) | JWT Hermes, `ADMIN`/`SALES_AGENT`; sin `channel` = **WhatsApp**. Único canal explícito admitido hoy: `whatsapp`; `all` y `facebook_messenger` reciben 400. Respuesta `{data,total,page,limit,totalPages}`. DTO valida `page`, `limit≤100`, `query`, `status`, `intent`, `from`, `to`, `priorityOnly`. No cambiar semántica ni mezclar canales. |
| `/admin/crm/inbox?conversationId=…&priorityOnly=true` | Enlaces antiguos y selección de chat WhatsApp permanecen WhatsApp, incluso si existe una ruta separada para «Todas». El CRM pide 50 filas y ordena cada página en el cliente; **no asumir** orden global por último mensaje: HEAD backend pagina por `updatedAt` y el algoritmo alternativo solo existe en cambios locales previos. |
| `GET /api/conversations/:id`, `/:id/messages`, `/:id/messages/:messageId/media` | Detalle directo (no `{data}`), historial paginado, adjunto privado; la lectura actual por ID **no aplica guardia de canal**. Antes de insertar datos sociales en tablas compartidas, blindar detalle, media, close/reopen, handoff y rutas relacionadas, no solo el listado. |
| `POST /api/conversations/:id/reply` | `{content}`; el backend rechaza otro canal y verifica handoff asignado, estado y ventana WhatsApp. Preservar el error `WHATSAPP_TEMPLATE_REQUIRED`; no enrutar mensajes sociales hacia `MetaService.sendTextMessage(contact.waId, …)`. |
| `GET /api/conversations/events` | SSE por `Authorization: Bearer` con eventos actuales (`customer_message`; `payment_review_needed` solo en árbol local previo), sin `channel` ni `assetId`. CRM usa streaming autenticado + polling de respaldo; no reemplazarlo por `EventSource` nativo sin cabecera. No emitir eventos sociales en este stream legado. |

**Desajuste actual detectado:** el CRM del árbol local muestra filtro `origin=meta_ad|organic|unknown` y lo envía si se selecciona; el `QueryConversationsDto` backend del HEAD no declara `origin` y el `ValidationPipe` usa `forbidNonWhitelisted`. Una petición con ese filtro puede recibir **400**; no documentar ese control como operativo ni trasladar su semántica al multicanal por inferencia. Corregirlo mediante contrato y prueba integrada por separado. Las opciones de `status` del CRM son `ACTIVE`, `HANDED_OFF`, `PAUSED`, `CLOSED`; `priorityOnly` y `conversationId` conservan sus usos WhatsApp. El proxy Next reenvía query, Authorization, estado/cuerpo y SSE, pero no autoriza por activo, y no sirve como callback OAuth general.

## Corte de implementación y límites 2026-12-08

- Backend rama `dev/facebook-whatsapp-isolation-20261207`: `f28c0f6` acota listado/creación/reply/webhook WhatsApp; `8a30748` restringe detalle, historial, media, close y reopen por ID a WhatsApp (candidato aislado: 31/31 Jest, build Nest, ESLint); `4ea3d50` restringe handoffs y lecturas legadas `/api/messages` a WhatsApp y selecciona solo `id`, `name`, `email`, `role` de agentes en handoffs, detalle de lead y tareas (árbol Git aislado `e1408cb8`: 27/27 Jest, build Nest, ESLint focal). No se aplicó migración a bases existentes ni se desplegó. La guardia de canal no equivale a autorización por activo.
- CRM rama `dev/hermes-crm-demo-theme-20261205`: `f1f6cf3` deshabilita el filtro `origin` no soportado con explicación accesible; no implementa el filtro ni activa «Todas». `/admin/crm/inbox` y sus deep links continúan WhatsApp. Las observaciones del 7 de diciembre sobre el control `origin` visible y las rutas por ID sin guardia son **históricas**, no describen estos commits posteriores.
- **No afirmar aislamiento global**: `/api/leads` y `/api/tasks` conservan listas, detalles y acciones sin comprobación general del canal; las rutas relacionadas de feedback, transfers/pagos y contactos requieren revisión por canal/activo antes de aceptar hilos sociales. Proyectar campos públicos de agente elimina la selección completa del usuario en las consultas modificadas, pero no resuelve ese acceso transversal. Probar cada ruta positiva WhatsApp y negativa social, incluidos totales, filtros, búsquedas, referencias por ID y mutaciones.
- **Procedencia de tareas aprobada como dirección**: `Task.conversationId`, `Task.leadId` y `Lead.conversationId` pueden quedar nulos por `onDelete: SetNull`; una tarea social desvinculada sería indistinguible de una tarea legítima sin conversación usando solo filtros relacionales. Se eligió [procedencia durable y expansión aditiva](facebook-task-origin-expand-2026-12-08.md), **no** ocultar todas las tareas autónomas. La columna aún no cierra las rutas: faltan escritores explícitos, tratamiento de históricos, guardias atómicas y pruebas de concurrencia. Un candidato de filtrado relacional fue descartado tras QA, no publicado.
- La decisión de diseño favorece rutas `/api/v2/conversations*` separadas; el contrato sigue **sin firma ni implementación**. Faltan permisos por activo, OAuth y privacidad, ingesta, proxy SSE v2 y piloto. Messenger y «Todas» permanecen apagados; Ads queda pospuesto. No desconectar ni reenrutar Kommo antes del piloto y su decisión de salida.

## Propuesta de API separada para revisión, no existente

**Opción recomendada para evitar regresiones:** nuevas rutas de lectura `GET /api/v2/conversations`, `GET /api/v2/conversations/:id`, `GET /api/v2/conversations/:id/messages`, `GET /api/v2/conversations/events`. El proxy `/api/hermes/v2/conversations*` ya admite segmentos seguros y query, pero hay que probarlo con backend real. `channel=all` **solo explícito**; sin `channel` sigue siendo WhatsApp incluso en v2. No cambiar ni renombrar las rutas legadas. Habilitar el enlace «Todas» únicamente cuando la ruta v2, su autorización, ingesta y pruebas estén integradas; mientras tanto permanece no navegable.

**Filtros candidatos v2:** `channel=all|whatsapp|facebook_messenger`; `assetId` solo para activos reales seleccionados/autorizados (nunca `legacy_unscoped`); `status`, `assigneeId`, `query`, `priorityOnly`, `page≥1`, `limit` entre 1 y 100. En HEAD backend `priorityOnly` **sí incluye handoff abierto O tarea de pago abierta**, de acuerdo con el rótulo del CRM; la descripción del DTO menciona solo handoff y está desactualizada. Mantener esa semántica y probarla, no inferir una simplificación. Acordar `origin` (atribución, **no canal**) y su mapeo por canal antes de incluirlo; `intent`/período legados no deben perderse por accidente. Valores desconocidos → 400 con código estable; sin permisos por activo/rol → respuesta denegada sin revelar existencia de otros hilos. Aplicar **filtros y autorización antes de contar y paginar**. Orden global y desempate estables por fecha efectiva de actividad e ID; no ordenar solamente la página en el cliente.

**Respuesta candidata de lista**, enteramente ficticia; `contact` minimizado, jamás incluir token/PSID en el frontend si no es imprescindible:

```json
{
  "schemaVersion": 2,
  "data": [{
    "id": "conversation-fixture-1",
    "channel": "facebook_messenger",
    "assetId": "page-fixture-1",
    "contact": { "id": "contact-fixture-1", "name": "Ejemplo" },
    "status": "HANDED_OFF",
    "lastActivityAt": "2026-12-07T15:00:00.000Z",
    "latestMessage": { "id": "message-fixture-1", "type": "TEXT", "createdAt": "2026-12-07T15:00:00.000Z" },
    "capabilities": { "canReply": false, "replyRestriction": "CHANNEL_NOT_ENABLED" }
  }],
  "page": 1,
  "limit": 50,
  "total": 1,
  "totalPages": 1
}
```

La forma v2 de detalle, historial, adjuntos y SSE debe incluir `channel` y `assetId` asociados al hilo y recalcular capacidades en servidor. Los IDs de conversación son opacos y globalmente únicos; `assetId` se valida contra la conexión y los permisos del operador **en cada acceso**, incluyendo deep link, historial y media. Datos de hilos no autorizados deben responder 404 o error neutro acordado; nunca aceptar `assetId` del cliente como prueba de titularidad. **Ningún `POST /api/v2/conversations/:id/reply` se habilita aún:** requiere adaptador Messenger, reglas de ventana/ownership, revalidación transaccional de permisos antes del envío, errores por canal, pruebas de eco/idempotencia y política humana. `canReply` en lista no reemplaza esa verificación.

**Eventos propuestos v2:** `event: conversation_changed` con JSON mínimo `{schemaVersion:2,conversationId,channel,assetId,messageId,occurredAt}`; sin contenido de mensaje ni identidad del cliente en el evento. Se reconsulta detalle con JWT y autorización antes de renderizar. **El proxy actual reconoce únicamente la ruta exacta `conversations/events` como SSE**: `/api/hermes/v2/conversations/events` tendría timeout de 15 segundos y carecería de `no-transform`/cabecera antibuffering. Cambiar esa detección y probar streaming con JWT, reconexión/idempotencia y fallback polling antes de usar v2; no mezclar eventos sociales en el stream WhatsApp legado. La vista CRM nueva no debe invocar acciones heredadas (reply, handoff, feedback, pagos, media) sobre Messenger hasta versionarlas/guardarlas; ocultar controles no sustituye 403/404 del backend. El proxy tampoco reenvía firma de webhook Meta ni `Location`/`Set-Cookie` de OAuth: esas funciones requieren rutas dedicadas, no este contrato de inbox.

## Casos de aceptación antes de implementar o habilitar

1. Contrato legado: `GET /api/conversations` sin canal = solo WhatsApp y totales del mismo filtro; `all` en legado → 400. Deep links `/admin/crm/inbox` con/sin `priorityOnly` y `conversationId` siguen WhatsApp. `origin` del CRM local no se presenta como operativo hasta corregir mismatch.
2. v2 negativo mientras no haya canales/activos aprobados: `channel=facebook_messenger` o `all` sin implementación/permiso no devuelve filas sociales ni declara el servicio listo; no crear `Contact` sin teléfono ni PSID como `waId`. Ensayar misma PSID en dos páginas sin colisión cuando exista el modelo para Messenger.
3. v2 con fixtures y autorización explícita: `all` agrega solo activos visibles; `whatsapp` no incluye Facebook; `assetId` filtra página autorizada; búsqueda, agente, estado, prioridad, total y páginas reflejan **el conjunto autorizado** antes de paginar; dos páginas consecutivas sin duplicados ni saltos cuando no cambian datos.
4. Detalle/lista/historial/media/SSE/deep link para IDs de otro activo, rol o canal rechazan sin exponer datos; no respuesta WhatsApp hacia PSID ni respuesta social por clientes WhatsApp, aunque el frontend envíe manualmente la petición.
5. Payloads v2 no incluyen contraseñas, tokens, identificadores externos innecesarios ni datos de otras páginas; 401 de sesión revocada y 403/404 de autorización quedan diferenciados de 400 de filtros (el CRM borra sesión ante 401); polling y streaming revalidan permisos. El proxy v2 de eventos conserva streaming sin timeout ordinario y cabeceras antibuffering.

**Decisiones pendientes antes de aprobar contrato:** propietario de v2 y flag de capacidad real, semántica de `priorityOnly` y `origin`, matriz rol/activo, estrategia del stream y profundidad de respuesta/adjuntos, retención y privacidad. El backend todavía carece de `Conversation.assetId` y Messenger real; «Todas» no debe habilitarse por este documento. OAuth/permiso/activo de prueba y coexistencia con Kommo permanecen gates separados.
