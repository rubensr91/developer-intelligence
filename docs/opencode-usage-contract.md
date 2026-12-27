# EFF.8: semántica de tokens OpenCode 2.6.6 (#214)

**Resultado: no-go para normalización del resumen de sesión.** El contrato
oficial de esta revisión describe contadores informados, pero no conserva las
pruebas necesarias para atribuir un ratio de caché #174, consumo total de tarea,
modelo histórico o factura. No se ejecutó OpenCode, no se consultó la instancia
del usuario, no se hizo inferencia ni se usaron proveedores. La evidencia es
lectura estática de código público y pruebas locales con metadatos sintéticos.

## Fuente exacta y cadena de evidencia

Release [v2.6.6](https://github.com/anomalyco/opencode/releases/tag/v2.6.6),
[referencia de etiqueta](https://api.github.com/repos/anomalyco/opencode/git/ref/tags/v2.6.6)
resuelta a `bd15a6c20e7fc1af357e209f5627f184e644c40c`. Todas las referencias
siguientes usan ese commit; no se extrapola desde `dev` o versiones posteriores.
Esto identifica el código publicado, **no** autentica ningún binario instalado.

| Fuente fijada | Evidencia y límite |
|---|---|
| [Esquema de Session.Info](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/schema/src/session.ts#L29-L55), [TokenUsage.Info](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/schema/src/token-usage.ts#L6-L18) | La sesión incluye input, output, reasoning, cache.read y cache.write, números finitos, un coste y modelo opcional. Su suma de cinco contadores tiene semántica de contador del sistema, no demuestra factura ni cobertura de solicitudes. |
| [API session.get](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/protocol/src/groups/session.ts#L49-L53), [endpoint](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/protocol/src/groups/session.ts#L278-L287), [handler](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/server/src/handlers/session.ts#L227-L235) | GET /api/session/:sessionID devuelve el resumen de sesión público, no un registro de medidores de proveedor por llamada. |
| [Conversión desde fila persistida](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/core/src/session/info.ts#L26-L43), [proyección acumulativa](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/core/src/session/projector.ts#L95-L104), [eventos de uso](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/core/src/session/projector.ts#L1168-L1183) | Contadores acumulados por sesión; eventos finalizados y algunos fallidos contribuyen. Releerlos no es otra solicitud. El resumen no suministra identidad/revisión de cada llamada ni número de contribuciones con dato ausente. |
| [AI.Usage](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/ai/src/schema/events.ts#L43-L100), [salida visible](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/ai/src/schema/events.ts#L123-L131) | El medidor AI interno diferencia entrada inclusive y entrada no cacheada, lectura, escritura y razonamiento dentro del output inclusive. Campos son opcionales; la salida visible resta razonamiento con clamp. |
| [Registro de uso de sesión](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/core/src/session/usage.ts#L25-L37), [ajuste al contexto y coste](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/core/src/session/usage.ts#L61-L84), [runner](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/core/src/session/runner/step.ts#L399-L412) | El runner registra una transformación, no copia todos los campos originales: ausentes/no finitos/negativos pueden convertirse en cero. Si el tamaño efectivo de contexto difiere de la entrada facturable, los tres componentes de entrada se ajustan y las cachés pueden redondearse. Coste se obtiene por otra vía; no se deduce de los contadores ajustados. |
| [Cambio de modelo de sesión](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/packages/core/src/session/projector.ts#L1065-L1069) | El modelo de resumen cambia independientemente de los acumulados; coincidencia de selección actual no acredita qué llamadas ni modelos históricos los produjeron. |
| [Console Inference API, misma revisión](https://github.com/anomalyco/opencode/blob/bd15a6c20e7fc1af357e209f5627f184e644c40c/services/site/src/docs/content/console/api/inference.mdx#L331-L355) | En esa API diferente, el campo de respuesta de facturación declara entrada sin caché y salida inclusive de razonamiento. No es el contrato del resumen directo de sesión, por lo que copiar esa semántica produciría doble conteo o errores de atribución. |

## Decisión por campo o propiedad

- `input`: componente informado de entrada, derivado del no cacheado pero
  susceptible de ajuste al contexto. No es evidencia exacta de input facturado.
- `output`: salida visible/no razonamiento del registro, no output inclusive.
  `reasoning` se informa aparte; sin cobertura original no reconstruimos la
  salida inclusive normalizada #80. Cero visible puede ser clamp.
- `cache.read/write`: contadores del resumen, posiblemente ajustados al tamaño
  efectivo de contexto y redondeados. No prueban lectura/escritura física
  facturada. Cero informado no distingue ausencia del medidor, ausencia real
  de caché ni error normalizado.
- `time.updated`: fecha de resumen de sesión, también puede cambiar por otros
  eventos; no acredita frescura de consumo. Hora de nuestra lectura tampoco.
- Modelo seleccionado y sesión elegida no constituyen una correlación de
  solicitud, intento, actor, modelo histórico o stream native/Go. No sumar
  fuentes ni interpretar la coincidencia del modelo como cobertura.
- Coste y ratio #174 permanecen nulos. Sin cobertura de entrada exacta ni
  prueba contrafactual no hay ahorro o factura verificables.

El observador directo existente conserva su stream compatible
`opencode-input-output`, que suma **solamente** input y salida visible
informados (no todos los tokens de entrada/salida). No cambia el esquema
del registro ni añade llamadas. La UI lo etiqueta como subtotal no total,
y el presupuesto compartido abstiene sus umbrales, incluso si hay un
límite histórico guardado. No se borra esa preferencia automáticamente;
se puede borrar mediante el control local. Un stream #80 con evidencia
normalizada explícita no se convierte en este subtotal. #208 solo mostrará
ratio de evidencia normalizada actor/stream, nunca del resumen desnudo.

## Contrato de fixture y plan

`reviewOpenCodeUsageFixture` y la CLI solo aceptan metadatos sintéticos
seleccionados (no el objeto API original, mensajes, paths o configuración).
Máximo 8 lecturas y 16 KiB en CLI, esquema cerrado y fechas UTC, pin exacto,
identidad opaca sintética, modelo elegido opcional, enteros seguros y sumas
representables. Detecta discordancia de sesión/modelo, lectura futura/caducada,
orden/repetición del timestamp de lectura, esquema ajeno o campos faltantes.
El orden y duplicación se verifican **solo sobre el fixture**, no se presume
un id de llamada real. Dos lecturas posteriores de igual resumen se cuentan
como repetición de resumen acumulativo, nunca como otra solicitud o gasto.
Solo devuelve los cinco contadores descriptivos de la última lectura admisible;
`status=abstained`, normalización, ratio, atribución, factura y ahorro nulos.
Modo de fixture explicita que no certifica el runtime.

Tras build, los comandos locales admitidos no leen red ni archivos por ruta:

```bash
node apps/api/dist/opencode-usage-contract-cli.js --probe-plan
node apps/api/dist/opencode-usage-contract-cli.js --review-fixture < fixture-sintetico.json
```

El plan es una descripción **no autorizada para ejecución**, no un adaptador.
Una etapa futura separada exigiría identidad exacta de binario con permiso, solo
workspace/servicio sintético aislado y metadatos numéricos ya saneados, distinguir
ausencia de cero original, medidor facturable de ajuste al contexto y la
disjunción/inclusión completa. Correlacionar identificadores opacos de llamada,
sesión, actor, intento, modelo y stream con revisión/deduplicación y pruebas de
pérdida, reintento, caducidad y límites. No volver a consultar sesiones reales
ni descargar prompts/mensajes/logs, credenciales u otros datos; no inferencia,
captura automática o proveedor. Mientras no haya evidencia verificable,
el resultado de decisión permanece abstención.

Los tests prueban validación y negativa sobre fixtures, no facturación real.
