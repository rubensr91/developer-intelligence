# Comparación offline de pares observados (#198, fase A)

`pairedComparison(input)` en `apps/api/src/delivery/paired-comparison.ts`
acepta JSON v1 cerrado y acotado (decodificación canónica de DI). No consulta
repositorios, modelos ni agentes. Es un contrato de **atribución explícita**
compatible con los principios de #13, #80 y evidencia #128; no convierte
por su cuenta importes estimados a cobros ni inventa eventos que faltan.
Es una base de comparación, no un adaptador o benchmark real.

- Selección: un único `streamId`, estrategia candidata (context-selective,
  cache-aware o model-advice) y dimensiones explícitas únicas. Baseline
  siempre se declara como baseline. Streams no se combinan.
- Cada par contiene dos brazos con IDs de run y misma tarea, revisión Git
  base, digests de especificación, política, criterios, entorno y ventana
  comparable. Estos digests son declaraciones del operador, no se valida la
  autenticidad ni se observa el entorno. Cada brazo declara
  `attemptCoverage` (complete/partial/unknown), aceptación
  (accepted/not-accepted/unknown) vinculada a criterios y evidencia,
  y lista de intentos explícita.
- Cada intento tiene identificador, ID de observación, inicio/fin ISO UTC,
  resultado completed/failed/rejected/cancelled/blocked/unknown, estados
  de rework y compactación observed/not-observed/unknown, referencia de
  evidencia y digest. La aceptación conocida exige referencia y digest;
  accepted exige al menos un intento completed. No equivale a aprobación
  de DI. Evidencias opacas únicas en todo el conjunto, sin contenido raw.
- Cada intento contiene exactamente las dimensiones seleccionadas. Tokens,
  input no cacheado, cache-read, cache-write, output incluyendo reasoning,
  reasoning incluido y total sin doble conteo son dimensiones separadas.
  No se reconstruye ni suma el total automáticamente. Cuando todas esas
  dimensiones se suministran completas, se comprueba la consistencia del
  total y que el reasoning incluido no supere output. attempt-wall usa ms
  y, si completo, debe coincidir con intervalo del intento. estimated-cost,
  list-price, balance-charge y allowance-consumption usan microUSD.
  **No son aditivos** y no se convierten en dinero realmente cobrado.
  Si el dato USD original no puede expresarse exactamente en microUSD,
  declarar unknown (no redondear). Las medidas observadas son cadenas
  decimales enteras no negativas hasta 24 dígitos, `observedLower`, con
  coverage complete/partial/unknown. unknown requiere valor nulo; cero
  conocido es legítimo.
- Los pares aportados no se descartan selectivamente. Un mismatch de
  binding/estrategia/stream/dimensión/criterios/duración, IDs o referencias
  de evidencia repetidos (incluido mismo digest), o intervalos que se
  solapan (política conservadora fase A, incluso entre pares), bloquea
  toda comparación. No se combinan observaciones que puedan duplicarse.
  n=0 también es not-comparable. Los campos inválidos/extra se rechazan.

## Presentación

Se devuelve conteo total de intentos observados por brazo y por resultado;
rework/compaction observados y desconocidos se separan. Una aceptación
desconocida no se convierte en cero. acceptedTaskObservations cuenta
ejecuciones de tarea aceptadas, no personas ni tareas únicas; pueden ser
réplicas de una misma tarea. comparablePairs cuenta pares con cobertura de
intentos completa, clasificación/aceptación conocida y todas las dimensiones
completas.

Cada dimensión informa sumas exactas observadas inferiores (null cuando
no hay valores conocidos) y contadores de valores ausentes. Si algún brazo
tiene cobertura incompleta, resultado/rework/compacción/aceptación
desconocido o medición incompleta en esa dimensión, delta es null. Otras
dimensiones completas pueden compararse independientemente. El delta
con signo es candidato menos baseline. El resultado nunca propone ganador
ni porcentaje de ahorro. Por tarea aceptada se calcula únicamente si las
medidas de ambos brazos son completas y el denominador de ese brazo es
positivo. El numerador incluye **todos** los intentos: incluso fallidos y
retrabajo. Si ambos denominadores positivos, también delta de tasas.

Aritmética BigInt exacta; las cantidades y fracciones se entregan como
cadenas decimales racionales (numerador/denominador sin redondear ni reducir).
No se suma dinero de otro stream o dimensión. No se asume que gastar
menos implique calidad equivalente: los counts de aceptación se muestran
por separado, incluida regresión. Comparar pares no demuestra causalidad
ni ahorro real extrapolable, y sin medición autorizada no hay piloto real.

Fixture tests incluyen pares válidos, cobertura parcial, n=0, fallo,
rework/compacción, regresión, mismatch, duplicado, solapamiento, unknown
y totales de más de Number.MAX_SAFE_INTEGER. No contiene precios reales,
prompts, datos de usuario ni llamadas de pago. Cualquier futuro piloto
supervisado necesita autorización separada y presupuesto (#85–86).

## Uso local explícito (fase B)

Desde el checkout de Developer Intelligence, con dependencias instaladas:

```bash
cd apps/api
node --import tsx src/paired-comparison-cli.ts --help
umask 077
node --import tsx src/paired-comparison-cli.ts --stdin < private-pairs.json > private-comparison.json
```

El operador construye **un único manifiesto JSON** con la selección y pares
explícitos de observaciones; cada brazo proviene de una ejecución separada
de la estrategia. No se resuelven referencias de evidencia, archivos ni
repositorios; no hay flags de archivo, red, ejecución, consulta de modelo
o exploración de un directorio. Se requiere autorización y procedencia
real de la evidencia antes de utilizar datos no sintéticos. Conservar
manifiesto, comprobantes y resultado en privado, no en Git.

Sin argumentos o con `--help` se devuelve solo una presentación sin leer
stdin. `--stdin` lee exactamente un documento UTF-8 de hasta **256 KiB,
incluyendo whitespace**; la decodificación estricta de DI rechaza claves
duplicadas, datos extra, campos desconocidos, floats y documentos
malformados. Las medidas se expresan como cadenas decimales enteras, no
como floats. Los errores devuelven un código fijo en stderr, sin input
ni stack, con código de salida 1 y stdout vacío. Para un manifiesto de
esquema válido se emite un reporte JSON canónico más LF por stdout
y salida 0, incluyendo resultados `not-comparable` u `observed-only`.
**Comprobar el campo status**, no inferir aceptación o comparabilidad
de la salida 0. El reporte agregado no incluye task IDs, observaciones,
intentos individuales o referencias/digests de evidencia. No se admiten
prompts, código, contenido del repositorio o logs raw.

Ejemplo ficticio de un par con un intento fallido incluido en baseline y
retrabajo/compactación declarados en la estrategia candidata. Los hashes
son referencias sintéticas, no evidencias reales. Este ejemplo selecciona
solo tokens totales de un stream, no presupone equivalencia monetaria:

```json
{
  "schemaVersion": 1,
  "selection": {
    "streamId": "native",
    "candidateStrategy": "context-selective",
    "dimensions": [
      {
        "id": "total-tokens",
        "unit": "tokens"
      }
    ]
  },
  "pairs": [
    {
      "pairId": "PAIR-DEMO",
      "baseline": {
        "runId": "RUN-1",
        "binding": {
          "taskId": "TASK-DEMO",
          "base": {
            "algorithm": "sha1",
            "hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
          },
          "specDigest": "0000000000000000000000000000000000000000000000000000000000000001",
          "policyDigest": "0000000000000000000000000000000000000000000000000000000000000002",
          "criteriaDigest": "0000000000000000000000000000000000000000000000000000000000000003",
          "windowDigest": "0000000000000000000000000000000000000000000000000000000000000004",
          "environmentDigest": "0000000000000000000000000000000000000000000000000000000000000005"
        },
        "streamId": "native",
        "strategy": "baseline",
        "attemptCoverage": "complete",
        "acceptance": {
          "outcome": "accepted",
          "criteriaDigest": "0000000000000000000000000000000000000000000000000000000000000003",
          "evidence": {
            "reference": "REF-GATE-1",
            "digest": "00000000000000000000000000000000000000000000000000000000000000c9"
          }
        },
        "attempts": [
          {
            "attemptId": "ATTEMPT-1",
            "observationId": "OBS-1",
            "startedAt": "2026-01-01T00:00:01.000Z",
            "finishedAt": "2026-01-01T00:00:02.000Z",
            "outcome": "completed",
            "rework": "not-observed",
            "compaction": "not-observed",
            "evidence": {
              "reference": "REF-ATTEMPT-1",
              "digest": "0000000000000000000000000000000000000000000000000000000000000065"
            },
            "measurements": [
              {
                "id": "total-tokens",
                "unit": "tokens",
                "observedLower": "300",
                "coverage": "complete"
              }
            ]
          },
          {
            "attemptId": "ATTEMPT-2",
            "observationId": "OBS-2",
            "startedAt": "2026-01-01T00:00:02.000Z",
            "finishedAt": "2026-01-01T00:00:03.000Z",
            "outcome": "failed",
            "rework": "not-observed",
            "compaction": "not-observed",
            "evidence": {
              "reference": "REF-ATTEMPT-2",
              "digest": "0000000000000000000000000000000000000000000000000000000000000066"
            },
            "measurements": [
              {
                "id": "total-tokens",
                "unit": "tokens",
                "observedLower": "100",
                "coverage": "complete"
              }
            ]
          }
        ]
      },
      "candidate": {
        "runId": "RUN-2",
        "binding": {
          "taskId": "TASK-DEMO",
          "base": {
            "algorithm": "sha1",
            "hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
          },
          "specDigest": "0000000000000000000000000000000000000000000000000000000000000001",
          "policyDigest": "0000000000000000000000000000000000000000000000000000000000000002",
          "criteriaDigest": "0000000000000000000000000000000000000000000000000000000000000003",
          "windowDigest": "0000000000000000000000000000000000000000000000000000000000000004",
          "environmentDigest": "0000000000000000000000000000000000000000000000000000000000000005"
        },
        "streamId": "native",
        "strategy": "context-selective",
        "attemptCoverage": "complete",
        "acceptance": {
          "outcome": "accepted",
          "criteriaDigest": "0000000000000000000000000000000000000000000000000000000000000003",
          "evidence": {
            "reference": "REF-GATE-2",
            "digest": "00000000000000000000000000000000000000000000000000000000000000ca"
          }
        },
        "attempts": [
          {
            "attemptId": "ATTEMPT-3",
            "observationId": "OBS-3",
            "startedAt": "2026-01-01T00:00:03.000Z",
            "finishedAt": "2026-01-01T00:00:04.000Z",
            "outcome": "completed",
            "rework": "observed",
            "compaction": "observed",
            "evidence": {
              "reference": "REF-ATTEMPT-3",
              "digest": "0000000000000000000000000000000000000000000000000000000000000067"
            },
            "measurements": [
              {
                "id": "total-tokens",
                "unit": "tokens",
                "observedLower": "200",
                "coverage": "complete"
              }
            ]
          }
        ]
      }
    }
  ]
}
```

Para ese ejemplo ficticio, los totales son 400 y 200 tokens, diferencia
candidato menos baseline −200 y racionales por tarea aceptada 400/1 y
200/1. Incluye la segunda tentativa fallida del baseline; no se elimina
su coste de trabajo para mejorar el resultado. Una aceptación no lograda
en el candidato tendría denominador cero y no se reportaría su tasa ni
la diferencia de tasas. Una falta de evidencia genera `observed-only`
con valores inferiores conocidos y delta nulo en las dimensiones afectadas;
comparar dos streams distintos o ventanas/criterios distintos produce
`not-comparable` para todo el conjunto.

Pruebas reproducibles (puros y subprocess real):

```bash
node --import tsx --test src/delivery-paired-comparison.test.ts src/paired-comparison-cli.test.ts
```

No se introduce un capturador de métricas automático, piloto real,
recomendación de ganador, facturación, gasto, ahorro causal o porcentaje
extrapolable. La aceptación y la cobertura son declaraciones de los
manifiestos, no verificación independiente de esos hechos.
