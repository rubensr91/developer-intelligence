# CLI manual de entregas (A2.3)

La fase A del dominio de entrega es local, manual y agnóstica del IDE.
No inicia OpenCode/Codex ni ningún motor, modelo o shell; no consume APIs, no
hace peticiones de red, no toca Git ni aprueba QA/auditoría/merge. Registra
decisiones, límites, intentos, recibos reportados y la transición hasta
`validation_pending`. B1 debe aportar la matriz y evidencia independiente;
la CLI no verifica el candidato ni la realidad de un supervisor a nivel OS.
El operador registra hechos comprobados por sí mismo en canal local privado.

```bash
pnpm --silent delivery
```

Sin argumentos, `--help` o `preview` imprime ayuda y no abre el almacén. Las
mutaciones exigen `--execute` y las decisiones/operaciones el digest de
plan explícito `--confirm`. La aprobación está en un registro separado;
importar un recibo, reiniciar o pedir estado no ejecuta nada. La salida
de estado es JSON mínimo, sin documentos, comandos, rutas o credenciales.
`export-plan` escribe el plan aprobado completo (privado) a stdout solo a
petición; no enviarlo a un servicio no autorizado. En estado/lectura se usa
el lock breve de A1.4 para no leer una escritura en curso.

## Primer ejercicio descartable (sin motor, sin coste)

Desde la raíz del repo con dependencias instaladas (Node 22/24/26). El
siguiente ejemplo genera únicamente datos ficticios. El perfil frontend o
backend permite probar el mismo contrato. No confundir los hashes ficticios
con revisiones Git materializadas o pruebas reales.

```bash
umask 077
DEMO="$(mktemp -d)"
install -d -m 700 "$DEMO/data" "$DEMO/authority"
export DI_DELIVERY_DATA_DIR="$(realpath "$DEMO/data")"
export DI_DELIVERY_AUTHORITY_DIR="$(realpath "$DEMO/authority")"
pnpm --silent delivery fixture --profile frontend > "$DEMO/fixture.json"
node - "$DEMO" <<'NODE'
const fs = require('node:fs'); const p = process.argv[2];
const f = JSON.parse(fs.readFileSync(p+'/fixture.json','utf8'));
fs.writeFileSync(p+'/authority/catalog.json', JSON.stringify(f.catalog,null,2), {mode:0o600});
fs.writeFileSync(p+'/authority/roster.json', JSON.stringify(f.roster,null,2), {mode:0o600});
fs.writeFileSync(p+'/plan.json', JSON.stringify(f.draftPlan,null,2), {mode:0o600});
NODE
TASK="$(node -p "require('$DEMO/plan.json').plan.taskId")"
PLAN="$(node -p "require('$DEMO/plan.json').plan.planDigest")"
pnpm --silent delivery validate-plan < "$DEMO/plan.json"
```

Revisar el borrador privado (por ejemplo `less "$DEMO/plan.json"`). Solo
si se está de acuerdo con ese contenido:

```bash
pnpm --silent delivery import-plan --execute < "$DEMO/plan.json"
pnpm --silent delivery init --task "$TASK" --plan "$PLAN" --execute
pnpm --silent delivery approve-plan --task "$TASK" --plan "$PLAN" --actor ACTOR-3 --confirm "$PLAN" --execute
pnpm --silent delivery export-plan --task "$TASK" --plan "$PLAN" > "$DEMO/approved-plan.json"
pnpm --silent delivery reserve-attempt --task "$TASK" --actor ACTOR-3 --implementer ACTOR-0 --run RUN-DEMO-1 --requests 0 --tokens 0 --cost-microusd 0 --wall-ms 60000 --confirm "$PLAN" --execute
pnpm --silent delivery record-dispatch --task "$TASK" --actor ACTOR-3 --confirm "$PLAN" --execute
```

El último comando registra **solo** el despacho manual ficticio del
ejercicio. No arrancar un agente. Desde un acto de reserva real, si no se
puede confirmar qué ocurrió a continuación, mantener reserva y registrar
unknown; nunca relanzar al ver un journal incompleto.

Para el recibo de ejemplo (solo ficticio):

```bash
node - "$DEMO" <<'NODE'
const fs = require('node:fs'); const p = process.argv[2];
const plan = JSON.parse(fs.readFileSync(p+'/plan.json','utf8')).plan;
const now = new Date().toISOString();
const receipt = {schemaVersion:1, taskId:plan.taskId, projectId:plan.projectId,
  runId:'RUN-DEMO-1', attempt:1, specDigest:plan.specDigest, planDigest:plan.planDigest,
  policyDigest:plan.policy.digest, base:plan.base, candidate:{algorithm:'sha1',hash:'b'.repeat(40)},
  adapterId:'ADAPTER-MANUAL', adapterVersion:'1.0.0', profileId:plan.profileId,
  startedAt:now, finishedAt:now, status:'completed', evidenceIds:[], metricsRefs:[]};
fs.writeFileSync(p+'/receipt.json',JSON.stringify(receipt),{mode:0o600});
NODE
pnpm --silent delivery import-receipt --execute < "$DEMO/receipt.json"
pnpm --silent delivery status --task "$TASK"
pnpm --silent delivery record-receipt --task "$TASK" --actor ACTOR-3 --run RUN-DEMO-1 --confirm "$PLAN" --execute
MANIFEST="$(node -p "'4'.repeat(64)")"
pnpm --silent delivery record-candidate --task "$TASK" --actor ACTOR-4 --manifest-digest "$MANIFEST" --termination-ref REF-FIXTURE-STOP --settlement-ref REF-FIXTURE-SETTLE --requests 0 --tokens 0 --cost-microusd 0 --wall-ms 1000 --confirm "$PLAN" --execute
pnpm --silent delivery status --task "$TASK"
```

El estado esperado es `validation_pending`, una tentativa, reserva activa
nula y **no** QA pasado ni entrega aprobada. Los valores de presupuesto,
tiempo, candidato, manifest y pruebas de parada son exclusivamente
sintéticos de este ejercicio; no sirven para registrar un proceso real.
Para cancelar otro ejercicio tras reserva, usar `request-cancel`; solo
`confirm-stop` con hechos comprobados, o `mark-unknown` y
`reconcile-unknown` tras confirmar terminación y saldo, permiten cerrar
la reserva. Consultar ayuda para argumentos. Si el lease vence, no se
libera automáticamente. Para revocar aprobación:
`delivery revoke-plan --task "$TASK" --plan "$PLAN" --actor ACTOR-3 --confirm "$PLAN" --execute`.

## Configuración privada y seguridad

Directorios absolutos canónicos, POSIX 0700, disjuntos, propiedad del operador
fuera de cualquier checkout; catálogo/roster fijos `catalog.json` y
`roster.json` en la raíz de autoridad, regulares 0600, sin enlaces.
`DI_DELIVERY_PROJECT_ROOT` opcional para comprobar también el checkout
autorizado distinto de DI. No guardar en Git ni compartir el root de autoridad.
La CLI no ofrece edición de esos archivos ni carga paths desde documentos.
Si cambia el catálogo/roster/policy, es necesario aprobar otro plan y retener
el historial/trusted snapshots anteriores para reconciliar (no sobrescribir
registros de autoridad). No heredar credenciales del motor.

La CLI no certifica que un actor/fixture, dato de saldo, manifest o referencia
de parada sea real; asume operador confiable y control exclusivo de roots.
No es un sandbox ni un tope de facturación externa. La cobertura de métricas
observadas y los límites preasignados no equivalen a coste facturado. En caso
de fallo/lock abandonado consultar el [modelo de almacenamiento](delivery-contracts.md)
antes de actuar. Nunca borrar ledger/decisiones para desbloquear.

Pruebas: `pnpm --filter @di/api test` (o desde apps/api,
`node --import tsx --test src/delivery-cli.test.ts`). Los flujos FE/BE y
cancelación se prueban con el entry point de usuario y archivos ficticios.

## Informe y benchmark offline (B2.3)

```bash
pnpm --silent delivery report --task TASK-FE-01
pnpm --silent delivery benchmark-fixture
```

`report` lee el plan y ledger locales protegidos; muestra intentos,
resultado del implementador, aceptación humana separada, recursos
liquidados y retenidos, estado de QA/audit y coverage esperado.
Sin reconstruir pruebas independientes no dice que los gates pasaron:
not-run, unknown o not-reconstructed según estado. No verifica ni
ejecuta, no añade registros. El módulo local de informe también admite
corroboraciones B1 directamente (no desde JSON) y compara los digests
de la vista reconstruida con las evaluaciones registradas.

Opcionalmente, proporcionar una exportación local explícita de
observaciones (máximo 256 KiB, JSON estricto):
```bash
pnpm --silent delivery report --task TASK-FE-01 --observations stdin < observations.json
```
Forma v1 (vacío significa sin observaciones, no cero):
```json
{"schemaVersion":1,"metricSnapshots":[],"metricPresence":[],"conflictingSourceKeys":[],"intervals":[]}
```
Usa snapshots B2.1, no logs del IDE. Por intervalo:
`{"kind":"human"|"active"|"ci-wait"|"review"|"rework"|"runner-active","start":"...Z","end":"...Z","proofRef":"REF-..." }`
(en JSON real, elegir un kind, ISO UTC con milisegundos). Estos intervalos
son reportados y pueden ser parciales; se acotan al intervalo de tarea.
La unión temporal por dimensión evita sumar intervalos solapados o repetidos.
`ciWaitKnownUnionMs`, `reviewKnownUnionMs`, `reworkKnownUnionMs` y
`runnerActiveKnownUnionMs` son tiempos declarados parciales, no totales
verificados. Sin intervalos, cada campo es null. La unión de actividad de
runner mide cobertura temporal, no suma de minutos de runners paralelos;
`runnerBilledMs` queda null y no se infiere facturación. Las categorías
pueden solaparse y `crossCategoryTotalMs` es null. Tampoco se confunde wall
de reserva con wall de tarea o aceptación humana.
`attemptSummary` cuenta intentos observados en el ledger y los adicionales
al primero; no los clasifica como reintentos (`retryCount` es null).
Solo muestra streams explícitamente vinculados a la tarea y proyecto.
No suma costes estimados, cargos, allowance ni streams solapados.
Sin liquidación o con reservas sin resolver, no hay total completo.

`benchmark-fixture` no necesita roots ni configuración. Muestra una
declaración previa con 2 perfiles × 2 brazos (single/multi) y orden
contrabalanceado FE single→multi, BE multi→single, identificadores
de base/oracle/config comunes dentro de cada par. Las cuatro filas son
**datos ficticios preescritos para probar el cálculo**, no resultado de
ejecutar agentes. La aceptación fixture es distinta de resultado técnico
y nunca equivale a aprobación humana. El coste fixture por aceptado
conserva coste de fallos/cancelaciones; denominador explícito, nulo si
falta un par comparable, coste o aceptado. La cobertura incompleta se
mantiene visible aunque la comparación del diseño sea válida.
No se calcula productividad real ni ganancias de IA.

Antes de un piloto real: predeclarar tareas, bases, oracles, configuración,
orden, coste/stream, medición humana y aceptación independiente; comprobar
todos los controles C/D y presupuesto específico. Registrar también
fallos, cancelaciones y desconocidos. Las fixtures B1 ejecutan QA real
sobre código ficticio, no constituyen comparación de modelos. Estado:
A/B offline disponible; piloto real no ejecutado.

## Estado C/D
`pnpm --silent delivery pilot-preparation` muestra el checklist
condicional no-go: modelos, tarifas y presupuesto sin seleccionar,
cuatro rondas ficticias previstas, controles pendientes. No abre
un cliente, no reserva recursos, no ejecuta ni autoriza un piloto.
[Protocolo y límites C/D](delivery-pilot-readiness.md).

## Metadatos de tiempos CI (#311)

`pnpm --silent delivery ci-timing < jobs.json` proyecta únicamente metadatos
explícitos de un run y un intento, sin leer logs, conectarse a GitHub ni
guardar archivos. La entrada es una declaración no verificada:

```json
{"schemaVersion":1,"runId":1,"runAttempt":1,
 "link":{"issue":null,"pr":null,"headSha":null},"inventoryCoverage":"partial",
 "jobs":[{"jobId":2,"runAttempt":1,"status":"completed","conclusion":"success",
          "createdAt":"2026-01-01T10:00:00.000Z",
          "startedAt":"2026-01-01T10:00:01.000Z",
          "completedAt":"2026-01-01T10:01:01.000Z"}],"billing":null}
```

Los tiempos son UTC con milisegundos. La vinculación issue/PR/SHA y la
cobertura son declaradas por el operador, no verificadas por la herramienta.
Un identificador de job repetido con datos idénticos cuenta una sola vez;
versiones contradictorias, intentos mezclados y cronología inválida fallan.
La salida separa suma de esperas por job, suma de duraciones de jobs y unión
temporal de jobs paralelos. La ventana entre primer `createdAt` y último
`completedAt` no es necesariamente duración del workflow completo. La
duración de un job no mide CPU activa ni minutos facturados.

Con inventario parcial, fechas ausentes o jobs en curso se conserva el
subtotal conocido y el número de valores faltantes, pero no se presenta
un total completo ni una ventana completa. Cero observado no es dato ausente.
La facturación permanece null salvo una declaración explícita separada
`{"billedMs":120000,"proofRef":"REF-..."}`; se marca como reportada, no
verificada ni convertida a cargo. No sumar facturación y duraciones como
si fueran métricas equivalentes.

### Preflight de integración (solo observación, #337)

```bash
pnpm --silent delivery merge-readiness --checkout /ruta/checkout-materializado < integration-observations.json
```

La entrada JSON explícita (schemaVersion 1) contiene `first` y `last`: dos
observaciones del proveedor obtenidas antes y después de consultar la CI, con
`repositoryId`, `headRepositoryId`, `pr`, `baseRef` (`develop`), `develop`
(SHA real de develop, consultado separadamente de la PR), `prBase`, `head`,
`candidate` (commit materializado de merge, no el head), `at` UTC ISO con
milisegundos, `state` (`open`/`closed`), `draft`, `mergeable` (boolean/null) y
`reviews` (`clear`/`blocked`/`unknown`). No sustituir un dato desconocido por
una confirmación. Ambas observaciones deben ser recientes (120 s), coherentes
y del mismo repositorio/PR. Si develop avanzó, el resultado es `stale-base`
aunque la CI histórica fuera verde; no reejecuta tests ni modifica Git.

`run` contiene `repositoryId`, `pr`, `id`, `attempt`, `base`, `head`,
`candidate`, `manifestDigest` del self-check de CI (null si ausente), `status`
(`pending`/`completed`), `conclusion` (`success`/`failure`/`cancelled`/
`timed-out`/`unknown`/null), `inventoryComplete` y hasta tres `jobs` distintos.
Cada job incluye `runtime`, `profile` (`full`/`context`/`compatibility`/`quota`/`cli`/`application`),
`runAttempt`, `conclusion`, `artifact` (nombre exacto `di-dogfood-RUNTIME-CANDIDATE`
y boolean `expired`, o null), y `steps` con resultados `pass`, `fail`,
`not-run` o `unknown` para **secrets, scope, lint, test, build, postgres,
smoke, browser, profile, profileContract, context, quota, cli, application, trace, artifact**. Los
perfiles se recalculan a partir del manifiesto Git materializado mediante el
selector de CI instalado: los runtimes secundarios solo necesitan las gates
que realmente exige ese perfil, incluyendo las suites específicas de contexto
y cuotas. `quota` y `cli` exigen también secretos, scope, lint y trace;
una evidencia v1 sin el campo específico se interpreta como not-run, no aprobado.
`cli` ejecuta la suite y el empaquetado temporal completos del CLI en los
runtimes secundarios, sólo para los paths M existentes admitidos por el selector. El perfil
`application` exige la gate `Application compatibility tests` (campo `application`),
que ejecuta toda la suite API, CLI test/pack o web typecheck según los límites
de código afectados, además de build/smoke y evidencia; el primario sigue full.
Los pushes no cambian.
No se vuelve a crear un perfil diferente ni a exigir suites innecesarias.

Si el manifiesto modifica `packages/di-cli/**`, `package.json` raíz o
`.github/workflows/cli-compatibility.yml`, también se exige `cliRun` incluso
si la CI principal es full. Es evidencia declarada del workflow separado
`CLI compatibility`: `repositoryId`, `pr`, `id` distinto del run principal,
`attempt`, `workflow` (literal), `base`, `head`, `candidate`, `status`,
`conclusion`, `inventoryComplete`, y tres jobs distintos con `os`
(`ubuntu-latest`, `windows-latest`, `macos-latest`), `runAttempt`,
`conclusion`, `contract` y `pack` (los dos últimos con los estados de steps).
Los tres deben acreditar su contrato CLI y pack exitoso para el mismo candidato.
El caso normal de un solo intento no cambia. Si GitHub relanza únicamente un
job (por ejemplo macOS), la observación de **los tres jobs efectivos** del
inventario más reciente debe incluir, en cada job, `checkout`:
`source` (`github-actions-checkout-log`), `jobId` distinto, `repositoryId`,
`runId`, `runAttempt`, `base`, `head` y `candidate` exactos. El intento del job
no puede superar el del run y al menos uno debe corresponder al último intento.
Obtén los SHA del checkout real de cada job y cruza el run y los refs de la PR;
no copies un SHA a todos los jobs ni inventes intentos si el proveedor no los
expone. Si no hay evidencia suficiente, conserva `ci-incomplete`. Esta
proyección no autentica los logs ni otorga autorización; el merge requiere los
checks oficiales actuales y autorización independiente. Ausencia, inventario
parcial, duplicados, base/head distintos, workflow pendiente o gate fallida
impiden un resultado consistente.
Para PRs no relacionadas, la evidencia anterior v1 sigue siendo aceptable.
El workflow separado no modifica los tres jobs full de atestación en push.


Solo `consistent-reported-only` expresa que lo declarado coincide con el
self-check local, el perfil y las gates esperadas. Cualquier otro estado es
abstención con motivo (`stale-base`, `stale-head`, `stale-candidate`,
`ci-pending`, `ci-failed`, `ci-incomplete`, `scope-unverified`, etc.). No
verifica autenticidad del proveedor, no aprueba QA, no concede permisos ni
fusiona nada. `mergeAuthorized` y `atomicBaseGuard` siempre son false: un
merge manual concurrente puede mover develop incluso después de la segunda
lectura. Se necesita nueva comprobación justo antes de fusionar y una
protección de base en el proveedor para garantía efectiva. No cambies las
protecciones ni saltes los controles. Cero llamadas a modelos.

### Observación de cuotas Go y Codex (offline, #301)

```bash
pnpm --silent delivery quota-preview < quota-observations.json
```

Esta primera fase **no consulta proveedores**. La entrada es una selección
explícita de observaciones JSON locales, sin credenciales: `schemaVersion:1`,
`observations` (hasta 32) con `provider` (`opencode-go` o `openai-codex`),
`accountId` (`ACCOUNT-…`) y `poolId` (`POOL-…`) opacos definidos por el operador,
`observedAt` ISO UTC con milisegundos, `status` (`ok`, `unauthorized`,
`forbidden`, `throttled` o `unavailable`), `retryAfterSeconds` (entero en segundos
sólo si está limitado; en otro caso null), y `payload` (respuesta de lectura
si está disponible; null en errores). El JSON de esta fase admite sólo valores
numéricos enteros (el porcentaje en Go y en el App Server está documentado o
tipado como entero); suministra sólo los campos de los medidores, sin detalles
de créditos/precios ni respuestas ajenas. Nunca incluir una clave API, token OAuth
ni datos privados en aliases o en el envoltorio. El monitor de red y la
verificación de identidad real del proveedor son fases separadas.

- OpenCode Go/Plus/Teams: `payload` sigue el objeto `usage` de la [API oficial
  de consulta de Go](https://opencode.ai/docs/console/go/#usage), con tres
  ventanas rolling, weekly y monthly. La cuota incluida es un pool, no un
  presupuesto distinto por modelo. 401/403/429 se traducen a estados de la
  observación; un 429 de lectura no demuestra que se haya agotado la inferencia.
- Codex suscripción ChatGPT: `payload` es el resultado de la lectura
  [account/rateLimits/read del App Server](https://developers.openai.com/codex/app-server#6-rate-limits-chatgpt)
  (no una notificación parcial). Si existe `rateLimitsByLimitId`, prevalece
  sobre la proyección legacy `rateLimits`; no se suman. Buckets se representan
  por digest local; no se devuelven etiquetas, datos de créditos o reset-credit
  IDs. Una vista solo legacy o incompleta conserva estado parcial. No se
  mezclan Go, Codex suscripción y OpenAI API facturada. Según el [contrato
  del protocolo](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/v2/account.rs),
  los campos `ordinaryUsageAllowed` y `spendControlReached`, cuando existen,
  impiden interpretar porcentajes bajos como recuperación ante un bloqueo.
  Ausencia de permiso ordinario no es evidencia de disponibilidad. Este corte
  no cambia credenciales ni pide fallback a otros modelos.

Ejemplo puramente sintético:

```json
{"schemaVersion":1,"observations":[{"provider":"opencode-go","accountId":"ACCOUNT-DEMO","poolId":"POOL-GO","observedAt":"2026-01-01T10:00:00.000Z","status":"ok","retryAfterSeconds":null,"payload":{"usage":{"rolling":{"status":"ok","percent":30,"resetsAt":"2026-01-01T15:00:00.000Z"},"weekly":{"status":"ok","percent":70,"resetsAt":"2026-01-05T00:00:00.000Z"},"monthly":{"status":"ok","percent":20,"resetsAt":"2026-02-01T00:00:00.000Z"}}}}]}
```

Usa timestamps reales para observar frescura; este ejemplo intencionalmente
antiguo devuelve `stale`. Vencidas las ventanas o tras 120 s sin evidencia,
no se muestra capacidad verde. Se reemplaza la observación antigua por la
nueva con el mismo alias de proveedor/cuenta/pool, incluso si falla; evidencia
simultánea contradictoria se marca conflicto. No se suman ventanas, PCs ni
modelos. Los umbrales de consejo 70/90/100 se calculan sobre el porcentaje
reportado por ventana, sin convertirlo a tokens o USD. Un límite explícito
implica esperar confirmación de reset; no se reanuda automáticamente por la
fecha estimada. El resultado nunca prueba cupo, permisos de ejecución ni
identidad de cuenta (`caller-declared-unverified`); sin red, sin auto-switch,
sin inferencia, sin consumir créditos ni activar pagos.

### Go: lectura de cuota real local, explícita (#301 A.2)

`quota-go-read --account ACCOUNT-ID --pool POOL-ID --execute` recibe **solo**
una clave Go que el operador proporciona por stdin (sin eco, nunca argumento,
configuración de IDE, logs, historial del shell ni relay). Por ejemplo, desde
Bash, con una clave ya autorizada para consultar su propia cuota:

```bash
read -rs -p 'Clave Go: ' DI_GO_READ_KEY; printf '\n'
printf '%s' "$DI_GO_READ_KEY" | pnpm --silent delivery quota-go-read --account ACCOUNT-LOCAL --pool POOL-GO --execute
unset DI_GO_READ_KEY
```

La llamada es un único GET a [la ruta de uso documentada por Go](https://opencode.ai/docs/console/go/#usage),
con TLS verificado, sin redirecciones, 5 s totales y respuesta JSON de hasta 16 KiB.
No se ejecuta inferencia ni se cambia el plan, los modelos o la facturación.
Los errores se proyectan sin copiar el cuerpo ni la clave. 401/403 exigen
intervención; 429 respeta Retry-After válido; un plazo mayor de 24 horas exige
intervención en lugar de adelantarlo. Una lectura malformada no certifica cuota.
La respuesta normalizada sigue sin verificar el vínculo entre el alias local y
la cuenta real. No es autorización de ejecución.

La función `createGoQuotaObserver` conserva en memoria el último resultado y
protege contra llamadas simultáneas y demasiado frecuentes: 60 s mínimos por
pool, espera exponencial acotada para fallos y bloqueo ante autenticación.
Los consumidores deben compartir una única instancia por pool; no usar el CLI
repetidamente como daemon ni hacer uno por modelo. El CLI es una prueba puntual
manual. No hay persistencia ni planificador de sondeo todavía: se añadirán con
supresión de llamadas y almacenamiento local privado antes de habilitar un
observador continuo. Las pruebas automáticas de esta entrega no usan red ni
credenciales reales.

`networkAttempted` describe si esta consulta inició el transporte (no prueba
recepción); `lastResponseCredentialAccepted` es la evidencia de la última
respuesta válida, no una autenticación nueva al devolver caché. El subobjeto
`quota` procede del normalizador offline y su `networkUsed:false` se refiere
exclusivamente a esa proyección, no a la consulta exterior.

### Codex: lectura de límites de una sesión local explícita (#301 A.3)

El App Server documenta [account/rateLimits/read](https://developers.openai.com/codex/app-server#6-rate-limits-chatgpt)
y el contrato público de [sus parámetros](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/v2/account.rs).
La prueba local `quota-codex-read` abre **un App Server propio**, sólo por stdio
JSONL, en una carpeta temporal vacía. Requiere `--execute`, la ruta absoluta
canónica del ejecutable nativo Codex instalado que el operador ya confía y su
SHA-256 conocido. No busca binarios, no ejecuta wrappers/argumentos arbitrarios,
no abre puertos, no usa el servidor compartido y no lee credenciales por sí
mismo. Codex puede usar su configuración y autenticación local existente y
consultar sus servicios; no se inicia sesión, no se pide token ni prompt.

Ejemplo Bash en Linux (seleccionar el **binario nativo**, no el wrapper npm):

```bash
# Elegir el binario nativo de la instalación de confianza. Si es un wrapper,
# sustituir CODEX_BIN por la ruta canónica al binario real.
CODEX_BIN=$(realpath "$(command -v codex)")
CODEX_SHA=$(sha256sum "$CODEX_BIN" | cut -d' ' -f1)
pnpm --silent delivery quota-codex-read --account ACCOUNT-LOCAL --pool POOL-CODEX --codex-bin "$CODEX_BIN" --sha256 "$CODEX_SHA" --execute
```

En macOS calcular el digest con `shasum -a 256`; en PowerShell, con
`(Get-FileHash -Algorithm SHA256 $CODEX_BIN).Hash.ToLowerInvariant()`.
El pin local sólo verifica los bytes seleccionados, no certifica el proveedor
ni protege contra un proceso hostil del mismo usuario. No usar rutas bajas de
confianza. La consulta tiene 10 s totales, marcos JSONL de hasta 64 KiB, 128 KiB
acumulados y 32 mensajes. Sin caché, los tres mensajes salientes son `initialize`,
`initialized` y `account/rateLimits/read` con `excludeResetCreditDetails:true`,
`supportsLunaReserve:false`, sin thread ni capacidades experimentales. No se
responden solicitudes del servidor; actualizaciones de cuota/cuenta concurrentes
invalidan la observación: no se interpretan como evidencia completa. El lector
sólo devuelve la proyección normalizada, no IDs de cuenta, crédito, rutas, datos
brutos ni errores del servidor. Una vista legacy sin identificador no invalida
el mapa válido, pero marca cobertura parcial. El alias local no prueba identidad.

Se cierra stdin y sólo se señaliza el propio hijo si hace falta; si el cierre no
se confirma se abstiene y requiere intervención. No toca otras sesiones. La
prueba es manual, no un monitor persistente; no inicia inferencia, consume
créditos, cambia modelos o activa fallbacks. El subobjeto `quota.networkUsed`
se refiere a la proyección offline; `appServerMayContactProvider` distingue el
proceso real de la proyección. Pruebas automáticas con streams sintéticos y
binario ficticio sin ejecutarlo; no se acredita un piloto de cuenta real.
El cierre confirmado corresponde al proceso hijo directo, no certifica el resto
del sistema. Con `stop-unconfirmed` se devuelve sólo el PID propio si conocido,
para revisión manual; no se reintenta ni se elimina el directorio de trabajo.

### Caché de cuotas compartida por los lectores (#301 A.4)

Los lectores locales explícitos Go y Codex aceptan `--cache ABS`. La caché SQLite
es privada por instalación y guarda sólo la proyección local normalizada (alias
opacos, ventanas, observación, estado y espera), **una fila por proveedor/cuenta/pool**.
No almacena claves, errores crudos, IDs reales de cuenta, rutas ni créditos.
Acepta hasta 32 pools; las actualizaciones reemplazan la fila en una transacción,
incluso un fallo, sin histórico ilimitado. Una observación antigua no puede
sobreponer una nueva; dos valores incompatibles del mismo instante se convierten
en conflicto. Una cuota cuyo reinicio ya pasó, futura o de más de 120 segundos
se marca obsoleta; desconocido no equivale a disponible.

```bash
mkdir -m 700 -p "$HOME/.local/state/di-quota-cache"
# Añadir --cache "$HOME/.local/state/di-quota-cache" al lector local autorizado.
pnpm --silent delivery quota-status --cache "$(realpath "$HOME/.local/state/di-quota-cache")"
```

La lectura es sólo local, no crea una base inexistente ni contacta proveedores.
En esta fase el almacén exige ruta canónica, propietario y modos privados POSIX;
Windows devuelve no disponible hasta validar una política ACL equivalente. No
se inicia sondeo automático ni se suman cuotas entre PCs/proveedores/modelos.
La caché es evidencia **reportada, no autenticada**: no verifica identidad de
cuenta, capacidad real ni autoriza ejecución/consumo. El siguiente paso es el
observador continuo supervisado, con una única instancia por pool, y lectura
MCP/UI sin credenciales ni nuevas llamadas al proveedor.

### Go: observador supervisado por pool (#301 A.6)

`quota-go-watch` es un proceso **local explícito en primer plano**. Requiere
una caché privada autorizada y la clave Go del operador por stdin; sólo realiza
GET de cuota. Dejarlo en una consola propia, y terminarlo con Ctrl+C. La clave
se conserva en memoria únicamente durante el proceso (sin garantía de borrado
físico de memoria de JavaScript); nunca se guarda en la caché, argumentos, MCP
ni relay. La interfaz y MCP leen la caché, no ejecutan el watcher.

```bash
read -rs -p 'Clave Go: ' DI_GO_READ_KEY; printf '\n'
printf '%s' "$DI_GO_READ_KEY" | pnpm --silent delivery quota-go-watch --account ACCOUNT-LOCAL --pool POOL-GO --cache "$(realpath "$HOME/.local/state/di-quota-cache")" --execute
unset DI_GO_READ_KEY
```

La caché migra transaccionalmente su esquema v1 a v2 al escribir; los lectores
v2 leen v1 y v2 sin migración. Cada GET coordinado reserva el pool en SQLite
(15 s máximo, frente a los 5 s totales de transporte), vuelve a comprobar la
reserva antes de enviar y asienta resultado y próxima espera en una transacción.
La cadencia mínima de 60 s se conserva incluso tras una caída o reinicio; un
resultado tardío/ajeno no reemplaza el registro. Si otra instancia tiene la
reserva activa, el watcher termina sin competir; si hay cooldown espera.
El límite de pools sigue acotado y no se acumula un diario de solicitudes.
`quota-go-read --cache` usa la misma coordinación. Una lectura manual sin caché
es una prueba puntual fuera de esta coordinación: no programarla en bucle.

401/403 o credencial no disponible requieren operador. Tras corregir la clave,
`--confirm resume-authentication` autoriza sólo reanudar ese bloqueo local de
autenticación, preservando la espera restante; no permite saltar una espera de
proveedor ni un Retry-After excedido. No se repite automáticamente una lectura
con almacenamiento, reserva o cierre de transacción inciertos; Ctrl+C cancela
la espera y deja resolver el GET acotado si ya estaba en curso. Los límites de
lectura y los aliases son locales: no se afirma exclusión global entre PCs o
aliases distintos ni protección ante saltos del reloj/suspensión del proceso.
El GET es idempotente y nunca ejecuta inferencia ni aumenta saldo o consume reset.

La consola emite JSONL compacto al iniciar una espera o al cambiar el estado
observado (no en cada polling); el estado final confirma parada o bloqueo. La
caché muestra una espera/reserva propia sin revelar el identificador de su dueño.

No se arranca el watcher por defecto al instalar DI; pruebas de concurrencia,
reinicio y espera con datos sintéticos, sin claves ni acceso a proveedores.

### Visor de cuotas en el centro de control (#301 A.7)

La misma consulta local de `/api/agents` proyecta hasta ocho pools y seis
ventanas frescas por pool; sin endpoint ni sondeo de proveedor adicional por
la interfaz. Muestra uso porcentual por ventana, bloqueo/aviso/checkpoint,
renovación indicada, espera y estado del sondeo. Una conexión fallida, dato
obsoleto o malformado no muestra porcentajes como actuales. Los aliases de
cuenta/pool no salen de la caché y el acceso HTTPS remoto omite esta información.

Para una API de desarrollo, seleccionar `DI_QUOTA_CACHE_DIR` con la ruta
canónica privada de la caché. Con `di-up` supervisado, el operador puede añadir
la clave **no secreta** `quotaCacheDir` a su `settings.json` privado ya existente,
con la misma ruta canónica absoluta de la caché (fuera de Git, disjunta de
los demás directorios). Mantener las otras claves. Sólo se transmite al hijo API
propio, no a web, y no activa observadores, autenticación ni llamadas a modelos.
Actualizar el controlador y reiniciar DI por su script habitual tras un checkpoint
seguro; no reiniciar OpenCode ni Codex compartidos. El watcher Go se inicia de
forma local explícita según A.6. Sin configuración el panel muestra el estado
sin simular consumo. Si la ruta opcional no está disponible, no es privada o
se solapa con directorios de control, `di-up` omite esa concesión sin bloquear
el arranque normal de DI; el supervisor rechaza una ruta explícita insegura.

#### Observación continua de cuota de Codex (local, explícita)

Además de la lectura puntual, `quota-codex-watch` mantiene **un App Server
propio** mediante stdio, inicializado una sola vez. No utiliza un servidor de
trabajo existente. Requiere la ruta canónica al binario nativo y su SHA-256
verificado por el operador, más una caché privada autorizada. Por ejemplo,
con los mismos `CODEX_BIN`, `CODEX_SHA` y la caché local ya preparada:

```bash
pnpm --silent delivery quota-codex-watch --account ACCOUNT-LOCAL --pool POOL-CODEX \
  --codex-bin "$CODEX_BIN" --sha256 "$CODEX_SHA" --cache "$QUOTA_CACHE" --execute
```

El observador emite JSONL resumido al cambiar el estado; Ctrl+C detiene la
espera y cierra sólo su App Server. No crea conversaciones, no envía prompts,
no consulta créditos de reinicio ni cambia el modelo, plan o facturación.
El App Server puede consultar al proveedor usando su configuración local;
la ejecución de este comando requiere autorización del operador.

Al iniciar la sesión persistente (también en la lectura puntual con caché),
el handshake incluye una única lectura `account/read` con
`refreshToken:false`, antes de enviar peticiones de cuota. Sirve para esperar
la carga inicial de la cuenta y confirmar que es de tipo ChatGPT; no copia
correo, workspace, ID de usuario ni tokens al resultado o caché. Si la cuenta
no es ChatGPT o la confirmación falla, se abstiene. Una notificación inicial
antes de la confirmación no anula una cuota que aún no se ha consultado;
después de confirmar el tipo, un cambio de cuenta sigue invalidando y
deteniendo el observador. Confirmar el tipo no prueba que OpenCode y la app
usen la misma identidad.

La lectura correlacionada `account/rateLimits/read` comparte una reserva SQLite
por pool con la lectura puntual que especifique `--cache`: un mínimo de 60 s
entre observaciones y una concesión temporal verificada justo antes de enviar.
No es una garantía de coordinación entre PCs distintos ni una prueba de
identidad de cuenta. Una notificación de cuotas invalida la observación
anterior, sin considerarla una lectura nueva ni adelantar el cooldown.
Un cambio de cuenta, fallo de protocolo, pérdida de conexión o cierre
no confirmado detiene el observador; no crea otro proceso automáticamente.
El cacheado puntual sin observador continuo sigue siendo una observación
local temporal; las lecturas explícitas sin caché no comparten sus reservas.
Un bloqueo por autenticación requiere revisión local y sólo puede levantarse
con `--confirm resume-authentication` tras respetar la espera almacenada
(el bloqueo del proveedor no se reinicia desde DI). La caché permanece
advisory: un cambio o desconexión deja el estado desconocido, nunca permite
asignar un trabajo por sí mismo.

### Vista previa de continuidad por pool (#301 B.1)

`pnpm --silent delivery quota-continuity-preview < continuity.json` reutiliza
las observaciones de suscripción de `quota-preview`. La entrada privada tiene
`schemaVersion: 1`, `binding: {provider, accountId, poolId}`, `expected:
{taskId, revision}`, `observations` y, opcionalmente, `hold` y `checkpoint`.
`revision` tiene `algorithm` y `hash` Git completos. `checkpoint` es el
documento del [compactador determinista](context-checkpoint.md), no un prompt.
No se aceptan nombres de modelo: varios modelos ligados al mismo pool deben
conservar la misma pausa, nunca probar otro automáticamente.

- Entre 70% y 89%, avisa. Entre 90% y 99%, pide checkpoint antes de trabajo
  nuevo. Al 100% o con bloqueo explícito, propone pausa. Usa la peor ventana,
  no promedia. Datos sin cobertura suficiente no implican capacidad.
- Guarda el `hold` con acceso privado y pásalo sin modificar a cada
  reevaluación; la CLI sólo lee stdin y escribe stdout. El digest detecta
  cambios accidentales y liga el registro a tarea, Git y pool, pero no es
  una firma. El checkpoint puede adjuntarse después de la pausa. Una vez
  ligado, no se sustituye en ese hold. Si hay un bloqueo no atribuible a una
  ventana con renovación conocida, el hold exige revisión del operador.
- `recheckNotBefore` es la última renovación indicada por las ventanas que
  causaron el hold, no una alarma o permiso. Si el proveedor impone su propia
  espera, también hay que respetarla. Sólo una observación nueva, fresca y
  completa del mismo pool, tomada después de las renovaciones (o justo en el
  límite indicado), con resets adelantados y todas las ventanas por debajo
  del umbral de checkpoint, permite considerar reanudación. No puede omitir
  ventanas previamente cubiertas.
- `resume-review` requiere además el checkpoint íntegro de esa misma tarea y
  revisión; devuelve una referencia estable, sin repetir el contenido del
  checkpoint. Conserva el hold: no reejecuta intentos ni consume la referencia.
  El planificador aún debe verificar identidad, presupuesto, permisos y
  exclusión de intentos antes de actuar. Esta CLI no escribe estado, no
  despacha, no programa sondeos, no llama a modelos ni verifica facturación.

OpenAI Responses API no es la suscripción ChatGPT/Codex: los resets de
requests/tokens de la API no sirven para liberar estos holds. Falta integrar
un consumidor real y una señal autorizada para cada producto; una prueba
sintética no valida la cuota del operador.

### Evidencia pasiva de límites OpenAI API (A.9)

El normalizador puro `previewOpenAiApiRateLimits` admite una observación
cerrada suministrada por un adaptador local desde una respuesta ya realizada.
Separa requests, tokens y project-tokens, con límite/restante, reset derivado
de la duración informada y frescura por dimensión. No suma esos contadores,
no equivale a uso real por tarea, saldo, coste ni allowance ChatGPT/Codex.
La fuente se marca como declarada por el llamante, sin autenticar proveedor.

Sólo se admiten las cabeceras rate-limit documentadas y las tres cabeceras de
reintento normalizadas a minúsculas, no el mapa HTTP bruto, identificadores
de organización/request, credenciales ni cuerpos de error. Un 429 puede
representar facturación/cuota; exige clasificación explícita del adaptador.
`x-should-retry: false` impide considerar un retraso; para temporal explícito
se observa primero `retry-after-ms`, luego `retry-after` en segundos o HTTP-date.
El reset de un límite **no** se usa como fecha de reintento. El contrato no
autoriza ni realiza reintentos, ni lanza peticiones de prueba al modelo.
Tras reset/TTL no se presume capacidad restaurada. La integración con caché,
MCP, UI y adaptadores reales queda para otro corte; no se activa en el CLI
actual.

Referencia: [OpenAI rate limits](https://developers.openai.com/api/docs/guides/rate-limits)
y [API overview](https://developers.openai.com/api/reference/overview).

#### A.9b: adaptador pasivo para clientes HTTP existentes

`createOpenAiApiPassiveObserver` recibe una vinculación local explícita de
OpenAI API (`ACCOUNT-…`, `POOL-…`) y puede observar una `Response` que el
consumidor **ya ha recibido**. Sólo consulta `status` y doce cabeceras
permitidas por nombre, sin enumerarlas, leer body, copiar otros datos ni
retener la respuesta. Mantiene una única observación acotada en memoria;
`capture`, `invalidate` y `snapshot` no hacen red ni inferencia. Errores HTTP
sin causa conocida (incluido 429) siguen siendo desconocidos, sin reintento.
La estimación se vuelve desconocida al vencer reset/TTL, ante evidencia
contradictoria, fallo de lectura o reloj regresivo. El consumidor debe
invalidar al perder conexión/cambiar cuenta o transporte y crear otra
instancia para otra vinculación. Los aliases no autentican cuenta ni gasto.

No se instala ni se registra un hook de OpenCode. Su documentación de
[proveedores](https://opencode.ai/docs/providers/) indica que los hooks
HTTP mantienen los providers afectados en HTTP; esto puede perder las
ventajas de reutilizar contexto mediante WebSocket. Un flujo WS no ofrece
observaciones HTTP por turno. No cambiar transporte para obtener métricas:
verificar primero la versión instalada y el efecto real sobre el coste.
El adaptador reutilizable carece de activación en OpenCode, caché persistente,
API de panel o prueba con cuenta real; no sustituye el observador de
suscripciones Go/Codex ni el control de gasto. Sus tests usan Response local
sin llamadas de modelo, y no demuestran ahorro real de tokens.
