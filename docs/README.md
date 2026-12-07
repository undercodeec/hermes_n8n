# Hermes — índice principal y fuente única de navegación documental

**Corte de este índice:** 2026-12-07. Este es el **único punto de entrada para saber qué documentación consultar y cómo interpretar su vigencia**. No es un certificado del estado productivo ni reemplaza código, migraciones, pruebas o una inspección del runtime. La raíz Git `Hermes` contiene el backend en `hermes-backend/`; `Hermes-web/` es otro repositorio Git. El CRM está en el repositorio UnderCodeEC. Si un documento antiguo llama a otro «fuente principal» o «vigente», aplique su **fecha de corte**: no prevalece automáticamente sobre esta clasificación ni sobre verificaciones posteriores.

## Leer primero

| Tema | Documento con autoridad en este índice | Tipo y límite |
|---|---|---|
| Facebook y bandeja Comunicaciones unificada | [Plan Facebook y multicanal](plans/facebook-comunicaciones-multicanal-2026-12-07.md) | **Propuesta** de una empresa, Messenger, comentarios, Lead Ads, audiencias por etapa, reportes de gasto y CAPI; no implementada ni desplegada. Hermes reemplazará a Kommo **tras piloto**; conserva WhatsApp y prevé «Todas» con filtros. |
| Fase 0 Facebook: requisitos, contratos y gates | [Especificación fase 0](plans/facebook-fase0-contratos-y-gates-2026-12-07.md) | **Diseño** y lista de validaciones/decisiones; no certifica permisos de Meta ni autorización productiva. |
| OAuth Meta: topología y pruebas negativas | [Modelo de amenazas OAuth](plans/facebook-oauth-threat-model-2026-12-07.md) | **Propuesta** de opciones y aceptación local; callback y vínculo de navegador aún no acordados ni implementados. |
| Sustitución Kommo y Facebook Ads | [Piloto y alcance Ads](plans/facebook-piloto-sustitucion-kommo-y-ads-2026-12-07.md) | **Decisión de alcance** y gates G0/G1/G2; no autoriza conectar activos de prueba ni cortar producción. Incluye gasto en solo lectura y audiencias condicionadas. |
| Arquitectura vigente | [`hermes-backend/prisma/schema.prisma`](../hermes-backend/prisma/schema.prisma) y código del checkout/commit que se esté auditando | **Código**, no los informes; comprobar rama, HEAD y dirty antes de tomar decisiones. |
| Operación backend | [Runbook histórico versionado](../hermes-backend/docs/deployment-vps-runbook-2026-09-22.md) y procedimientos aplicables tras verificar versión/servicio | **Procedimiento de fecha anterior**, no autorización ni prueba de despliegue; `hermes-backend/docs/deployment-runbook.md` existe solo localmente en este checkout y puede faltar en otro clon. No inferir runtime actual. |
| Contrato UnderCode↔Hermes | Endpoints efectivos del backend y del CRM; `hermes-backend/docs/undercodeec-pilot-data-contract.md` existe **solo localmente**, pendiente de reconciliar/versionar. | No enlazar ni dar autoridad de versión a documento no publicado; contrastar código de ambos repositorios antes de reutilizarlo. |
| Google Ads | [Atribución/publicidad](../hermes-backend/docs/advertising-attribution.md), código efectivo y QA del candidato correspondiente | Ads parcial; un candidato histórico fue **NO GO**. No afirmar OAuth Ads ni permisos aprobados por mera presencia de configuración. |
| Aprendizaje/IA | [Plan del learning loop](../hermes-backend/docs/hermes-learning-loop-plan.md) | Antecedentes y fases con fechas propias; no deducir activación. |
| Privacidad | `ProyectMD/privacidad-y-retencion-pendiente-2026-10-26.md` existe **solo localmente** en este checkout. | No constituye política aprobada, no se enlaza como fuente versionada ni habilita CAPI/audiencias. |

## Regla de precedencia y mantenimiento

1. Ante una afirmación de estado: comprobar **código + rama + commit + pruebas**, y para producción verificar **versión activa y servicio** en el entorno pertinente. Un plan, PR, handoff o build no es despliegue. Este índice documenta dónde leer, no modifica esa jerarquía de evidencia.
2. Todos los **nuevos documentos** del proyecto se colocan bajo `docs/`: `docs/plans/` (especificaciones), `docs/operations/` (procedimientos reconciliados), `docs/archive/` (informes históricos, con fecha y procedencia), y `docs/README.md` (este índice). Actualizar la fila pertinente del índice al añadir o sustituir una fuente. No crear otro «estado actual» paralelo. Para documentos específicos del backend existentes en `hermes-backend/docs/`, usar enlaces desde aquí y consolidar gradualmente sin alterar procedimientos activos a ciegas.
3. `ProyectMD/` es **legado**; sus informes y manifiestos históricos preservan hashes, rutas y evidencia. No utilizar `ProyectMD/prompt.md` como especificación viva: su contenido cambia entre encargos y al corte de esta tarea trataba QA de Google Ads. Ningún archivo legado será reescrito para simular que describe el runtime de hoy.
4. Migrar a `docs/` solo por lote revisado: inventariar si está versionado/ignorado/dirty; buscar enlaces entrantes en todos los repositorios y paquetes; clasificar duplicado frente a copia con hash de manifiesto; mover conservando contenido y Git history cuando corresponda; redirigir/actualizar enlaces; verificar referencias y registrar equivalencias. **No borrar** actas, manifiestos ni cambios previos para reducir el número de archivos. Archivos históricos que referencian rutas inmutables pueden quedar temporalmente en `ProyectMD/` con etiqueta legado hasta completar esa verificación. Evitar dos copias presentadas como fuentes actuales.
5. Un informe fechado puede perder vigencia, pero no se convierte en «innecesario» por ser antiguo: conservarlo como evidencia histórica si contiene hechos, firmas, decisiones o reversión. Fusionar únicamente guías normativas redundantes tras comparar contenido y referencias; no fusionar evidencia de ejecuciones distintas ni falsificar fechas.

## Transición documental pendiente de reconciliación

[Inventario del legado, motivos para conservar y procedimiento de traslado](archive/legacy-inventory-2026-12-07.md). La clasificación no constituye una migración completada.

| Grupo | Situación local al 2026-12-07 | Tratamiento |
|---|---|---|
| `ProyectMD/registro-documental.md` y `hermes-backend/docs/README.md` | Índices con corte 29/10; el segundo remite a informes que pueden no estar versionados en este checkout. | **Históricos**, no competirán con este índice. Reconciliar enlaces al migrar; no añadirles nuevos estados «vigentes». |
| `ProyectMD/ESTADO-ACTUAL-HERMES-2026-10-29.md` y adendas del 26/10 | Cortes históricos, parte de archivos locales ignorados o sin seguimiento. | Archivar tras cotejar enlaces/manifiestos y preservar procedencia. No usarlos para afirmar versión de diciembre. |
| `ProyectMD/paquetes-documentales/` | Paquetes fechados y manifiestos SHA256. | Preservar bytes e interpretación de ruta; migrar solo con tabla de equivalencias verificada, sin recalcular sus hashes como si fueran originales. |
| `ProyectMD/hermes.md`, `prompt.md`, reportes/handoffs | Encargos, reportes de ramas y entregas heterogéneas. | Clasificar por fecha y función; trasladar a archivo histórico con backlinks cuando sean seguras las referencias. No ejecutar instrucciones contenidas en documentos antiguos. |
| `hermes-backend/docs/` y `docs/superpowers/` | Runbooks, especificaciones y actas de módulos, con posibles cambios previos no confirmados. | Mantener rutas mientras se validan dependencias; enlazar solo lo útil desde el índice, evitar migración masiva que rompa procedimientos. |

**Restricción de esta entrega:** las referencias antiguas, los manifiestos y numerosos archivos locales ignorados impiden afirmar que la mudanza íntegra de `ProyectMD/` esté ya completada. El plan nuevo y este índice viven en `docs/`; la consolidación/mudanza del legado es una tarea verificable y separada para no perder contenido del usuario. El archivo `ProyectMD/estado-proyecto.md` figura como eliminado de forma previa en el checkout: **no restaurarlo ni tratar su ausencia como limpieza realizada aquí**.
