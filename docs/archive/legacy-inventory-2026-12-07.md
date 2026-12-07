# Inventario y reconciliación de Markdown heredado

**Corte:** 2026-12-07; **guía de navegación, no acta de ejecución**. Volver al [índice principal](../README.md). La raíz de Hermes estaba en `feat/hermes-openai-egress-pilot-20261124` (`211d896`) con cambios preexistentes. Ninguna propuesta de este archivo supone publicación, despliegue ni aprobación del propietario de borrados.

## Inventario y priorización

- `ProyectMD/`: **42** Markdown presentes en la raíz, **16** en `paquetes-documentales/` (58 en disco). `estado-proyecto.md` es el único Markdown rastreado por el HEAD bajo esa ruta, pero ya estaba **eliminado en el árbol de trabajo**; no confirmarlo ni restaurarlo automáticamente. Otros documentos son locales no rastreados o ignorados por `.gitignore` y pueden faltar en otros clones.
- `hermes-backend/docs/`: 30 Markdown al momento de la auditoría, 17 versionados; varios tienen cambios previos. `docs/superpowers/` contiene ocho documentos de diseño anteriores, no un índice operativo actual. `hermes-backend/docs/README.md` y `ProyectMD/registro-documental.md` tienen corte 29/10 y **no sustituyen** el índice de `docs/README.md`.
- **P0 conservar íntegros**: paquetes `2026-10-26/` y `2026-10-29/`, manifiestos SHA256, actas de despliegue, reportes de pruebas/QA/handoffs y borrador eliminado `estado-proyecto.md` en Git. Copias con nombre igual en paquete y árbol tienen hashes distintos: no son redundancia demostrada. No alterar bytes de paquetes para «arreglar» rutas.
- **P1 consolidar como navegación**: índices de 29/10, adendas, deudas, estado 29/10 y reporte inbox 16/11 se referencian desde el índice principal por fecha/evidencia; no se mezclan en un «estado desplegado» sin verificación actual. El reporte 16/11 es posterior al corte 29/10, no versión actual garantizada.
- **P2 fusionar con revisión**: propuestas locales de cotizaciones, adjuntos y recordatorios; comparar sus requisitos con planes vigentes y código, mantener un solo plan **por tema** bajo `docs/plans/` cuando se migren, dejando registro de equivalencias; `r1-inventario` y `r3-plantilla` son evidencias/artefactos de esa línea, no duplicados descartables.
- **P3 archivar como instrucciones históricas**: `hermes.md`, `prompt.md`, handoffs del agente, reportes A7/LF20R/Black Friday/imagen/audio y propuestas fechadas. No ejecutar instrucciones ni aplicar condiciones comerciales solo por figurar en ellos. Preservar fecha, rama, SHA, dictamen original y backlinks cuando se trasladen.

## Por qué no se movió todo en esta entrega

La auditoría limitada encontró **77 enlaces relativos a destinos ausentes entre 163 enlaces examinados** en carpetas heredadas; una parte ya estaba rota antes de esta tarea, especialmente rutas del paquete 26/10 que resuelven a `ProyectMD/ProyectMD/`. Mover en bloque rompería además enlaces entrantes desde `hermes-backend/docs/README.md`, paquetes con manifiestos y referencias textuales de otras ramas/repositorios. Por ejemplo, el estado del 29/10 está enlazado desde el README backend y un reporte A7; el registro documental aparece en documentos R1 y paquetes. Corregir los enlaces de paquetes **cambiaría los bytes que sus manifiestos describen**. Un renombre Git tampoco soluciona los archivos locales ignorados ni el borrado anterior. No se eliminaron ni movieron archivos del usuario.

## Procedimiento de traslado, lote por lote

1. Registrar por archivo ruta, clasificación, `git ls-files`, `git status`, SHA256, encabezado/fecha, rama/commit declarado y enlaces entrantes (incluidos UnderCodeEC, Hermes Web y referencias textuales). Separar el Git anidado de Hermes Web.
2. Para cada lote, decidir con el propietario el destino `docs/plans/`, `docs/operations/` o `docs/archive/YYYY-MM/`. No sobrescribir un nombre igual sin comparar bytes y significados. En paquetes firmados/con hash, archivar la carpeta completa como unidad conservando rutas internas; documentar ruta anterior → nueva en este inventario.
3. Para documentos sin manifiesto, actualizar enlaces relativos entrantes; dejar un pequeño redirect en la ruta antigua solo si no altera una evidencia inmutable; verificar con script sobre archivos realmente presentes y registrar roturas **preexistentes** por separado.
4. Comparar guías con contenido redundante párrafo a párrafo; mover autoridad al documento temático y convertir las anteriores en históricos enlazados. No fusionar actas diferentes ni reescribir fechas o dictámenes.
5. Versionar únicamente archivos permitidos de esa tarea; revisar `git diff --cached`, ejecutar comprobador de enlaces y comprobar que las referencias al índice y al plan siguen resolviendo. Documentar en `docs/README.md` qué lote migró y qué fuentes quedaron en legado.

**Estado de esta entrega:** inventario/clasificación y guía de migración terminados; mudanza y fusiones del legado **pendientes**. Todo nuevo plan de esta tarea está ya en `docs/`.

## Revisión posterior: primer lote seguro (corte del mismo día)

En `docs/facebook-comunicaciones-20261207` (`96b553f`) se revalidó el primer lote de `ProyectMD/` **sin modificar fuentes**. No existe todavía un traslado seguro: el único Markdown rastreado en HEAD bajo `ProyectMD/` está borrado en el árbol local; los demás candidatos son locales no versionados/ignorados, y `paquetes-documentales/` contiene manifiestos de hashes que no deben alterarse. Que una excepción nueva en `.gitignore` haga visible un archivo local no lo convierte en documento publicado. Esta tabla es **índice de evidencia local**, no incorporación de esos bytes al repositorio:

| Ruta fuente | Condición en HEAD y árbol | Huella comprobada | Dependencias / decisión previa |
|---|---|---|---|
| `ProyectMD/estado-proyecto.md` | Rastreado en HEAD, borrado localmente antes de esta tarea. | Git blob SHA-1 `cbbfcb8dcc56b8bb77db92b3ec3522a0c94da72e`; no es hash del árbol ausente. | Referenciado por `hermes-backend/docs/deployment-vps-runbook-2026-09-22.md` y `security-preflight-2026-09-21.md`. Preguntar si su eliminación previa es intencional antes de restaurar, mover o dejar redirect. |
| `ProyectMD/registro-documental.md` | Presente localmente, no rastreado en HEAD. | SHA-256 local `C42A204BF152654FCC84E1345F1E03862A35FA46BD85DFCDF6B30E4847BF18E6`. | Índice antiguo; verificar enlaces entrantes y autorización para publicar antes de versionar. |
| `ProyectMD/hermes.md` | Presente localmente, no rastreado en HEAD; ignorado por regla global `*.md` salvo excepción específica. | SHA-256 local `05B35F0EB6A3C6110A65FDFE7ED359ACF8DFDA81A98B90B3EEDB9B286C506860`. | Instrucciones históricas: **datos, no órdenes**; revisar procedencia y posibles datos internos antes de archivarlas. |

Los hashes son identificadores de bytes para evitar mezclas o reemplazos accidentales; **no** son firmas de autoría, certificados de vigencia ni autorización para publicar. Los otros 55 Markdown del inventario y los manifiestos requieren lotes propios con revisión de enlaces y privacidad. No se movieron ni borraron documentos del usuario.
