# EFF.2: diagnóstico offline de eficiencia de caché (#174)

`cacheEfficiency(history, {sourceKey, streamId, model?}, presence?, conflictingSourceKeys?)`
en `apps/api/src/delivery/cache-efficiency.ts` proyecta únicamente una fuente y
un stream explícitos de #80. El historial de snapshots y digests se valida con
`metricsView`; un selector de modelo opcional elige exactamente su agregado
nombrado dentro de ese stream. No suma modelos, revisiones, streams ni scopes
que puedan solaparse. Sin atribución explícita, evidencia íntegra vigente o
stream/modelo observado, devuelve `unknown`, razón y ratio nulo. La ausencia
de datos no equivale a cero. No se refresca ni se consulta ningún agente.
`asOf` es la fecha de la evidencia reconciliada, no una prueba de actividad
actual; no hay una política de caducidad por reloj extrapolada a tareas acabadas.

**Qué mide:** fracción de tokens de entrada observados servidos mediante
lectura de caché, `cacheRead / (uncachedInput + cacheRead + cacheWrite)`.
Es una proporción ponderada por tokens, **no** el porcentaje de solicitudes
que acertaron en caché, ni la ocupación actual de contexto. El adaptador #13
normaliza input no cacheado y campos separados de lectura/escritura.
Solo se calcula cuando los tres campos cubren todas las observaciones del
stream/modelo, son enteros seguros individuales y el denominador es positivo.
Si faltan filas o no puede representarse el subtotal, se preservan los campos
y sus contadores pero el ratio es nulo. Un cero observado de cache-read sobre
entrada positiva es ratio cero válido. El denominador y numerador exactos se
devuelven como cadenas decimales (BigInt), junto a puntos básicos truncados
hacia abajo (1600 = 16 %). No se redondean los conteos.
Output incluye razonamiento; ambos se presentan separados, nunca sumados.

**Qué no mide:** todos los importes de ahorro estimado permanecen nulos
(`estimatedSavingsUsd`). Precio de lectura, escritura, input, output y
tarifas/modelo/proveedor/fecha pueden cambiar; sin catálogo versionado ni
contrafactual válido no se debe inventar el ahorro, el gasto ni la factura.
La cobertura siempre es parcial/observada; ni las recomendaciones ni el
ratio prueban que se ahorraron tokens o que la tarea es más barata.

Los códigos de consejo son informativos, no controles automáticos:
`verify-observation-coverage` cuando no se puede evaluar;
`review-stable-prefix` si hay entrada no cacheada, revisar si hay prefijos
repetidos estables (no afirmar que todo ese input era cacheable);
`review-cache-write-pricing` si hay escrituras observadas, revisar el coste
y el horizonte de reuso antes de valorar su beneficio. No se lee texto,
prompts, rutas, sesiones, claves ni se añade ninguna API, permiso, cambio
de modelo, envío externo, gasto de inferencia ni parada de agente.

Fuentes técnicas: [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)
describe coincidencia de prefijos y recomienda ordenar contenido estable;
[Claude prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
distingue entrada no cacheada, lectura, escritura y tarifas. Esas semánticas
no se infieren directamente de etiquetas de proveedor: se usa la proyección
normalizada #80. El módulo sirve de base offline para una futura visualización
de eficiencia en el centro de agentes; no hay piloto ni mediciones reales
de ahorro en esta entrega.

## Visibilidad en el centro de agentes (#208)

El detalle de sesión permite elegir explícitamente un stream y su agregado
observado o un modelo nombrado. La proyección de registro existente
`projectAgentUsage` solo adjunta evidencia de caché opcional cuando el
stream de #80 está vigente y vinculado al actor exacto del intento; mantiene
fecha, cinco campos de tokens, conteos y hasta cuatro modelos nombrados
(otros grupos se cuentan como omitidos, no se suman). Las observaciones
de entrada completa en el subconjunto elegido no certifican cobertura total.
La API privada de registro conserva límites, guardas y no-store. No expone
prompts, rutas ni nuevas comunicaciones. La matemática exacta de #174 se
comparte con la vista sin convertir valores en dólares.

El observador OpenCode que solo entrega input+output **no acredita** si el
input incluye caché, ni la semántica de lectura/escritura: la interfaz deja
el desglose y ratio desconocidos; no interpreta campos opcionales sin
normalización verificada. Si faltan campos, cobertura, enlace, vigencia
de sesión o la evidencia supera 120 s, no hay ratio actual. Los fixtures
son simulación; no son mediciones de producción. Nunca se suman fuentes
o se presentan tokens de razonamiento dos veces. Los consejos sobre
prefijo, contexto irrelevante e invalidaciones son neutrales; preservan
requisitos, no compactan automáticamente ni afirman ahorro.

**#214:** [verificación exacta del contrato OpenCode 2.6.6](opencode-usage-contract.md)
confirma que su resumen de sesión transforma contadores al contexto y puede
convertir campos ausentes en cero; sigue sin acreditarse un ratio normalizado.
