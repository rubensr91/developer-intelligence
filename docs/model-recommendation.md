# Recomendación offline de modelos (fase A)

`recommendModel(input)` es una función pura, sin UI ni API pública, sin lecturas, red, inferencia, elección automática en el IDE ni activación de agentes. Es un criterio consultivo para el futuro centro de control. No conoce precios actuales ni rendimiento de ningún proveedor por defecto.

El operador proporciona:

- Clase de tarea y capacidades requeridas; estimaciones planificadas de tokens de entrada y salida (incluyen todos los tokens de salida facturables); presupuesto máximo en micro-USD de **precio de lista estimado**.
- Fecha de evaluación explícita (`asOfMs`, milisegundos Unix), edades máximas aceptables de precio y evidencia.
- Snapshot versionado en USD, fecha efectiva y catálogo de candidatos con identidad y capacidades conocidas. Solo se admite el esquema plano de texto sin caché (`flat-uncached-text`) con tasas enteras no negativas en micro-USD por millón de tokens. Los modelos con otros esquemas, tiers dinámicos, suscripciones, cachés o dimensiones de facturación no representadas se consideran incomparables.
- Evidencia observada por modelo para la misma clase de tarea y el mismo identificador de evaluación (el operador debe utilizar condiciones comparables), fecha, casos aprobados y total de casos; mínimo de muestras y tasa mínima de éxito en puntos básicos (10000 = 100%). No se deduce calidad de nombres, tamaño, precio ni popularidad.

El coste es `ceil((inputTokens × inputRate + outputTokens × outputRate) / 1000000)` calculado mediante enteros exactos; un valor fuera del rango seguro provoca abstención. Se descartan candidatos con capacidades insuficientes, calidad demostrada bajo el mínimo o coste sobre presupuesto. Si un candidato potencialmente apto tiene capacidades/evidencia/precios desconocidos, desactualizados o incomparables, se abstiene incluso si hay otro candidato apto: no se afirma que uno sea el más barato sin datos suficientes. Fechas futuras también bloquean. Entre los aptos se recomienda el menor coste redondeado, luego mayor fracción de aprobados comparada exactamente y finalmente ID por orden binario. El orden de entrada no afecta el resultado.

Resultados con motivos fijos y sin eco de entradas inválidas: `recommend` (`lowest-estimated-list-cost`) o `abstain` (por entrada inválida, snapshot desconocido/obsoleto/incomparable, candidatos inciertos o ausencia de aptos). Las decisiones de candidatos incluyen los motivos de descarte o incertidumbre. No son un benchmark certificado ni una promesa de rendimiento. Las pruebas utilizan tasas y resultados ficticios, no datos del usuario.

El precio de lista no equivale a cargo real, saldo o consumo de franquicia. `chargeMicroUsd` y `allowanceMicroUsd` son siempre `null`; no se deben rellenar mediante estimaciones. Sin evidencia real de facturación cada stream permanece desconocido. El presupuesto consultivo no reserva ni limita ejecución: `executionAuthorized` y `automaticSwitch` siempre son false.

## Uso local explícito (CLI, fase B)

Desde el repositorio compilado (`pnpm build`), la orden sin argumentos solo muestra ayuda:

```sh
node apps/api/dist/model-recommendation-cli.js
node apps/api/dist/model-recommendation-cli.js --stdin < /ruta/privada/model-candidates.json
```

La segunda lee exclusivamente stdin (máximo 64 KiB, JSON estricto de versión 1, sin claves duplicadas ni números fuera de rango). No lee tarifas externas, archivos de configuración, modelos instalados, credenciales ni prompts; no escribe archivos, cambia modelos, abre red o ejecuta inferencia. El operador elabora y conserva privadamente el catálogo y su evidencia. No utilizar datos personales, rutas o secretos como IDs. Ejemplo **ficticio**, no precios reales:

```json
{
  "schemaVersion": 1,
  "asOfMs": 1000000,
  "task": {
    "taskClass": "refactor",
    "requiredCapabilities": ["coding"],
    "estimatedInputTokens": 1000,
    "estimatedOutputTokens": 500,
    "maxListCostMicroUsd": 3000,
    "evaluationId": "offline-v1",
    "minSamples": 10,
    "minPassRateBps": 9000,
    "maxPriceAgeMs": 1000,
    "maxEvidenceAgeMs": 1000
  },
  "priceSnapshot": {
    "version": "fixture-v1",
    "effectiveAtMs": 999999,
    "currency": "USD",
    "models": [
      {
        "modelId": "fixture-a",
        "capabilities": ["coding"],
        "pricing": {
          "kind": "flat-uncached-text",
          "inputMicroUsdPerMillion": 500000,
          "outputMicroUsdPerMillion": 500000
        },
        "quality": {
          "evaluationId": "offline-v1",
          "taskClass": "refactor",
          "observedAtMs": 999999,
          "samples": 10,
          "passed": 9
        }
      }
    ]
  }
}
```

Usar fecha Unix actual explícita y actualizada para evaluar datos reales, no la fecha ficticia del ejemplo. Los datos no disponibles deben representarse con null en el snapshot, capacidades, pricing o quality correspondientes. No se derivan tasas, muestras, tokens, precios ni resultados de nombres de proveedores. Un input bien formado pero insuficiente produce `abstain` y `shortlist: []`. Con recomendación válida, el JSON devuelve la lista de elegibles ordenada por la misma regla del asesor; la primera es recommended (en el ejemplo, coste de lista estimado 750 micro-USD). No es una aprobación de compra, reserva ni adaptación automática al IDE.

La procedencia es siempre `evidence: operator-supplied-unverified`: las capacidades y resultados de pruebas son declaraciones del operador, no verificación independiente de DI. `costSemantics: estimated-list-cost-only`, `chargeEvidence: not-observed` y `allowanceEvidence: not-observed`: gasto real y allowance siguen null. No publicar el JSON de catálogo/resultado ni añadirlo a Git. Entradas malformadas, demasiado grandes o campos ajenos al esquema producen código 1 con error fijo y sin eco; un análisis válido con abstención produce código 0, pero no recomendar ni ejecutar. `executionAuthorized=false` y `automaticSwitch=false` en todos los casos.
