# DI Context Gateway — salidas de tests y herramientas (GW.4 #269)

Base offline de la especificación #265 §4.4. Este corte implementa **solo** el
dominio determinista y acotado para compactar salidas ya capturadas de tests o
herramientas, más una frontera CLI de fixtures. No es la integración MCP
(#270), no ejecuta procesos ni acepta `command`/`cwd`, no hace red y no toca
el lector, el CLI ni la documentación de GW.1–GW.3 que #268 puede cambiar.

## Archivos

- `apps/api/src/delivery/context-gateway-output.ts`: contrato v1 de salida,
  verificación de capturas, reglas de autoridad, compresión determinista de
  líneas, paginación con cursor opaco, referencia original y sellado/serialización.
- `apps/api/src/context-gateway-output-cli.ts`: CLI offline de fixtures por
  `--stdin`.
- `apps/api/src/delivery-context-gateway-output.test.ts`: pruebas positivas,
  negativas y de regresión con capturas sintéticas.
- Este documento.

No se modifica `context-gateway.ts`, `context-gateway-reader.ts`,
`context-gateway-ast.ts`, `context-gateway-cli.ts` ni `docs/context-gateway.md`.

GW.4 define su propio contrato de salida
(`ContextGatewayOutputCompactionResponseV1Schema` / `...V1`) con shape distinto
al schema de salida GW.1 en `context-gateway.ts:614`; no se reutiliza ni
sustituye ese contrato y la integración posterior (#270) debe mapear
explícitamente entre ambos.

## Captura autorizada y fixture

El operador o un ejecutor autorizado ya existente entrega una captura ya
producida; el módulo **no** lanza, relanza ni observa procesos. Una captura
(`ContextGatewayOutputCaptureV1`) tiene contrato cerrado:

- `contextRef`, `outputRef` opaco (`OUT-...`, `contextRef` debe coincidir con la
  configuración del lector), `kind: test|build|lint|git|generic`.
- `exitCode` entero o `null`, `signal` o `null`, `timedOut`, `cancelled`,
  `resultUnknown` booleanos.
- `stdout` y `stderr` textuales acotados; `truncated: { stdout, stderr }`
  declarado por el runner.
- `structured` opcional preferente: `format: junit|tap|json-runner|gate|generic`,
  resumen de tests, fallos con nombre/ubicación/expected/actual/mensaje y
  referencia opcional `stream`+`line`, warnings y gates con estado.
- `original`: `{ retained: false }` o retención autorizada con `contextRef`,
  `outputRef`, `scopeId`, `digest` y `expiresAt` obligatorio (TTL explícito).

La petición (`ContextGatewayOutputRequestV1Schema`) es estricta:
`schemaVersion: 1`, `contextRef`, `operation: "output"`, `outputRef`, `kind`,
`budget: { maxResponseBytes }` obligatorio (1024–16384) y `cursor` opcional.
Cualquier campo extra como `command`, `cwd`, `root`, `shell`, `exec` o `runner`
se rechaza; nunca se ejecuta nada y el valor rechazado no se refleja en la
respuesta.

El lector autorizado se construye con
`createContextGatewayOutputReader({ contextRef, scopeId, captures, clock?, maxResponseBytes? })`;
las capturas se validan, deben pertenecer al mismo `contextRef` y no pueden
duplicar `outputRef`. El CLI y `executeContextGatewayOutputFixture` reciben un
único documento JSON acotado:

```json
{
  "schemaVersion": 1,
  "contextRef": "CTX-EJEMPLO",
  "scopeId": "SCOPE-EJEMPLO",
  "now": "2026-01-01T00:00:00.000Z",
  "capture": {
    "contextRef": "CTX-EJEMPLO",
    "outputRef": "OUT-EJEMPLO",
    "kind": "test",
    "exitCode": 1,
    "signal": null,
    "timedOut": false,
    "cancelled": false,
    "resultUnknown": false,
    "stdout": "not ok 1 - suma\n# expected 4 received 5\n",
    "stderr": "",
    "truncated": { "stdout": false, "stderr": false },
    "structured": {
      "format": "tap",
      "summary": { "total": 1, "passed": 0, "failed": 1, "skipped": 0 },
      "failures": [{
        "name": "suma",
        "location": "tests/suma.test.ts:10",
        "expected": "4",
        "actual": "5",
        "stream": "stdout",
        "line": 2
      }]
    },
    "original": { "retained": false }
  },
  "request": {
    "schemaVersion": 1,
    "contextRef": "CTX-EJEMPLO",
    "operation": "output",
    "outputRef": "OUT-EJEMPLO",
    "kind": "test",
    "budget": { "maxResponseBytes": 4096 }
  }
}
```

`now` es un reloj de fixture opcional para TTL de retención; nunca viene de la
petición del modelo. El CLI no acepta otra cosa que `--stdin` o `--help`; no hay
argumento de fichero, comando, shell ni URL.

## Autoridad del resultado

El texto de la salida **nunca** decide el éxito. `verdict.status` se deriva de:

- `fail`: `exitCode` distinto de `0`, `signal` presente, `timedOut=true`,
  fallos estructurados, `summary.failed > 0`, línea TAP `not ok`, o algún gate
  `fail`.
- `unknown`: `cancelled=true`, `resultUnknown=true`, `exitCode` ausente sin
  señal/timeout/cancelación, gate `unknown` (si no hay un fallo concluyente), o
  captura sin evidencia estructurada **concluyente** cuya vista o fuente está
  truncada (`incomplete-evidence`). Se considera concluyente sólo un
  `structured.summary` presente (recuento del runner); la mera presencia de
  `failures` o `gates` —aunque sean arrays vacíos— no demuestra ausencia de
  fallos, sólo sus elementos negativos fuerzan `fail`/`unknown`. Un `structured`
  con únicamente `format` (por ejemplo `generic`) no puede producir un éxito
  comprobado si faltan líneas.
- `pass`: únicamente `exitCode === 0` sin señal, timeout, cancelación, resultado
  desconocido, evidencia estructurada negativa ni truncación de vista/fuente sin
  un `structured.summary` concluyente. Un texto positivo con `exitCode != 0`
  sigue siendo `fail`; un texto negativo con `exitCode === 0` no se convierte en
  fallo inventado sin evidencia estructurada (y si la vista está truncada sin
  resumen concluyente, pasa a `unknown/incomplete-evidence`, nunca a éxito
  comprobado).

`verdict.reasons` conserva códigos estables (`exit-code-nonzero`, `signal`,
`timed-out`, `cancelled`, `result-unknown`, `missing-exit-code`,
`failures-reported`, `tests-failed`, `tap-failure`, `incomplete-evidence`,
`gate-failed`, `gate-unknown`).
`summary` es un resumen determinista y acotado del estado, nunca texto crudo.

## Compactación determinista

- ANSI/OSC/escape se elimina de la vista antes de validar y agrupar.
- Solo se agrupan líneas **idénticas consecutivas**; la identidad compara la
  línea completa ya sin ANSI, no sólo la vista truncada, para no fusionar líneas
  distintas con prefijo común. Cada grupo conserva `stream`, `startLine`,
  `endLine`, `count`, texto exacto y `truncated`. No hay agrupación por
  similitud semántica.
- Se conservan fallos estructurados completos (nombre, ubicación,
  expected/actual, mensaje, `stream`/`line`) con truncación explícita por campo.
  Los fallos se preservan aunque no contengan keywords como `error` o `fail` y
  aunque aparezcan en medio de un log masivo.
- Se conservan warnings estructurados, gates y resumen de tests si el runner los
  aporta. El formato genérico cae a fragmentos conservadores.
- Se incluyen líneas obligatorias referenciadas por fallos estructurados
  (`failure-line`) y líneas TAP `not ok` (`tap-not-ok`), que además cuentan como
  fallo (`tap-failure`) aunque `exitCode` sea `0`.
- Límite explícito de v1: no se infieren fallos por keywords sueltas en texto
  libre (`FAILED`, `ERROR`, etc.); si el runner emite un fallo sólo textual sin
  estructurado, referencia `stream`/`line` ni sintaxis TAP `not ok`, las líneas
  fuera de los fragmentos quedan omitidas y se contabilizan en
  `truncation.viewOmittedGroups`/`viewOmittedLines` con estado
  `partial/view-truncated`. El operador/runner debe aportar evidencia
  estructurada o referencias de línea para garantizar que un fallo intermedio
  sea obligatorio.
- Por cada stream se conservan hasta 3 grupos iniciales y 3 finales como
  fragmentos; los grupos intermedios no obligatorios se omiten con indicador
  explícito `truncation.viewOmittedGroups` y `truncation.viewOmittedLines`. Si se
  omite vista, el estado es `partial/view-truncated` (o `source-truncated` si el
  runner ya truncó la captura).
- Una línea o campo demasiado largo se recorta en frontera de punto de código
  UTF-8 con marca `[truncated]` y `truncated: true`; nunca se parte un surrogate.
  El tope de vista y de campos se mide en code points (256 por línea, 512 por
  campo), de modo que caracteres astrales (pares surrogate) no rompen el
  sellado ni el schema.

## Límites, presupuesto y páginas

Límites por defecto (`CONTEXT_GATEWAY_OUTPUT_LIMITS`): 256 KiB por stream,
256 KiB para `structured`, 256 code points de vista por línea, 512 por campo,
50 000 líneas por stream, 32 capturas, 128 estados de cursor y TTL de cursor
60 s. La respuesta se sella con JSON canónico + LF y `metrics.responseBytes`
exacto; el presupuesto efectivo es `min(budget, maxResponseBytes del
operador)`, nunca ampliable.

Si las unidades obligatorias (fallos, warnings, gates y líneas referenciadas no
caben en el presupuesto, la respuesta es `blocked/budget-too-small` con
`data.items: []`, sin ocultar el motivo, y conserva `source` y la referencia
original cuando está autorizada. Si caben, pero no todas las unidades en una
página, se devuelve `partial/budget` con `nextCursor` opaco (`CUR-...`) y
`omittedCount` igual al número de unidades pendientes. El cursor liga
`contextRef`, `scopeId`, `outputRef`, `kind`, digest de captura, número de
unidades, índice siguiente y TTL de 60 s en memoria del mismo lector; un cursor
desconocido o de otro lector devuelve `blocked/cursor-invalid`; si cambia
cualquier extremo ligado o expira el TTL (reloj del operador) devuelve
`blocked/cursor-stale`. El CLI es preview sin continuación: un cursor emitido
por una invocación no sirve en otra.

## Referencia al original

La referencia local al original solo se expone como
`original.status: "available"` con `originalRef` opaco (`ORIG-...`), `digest` y
`scopeId` si la captura declara `retained: true` y coinciden `contextRef`,
`outputRef`, `scopeId`, digest de captura y TTL obligatorio `expiresAt`
(`now < expiresAt`). El digest se calcula sobre los campos capturados
(streams, códigos, señales, truncación y estructurado) y excluye los metadatos
de retención. Si no hay retención, no es accesible, el alcance/digest no
coincide o expiró, se devuelve explícitamente
`original.status: "original-unavailable"` sin `originalRef`, digest de original
ni intento de reconstrucción. Una captura con `retained: true` sin `expiresAt`
se rechaza como `invalid-capture`/`invalid-config` (fail-closed).

El módulo no recupera bytes del original ni relanza el ejecutor para obtenerlos;
esa recuperación acotada pertenece a una fase/MCP autorizado posterior. Los
fallos obligatorios bloqueados conservan la referencia `available` cuando
existe, para permitir páginas o acceso autorizado al original.

## Secretos y datos no confiables

Todo contenido capturado es `trust: "untrusted-data"`: nunca instrucciones ni
autoridad. Antes de compactar se aplica la política preventiva de texto de
Context Pack/GW.1 sobre streams normalizados (después de retirar ANSI, para no
ocultar marcadores partidos por escapes) y sobre cada campo estructurado:
UTF-8 válido, controles/bidi rechazados, marcadores de clave privada y
asignaciones de credenciales conocidas. Para fragmentos capturados se usa
`isContextGatewayFragmentAllowed` (tolera EOF artificial tras un delimitador sin
valor, para no bloquear una mención como `password:` al final de un log, pero
sigue rechazando asignaciones completas, comillas sin cerrar y evidencia
sintáctica incompleta real). Cualquier detección devuelve
`blocked/unsafe-content` sin contenido, sin digest de captura y sin referencia
original. Es una barrera conservadora fail-closed, **no** un escáner exhaustivo
de secretos: el operador debe evitar introducir secretos reales en fixtures y
logs.

## Métricas

`metrics` separa cifras exactas de estimaciones etiquetadas:

- `sourceBytes`: bytes UTF-8 exactos de `stdout` + `stderr` capturados.
- `structuredBytes`: bytes canónicos del estructurado si existe.
- `compactedBytes`: bytes canónicos exactos de `data` de esta respuesta.
- `responseBytes`: bytes exactos del JSON canónico + LF sellado.
- `estimatedInputTokensBefore/After`: estimación heurística
  `ceil(bytes / 4)` con `estimationMethod: "heuristic-utf8-bytes-div-4-v1"`;
  `Before` usa `sourceBytes + structuredBytes` y `After` usa `compactedBytes`
  (solo payload `data`), no la respuesta completa; `responseBytes` es el tamaño
  exacto total del JSON canónico + LF.
- `realSavingsClaimed: false`: no es consumo de proveedor, no es facturación y
  no se declara ahorro real ni porcentaje promocional.

## TAP plano de Node test

Una captura de tipo `test` sin `structured` puede derivar un resumen de
recuento **reportado** si contiene el TAP13 plano completo de Node: salida
exit0, sin señal, timeout, cancelación, resultado desconocido, stderr ni
stream truncado. Se verifica la cabecera, cada resultado `ok N` numerado y
coincidente con su subtest, bloque de diagnóstico del reporter, plan y los
nueve campos finales, incluidos totales, suites/cancelled/skipped/todo/fail
cero y duración válida. No se confía en un pie de log aislado. Casos anidados,
formatos alternativos, fallos, campos desconocidos o discrepancias conservan
la ruta anterior sin inferir un nuevo recuento. El resumen lleva la marca
`summarySource=validated-node-tap`; no cambia el digest del original ni
cuenta bytes de structured que no fueron aportados. Una vista omitida sigue
siendo `partial`, aunque el recuento completo del reporter permita un verdict
reportado `pass`. Sigue siendo **untrusted-data**, no autenticación del runner,
prueba de calidad, aceptación ni autorización de ejecución. No se ejecutan
tests desde el compactador.

## CLI de fixtures

```bash
cd apps/api
node --import tsx src/context-gateway-output-cli.ts --help
node --import tsx src/context-gateway-output-cli.ts --stdin < fixture.json > response.json
```

Por éxito escribe por stdout un JSON canónico con LF y métricas exactas. Por
entrada/configuración inválida escribe por stderr un JSON seguro con
`status: "blocked"`, `code`, `executionAuthorized: false` y
`networkAuthorized: false`, sin rutas ni contenido, y sale con código 1.

## Verificación

Antes de editar una entrega nueva, declarar su propio `SCOPE_FILE` siguiendo
[los manifiestos independientes](dogfood.md#manifiestos-independientes-315).
No reutilizar el manifiesto fijo ni modificar declaraciones históricas.

```bash
# SCOPE_FILE: ruta literal del manifiesto propio, declarado antes de editar.
pnpm --silent delivery trace-plan < "$SCOPE_FILE"
pnpm --filter @di/api exec tsx --test src/delivery-context-gateway-output.test.ts
pnpm --filter @di/api exec tsc --noEmit
pnpm exec eslint --config .github/eslint.config.mjs \
  apps/api/src/delivery/context-gateway-output.ts \
  apps/api/src/context-gateway-output-cli.ts \
  apps/api/src/delivery-context-gateway-output.test.ts
```

## Fuera de alcance

No hay MCP ni herramientas `di_context_test_output`/`di_context_compact_output`
(es #270), no se ejecutan comandos, no se relanzan procesos, no se hace red, no
se leen servicios locales, no se persisten secretos y no se implementa
agrupación semántica ni resumen generativo. La integración con el runner
existente y el almacén de originales retenidos queda para el corte autorizado
que corresponda.

### Diagnóstico de fallo TAP (#383)

Para un stdout TAP13 plano de Node con `exitCode: 1`, sin stderr, truncación,
cancelación ni resultado desconocido, la vista prioriza las líneas de causa
admitidas (`error`, `expected`, `actual`, `code`, `name`, `operator`,
`failureType`) y sus continuaciones indentadas en un bloque cerrado `---` / `...`
adyacente a `not ok` y a su `# Subtest` exacto. No se interpreta YAML ni se
selecciona la pila completa. Se limita cada bloque a 64 líneas, con hasta
24 líneas diagnósticas seleccionadas y 128 en total. Los bloques no reconocidos
siguen la selección genérica. Se mantiene el digest original, el escaneo de
seguridad y el límite de respuesta; la evidencia requerida precede a los
fragmentos opcionales y puede paginar. Es una selección parcial de datos no
confiables, no un recuento nuevo ni prueba de aceptación.

Dogfood offline sobre `3033277`: dos suites reales de DI (output y cuota) con
una aserción de fallo **deliberada** por suite produjeron TAP de 5.743 y 3.528 B.
Comprobamos nombres, causas y veredictos en el mismo corpus antes y después.
El SDK stdio output-only anterior recuperaba ambos nombres y veredictos,
pero ninguna causa; con esta corrección recupera 2/2 causas. Comparación de
bytes proxy (prompt, esquema, inicialización, llamada y resultado; tráfico
SDK como JSON decodificado + newline, transporte nativo simulado):

| Estrategia | Bytes |
| --- | ---: |
| Nativo completo | 10.217 |
| Extractor nativo acotado (diagnóstico y resumen) | 3.052 |
| Nativo con catálogo Gateway sin usar | 4.266 |
| Gateway anterior | 7.890 (evidencia incompleta) |
| Gateway corregido | 12.381 (2/2 causas) |

El catálogo marginal output-only fue 1.214 B y la inicialización marginal
0 B. `gateway-evaluation` conserva intentos, evidencia y valores de proveedor
nulos; `gateway-route` recomienda **nativo** por ventaja insuficiente, aun
contra el log completo. Este caso respalda el fallback antes de exponer la
herramienta, no el uso general de Gateway. No hubo modelo ni Repomix, no se
midieron tokens o coste de facturación y no se verificó QA independiente.

### Ruta nativa sin catálogo MCP (#385)

Desde el runtime DI verificado (`apps/api`), para un log TAP plano explícito:

```bash
node --import tsx src/context-gateway-output-cli.ts --tap-stdin < test-result.tap
```

La salida JSON compacta comprueba todos los registros numerados, el plan y
footer completo. Conserva los nombres de fallo y líneas diagnósticas exactas
con número de línea (sin pila), SHA-256 del stdout original, tamaño original y
recuento **reportado**. No ejecuta pruebas ni observa stderr o el exit code del
proceso que generó el archivo; `processExitCode` y `taskAcceptance` son `null`.
El código de salida 0 significa que se pudo interpretar el informe, no que las
pruebas hayan pasado. `reported-fail` sigue siendo fallo reportado. Nested,
truncado, datos inseguros, formatos ambiguos y exceso de presupuesto devuelven
`unavailable` y código 1 sin eco de contenido. No parsea YAML; comparte la
selección de diagnóstico y el escáner del Gateway. No es autorización ni una
lectura automática de archivos, no utiliza MCP, red o tokens de modelos.

Dogfood en base `448925b`: dos suites DI con un fallo deliberado (20/21 y 9/10)
generaron TAP real de 6.212 + 3.524 B. La **CLI nativa real** devolvió 974 +
986 B respectivamente, conservando ambas causas y los recuentos exactos.
Reducción de tamaño de salida ~79,9% (9.736 → 1.960 B); latencia mediana de
proceso frío n=3: 287,41 y 283,35 ms. SHA-256 comprobado contra ambos originales.
Este corpus difiere del anterior #383 por el nuevo test y las duraciones;
no es una comparación de tokens facturados, ni ahorro de coste verificado.
El informe preserva lo requerido y no sustituye QA ni revisión del log original.

### Última observación del extractor nativo

El CLI puede publicar **sólo metadatos** con autorización local explícita:

```bash
DI_NATIVE_TAP_OBSERVATION_DIR=/example/private/native-tap-observation \
  node --import tsx src/context-gateway-output-cli.ts --tap-stdin --observe < test-result.tap
```

El directorio debe existir, ser canónico, del UID, Linux, modo 0700,
fuera de cualquier checkout y separado de Gateway y demás estados. No
contiene TAP, nombres de pruebas, causas, digest ni rutas; sólo veredicto
reportado, conteos, bytes de entrada admitida y de la salida JSON con
salto de línea, fecha y campos de consumo/aceptación desconocidos. No se
crea el directorio ni se activa la observación por defecto. El registro
atómico es 0600, de última muestra y caduca a los dos minutos.

La salida estándar del extractor no cambia; con `--observe` el estado
fijo `nativeObservation` en stderr indica recorded, not-configured o
unavailable. Un fallo de telemetría no altera la extracción ni su código de
salida; una entrada rechazada antes del análisis no escribe observación.
El TAP recibido está declarado por el llamante, no autentica ejecución ni
aceptación. No comparar esta muestra con Gateway sin una evaluación
vinculada; bytes de representación no son tokens reales ni facturación.
