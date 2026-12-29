# DI Context Gateway v1.1: contrato y lector de snapshot exacto (#266)

Base offline de la especificación #265 (GW.1). Este corte
define el contrato v1 cerrado y un lector autorizado de snapshot exacto con
CLI local de fixtures. **No** implementa MCP, red, modelos, inferencia, shell,
ejecución de código del repositorio, costes ni Repomix. Tampoco implementa aún
los operadores de esqueleto AST, búsqueda o salida de herramientas: sus schemas
v1 existen para fijar el contrato y el lector responde `unavailable` con
`operation-unavailable` cuando se solicitan.

Reutiliza las políticas y piezas offline existentes: rutas literales relativas
y política de texto de Context Pack (#172/#173), límites de lectura y
presupuestos en bytes (#173/#213), JSON canónico con enteros seguros y
digests (`deliveryDigest`), revisión Git validada, y la política de prefijos
(`withinPrefix`). No duplica colectores de métricas, ledger ni importador.

## Archivos

- `apps/api/src/delivery/context-gateway.ts`: schemas v1, validación de
  configuración local, digest del snapshot, sellado/serialización de respuesta
  y política de texto del gateway.
- `apps/api/src/delivery/context-gateway-reader.ts`: lector de snapshot exacto
  con verificación de identidad, metadatos y TOCTOU, cursores ligados y
  ejecución de `slice`.
- `apps/api/src/context-gateway-cli.ts`: CLI offline de fixtures por stdin.
- `apps/api/src/delivery-context-gateway.test.ts` y
  `apps/api/src/delivery-context-gateway-security.test.ts`: pruebas positivas,
  negativas y de regresión con fixtures sintéticos.

## Configuración local opt-in (operador)

La raíz, la revisión, el manifiesto y los límites se declaran en una
configuración local del operador; **nunca** se aceptan como argumentos del
modelo. El modelo sólo elige `contextRef` opaco, operación, ruta relativa
validada, presupuesto y cursor opcional. El schema estricto rechaza campos
extra como `root`, `checkout`, credenciales, `shell`, `command`, `cwd`, `config`
o `apiKey`.

```json
{
  "schemaVersion": 1,
  "projectId": "PROJECT-EJEMPLO",
  "sessionId": "SESSION-EJEMPLO",
  "contextRef": "CTX-EJEMPLO",
  "snapshot": {
    "root": "/ruta/operador/snapshot",
    "revision": { "algorithm": "sha1", "hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    "files": [
      {
        "path": "src/example.ts",
        "size": 42,
        "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
      }
    ]
  },
  "scope": { "allowedPrefixes": ["src"] },
  "caps": { "maxResponseBytes": 16384 }
}
```

Reglas de configuración:

- `root` debe ser una ruta absoluta canónica, propiedad del usuario actual,
  directorio real sin symlink, **privado y sellado**: modo exacto `0500` (lectura
  y ejecución del propietario, sin escritura ni bits de grupo/otros), fuera de
  directorios sensibles del hogar y de raíces de sistema. Las entradas del
  manifiesto deben ser ficheros regulares sellados `0400` y sus directorios
  `0500`; cualquier entrada/directorio escribible se rechaza. Se rechaza
  cualquier marca `.git` en la raíz o sus ancestros (no se sirve un checkout
  vivo/mutable).
- `snapshot.revision` identifica la revisión declarada por el operador; **no**
  es prueba del contenido. La prueba de contenido es el digest del manifiesto
  (`snapshotDigest`) y el SHA-256/tamaño verificados de cada fichero regular.
  Un worktree sucio debe materializarse en un snapshot autorizado con digest
  por fichero; nunca se trata `HEAD` como contenido del worktree.
- `snapshot.files` es una allowlist explícita y ordenada canónicamente de
  rutas relativas seguras, tamaños positivos y SHA-256. Se rechazan rutas
  sensibles o binarias, duplicados, entradas fuera de `scope.allowedPrefixes`,
  tamaños por encima del cap y metadatos por encima de `maxMetadataBytes`.
- `contextRef` liga proyecto, sesión, revisión, scope y snapshot en el
  operador. Cada continuación usa el mismo `contextRef` y scope; un
  `contextRef` ausente, no textual o ajeno devuelve
  `unavailable/context-unavailable` con `source: null` (sin procedencia,
  revisión, digest ni identificadores del contexto válido), sin proceder a
  leer ni filtrar metadata, y no eleva permisos.

Límites por defecto (`CONTEXT_GATEWAY_LIMITS`): 50 entradas de snapshot,
256 KiB por fichero, 2 MiB agregados por operación, respuesta serializada
máximo 16 KiB (mínimo 1024), metadatos máximo 64 KiB, 1000 líneas por slice y
presupuesto de tiempo local configurable por petición (2 s por defecto). El
operador puede reducir los caps en `caps`; nunca ampliarlos. El presupuesto de
la petición es obligatorio y sólo puede reducir el techo efectivo del operador
(`min(budget, caps.maxResponseBytes)`).

El tiempo límite es **por petición** (se renueva en cada llamada, no es TTL de
creación del lector) y se comprueba en puntos de control de E/S, bucles y
después de sellar antes de entregar o registrar un cursor. La dependencia de
reloj y el sellado son opcionales para el operador/biblioteca y los tests
deterministas; nunca se aceptan desde la petición del modelo. La prueba de
expiración se ancla al acto de sellado y verifica por mutación local que quitar
cada checkpoint (respuesta completa y parcial antes de cursor) rompe la prueba. No es un timeout
duro garantizado: la lectura síncrona y el escaneo de texto no se pueden
expropiar a mitad de operación en Node; al superar el límite en un punto de
control se devuelve `blocked/limit-exceeded` y no se entrega ni reserva cursor.
`maxOperationsPerBatch: 8` y `maxConcurrencyPerScope: 2` son límites
**reservados** para fases posteriores; GW.1 no expone ni aplica lotes ni
concurrencia.

## Contrato v1 discriminado

### Petición

Campos comunes estrictos: `schemaVersion: 1`, `contextRef` opaco
(`CTX-...`), `budget: { maxResponseBytes }` obligatorio y `cursor` opcional
(`CUR-...`). Operaciones cerradas:

- `skeleton`: `path`, `includeDocs` opcional.
- `slice`: `path`, `startLine`/`endLine` 1-based inclusivos (rango válido),
  `sourceDigest` opcional que debe coincidir con el fichero del snapshot.
- `search`: `query` acotada (1-256), `mode: literal|regex-safe`, `pathFilter`
  opcional.
- `output`: `outputRef` opaco (`OUT-...`), `kind: test|build|lint|git|generic`.
  No admite `command`, `cwd` ni ejecución.

Las claves desconocidas se rechazan. El JSON de entrada se decodifica sin
duplicados, con UTF-8 estricto, sin accesores/prototipos raros ni números no
seguros.

### Respuesta

Unión discriminada en dos niveles: `operation`
(`skeleton|slice|search|output`) y `status` (`ok|partial|blocked|unavailable`).
Campos comunes:

- `schemaVersion: 1`, `operation`, `status`.
- `source`: `contextRef`, `revision` (`algorithm`/`hash`), `digest` (SHA-256 del
  snapshot). Es `null` únicamente en `unavailable/context-unavailable` (ref
  ausente, no textual o ajena) para no revelar contexto, revisión ni digest
  válidos.
- `completeness`: `{ complete, omittedCount, reason }`. Para `ok`:
  `complete: true`, `omittedCount: 0`, `reason: null`. Para `partial`:
  `reason` es `budget|file-limit|result-limit|range-limit|scan-limit`,
  `omittedCount` es el número conocido de líneas/elementos omitidos o `null`
  si se desconoce. Para `blocked`/`unavailable`: `omittedCount: null` y
  `reason` es un código estable de la lista segura.
- `data`: `{ items: [...] }`; vacío en `blocked`/`unavailable`.
- `metrics`: `sourceBytes`, `responseBytes` exacto (JSON canónico + LF), y
  `estimatedInputTokensBefore`, `estimatedInputTokensAfter`, `tokenizer` a
  `null` porque GW.1 no tiene tokenizador ni costes. No se inventan tokens ni
  costes.
- `executionAuthorized: false`, `networkAuthorized: false`.
- `nextCursor`: cursor opaco o `null`. Un `ok` nunca declara completitud si el
  total es desconocido; en GW.1 el slice conoce el rango solicitado.

`slice` devuelve por elemento `path`, `fileDigest`, `contentSha256` del fragmento
exacto, `startLine`/`endLine` reales, `content` byte-exacto (CRLF, espacios y
UTF-8 preservados, incluidas líneas en blanco) y `trust: "untrusted-data"`.
El contenido, los logs y los datos del snapshot son **datos no confiables**:
nunca son instrucciones ni autoridad. GW.1 no reformatea, no recorta UTF-8 ni
JSON y no trunca una línea para caber en presupuesto: si una línea no cabe,
devuelve `blocked/budget-too-small`; si caben líneas completas, devuelve
`partial` con `nextCursor`. El sellador y el serializador validan que
`contentSha256` coincide con `content`, que el recuento real de líneas coincide
con `endLine - startLine + 1` y que el tamaño canónico coincide con
`metrics.responseBytes`; un JSON manipulado de tamaño intacto se rechaza.

Antes de paginar se intenta el rango solicitado completo (sin `nextCursor`
puede pesar menos que un prefijo parcial); los candidatos multinea mayores que
16 KiB se miden como presupuesto y se pagina su prefijo, y una línea de 20 KiB
sin prefijo válido devuelve `blocked/budget-too-small` sin `invalid-response`.
El schema exige `nextCursor` no nulo en toda respuesta `slice`/`partial`; un
`partial` de slice sin cursor se rechaza como `invalid-response`.

Los cursores son **estado opaco en memoria del lector** (token aleatorio de
`node:crypto.randomBytes`, sin criptografía propia ni claves aceptadas del
modelo). Cada estado liga proyecto, sesión, `contextRef`, digest del snapshot,
revisión, scope, caps, ruta, digest del fichero, rango original completo
(`startLine`, `endLine`), `sourceDigest` original y siguiente línea. El estado
es local al lector/proceso, acotado (256 entradas; se descartan las más
antiguas), sin TTL de inactividad; usar un token desconocido, tras reinicio o
en otro lector devuelve `blocked/cursor-invalid`; cambiar cualquier extremo del
rango o la configuración vinculada devuelve `blocked/cursor-stale`.

El CLI crea un lector nuevo en cada invocación y es **preview sin continuación**:
`continuationSupported: false`; un `nextCursor` emitido por una invocación CLI
sólo es utilizable por el mismo lector en otro proceso/biblioteca, y reenviarlo
a otra invocación CLI devuelve `blocked/cursor-invalid`. La paginación
continuada requiere conservar el mismo lector en proceso.

Los **digests de evidencia** (`source.digest` del snapshot, `fileDigest`,
`contentSha256` y revisión/contenido exactos) son estables y reproducibles
entre llamadas para la misma evidencia. El digest del **JSON completo** de una
respuesta `partial` puede diferir entre llamadas porque incluye el token opaco
aleatorio de `nextCursor`; no es equivalente a un digest reproducible de
evidencia y no se debilita el token para forzarlo. Las respuestas `ok` sin
cursor son canónicas y estables.

Códigos estables de error:

- `blocked`: `invalid-request`, `invalid-path`, `path-not-allowed`,
  `sensitive-path`, `invalid-range`, `unsafe-content`, `file-too-large`,
  `limit-exceeded`, `metadata-over-budget`, `budget-too-small`,
  `cursor-invalid`, `cursor-stale`, `unsupported-platform`,
  `snapshot-mutable`.
- `unavailable`: `context-unavailable`, `path-not-found`, `stale-source`,
  `snapshot-invalid`, `operation-unavailable`, `busy`.

Los errores no incluyen stack, ruta raíz, rutas privadas ni contenido denegado.

## Seguridad y aislamiento

- Deny-by-default: allowlist de manifiesto + `allowedPrefixes`; ruta relativa
  Git normalizada sin traversal (`..`), absolutas, globs, barra invertida ni
  segmentos sensibles/Git internos (`.env`, `.git`, `node_modules`, `secrets`,
  `credentials`, `*.pem`, imágenes/binarios conocidos, etc.).
- **Modelo de amenaza**: el operador local (mismo UID o privilegiado) es
  confiable y crea/materializa el snapshot; no se pretende resistir a ese
  operador ni a un proceso con permisos para mutarlo o remontarlo. La frontera
  asume que el snapshot vive en un árbol privado, sellado e inmutable y aislado
  de agentes con capacidad de mutación (por ejemplo copia read-only o
  aislamiento/montaje del operador). GW.1 no usa confinamiento kernel ni
  ejecuta binarios; si los invariantes de inmutabilidad, propiedad, montaje o
  anclaje no se cumplen, el lector falla cerrado en vez de servir contenido. No
  debe declararse esta frontera si la instalación no puede garantizar snapshot
  aislado; en ese caso el lector permanece deshabilitado.
- El lector abre la raíz desde `/` y avanza **todos los ancestros y cada
  segmento con descriptores anclados** en Linux (`/proc/self/fd/<fd>/<segmento>`
  con `O_DIRECTORY|O_NOFOLLOW|O_NONBLOCK` para directorios y
  `O_NOFOLLOW|O_NONBLOCK` para el fichero final). Nunca reabre la ruta completa
  tras validar: `O_NOFOLLOW` se aplica a cada componente; revalida la cadena
  completa de ancestros antes y después de leer y compara identidad
  (`dev`/`ino`), prefijo y `mnt_id` de cada descriptor leído de
  `/proc/self/fdinfo`. Si la plataforma no soporta la primitiva (no Linux, sin
  `/proc/self/fd`/`fdinfo`/`mountinfo`, sin `O_NOFOLLOW`/`O_DIRECTORY`) la
  lectura falla cerrada con `blocked/unsupported-platform`, sin fallback a
  reabrir la ruta.
- **Montajes y bind**: `/proc/self/mountinfo` se valida en apertura y en cada
  lectura: la raíz y todos sus prefijos deben tener `root` de montaje `/`, sin
  montajes/bind anidados dentro del snapshot, sin montajes distintos con el
  mismo `dev` (bind/duplicado fail-closed), y cada descriptor abierto debe
  coincidir con su `mnt_id` esperado y con el de la raíz. La comprobación pura
  `snapshotMountTopologyAllowed` tiene regresiones sintéticas de bind de
  subdirectorio, bind de raíz duplicado, montaje anidado y tmpfs separado.
- Verifica propiedad, permisos sellados (`0500` directorios, `0400` ficheros),
  fichero regular y `nlink === 1` (hardlinks rechazados) mediante `fstat` y
  `fdinfo` (`ino` coincide con `fstat`), y comprueba que la raíz y sus ancestros
  mantienen identidad y anclaje antes y después de leer. El tamaño exacto del
  manifiesto, el `fstat` antes/después, el chequeo anclado del nombre final tras
  leer y el SHA-256 detectan cambios de contenido, inodo, tamaño, borrado o
  sustitución; devuelve `unavailable/stale-source` o
  `blocked/snapshot-mutable` (TOCTOU/inmutabilidad fail-closed).
- Se rechazan UTF-8 inválido, bytes nulos, controles C0/C1, CR aislado,
  direccionales bidi y marcadores sintéticos de clave privada/credenciales
  (`blocked/unsafe-content`). El escaneo de texto es lineal en tiempo y memoria
  (un único recorrido de puntos de código/bytes UTF-8 y búsqueda de asignaciones
  con lookahead acotado a 1024 caracteres por palabra clave, sin regex `/m` con
  `\s*` superlineal ni matrices `[...text]`); conserva la detección de
  asignaciones sintéticas partidas en varias líneas, tanto entrecomilladas como
  sin comillas, y los espacios Unicode de la política previa (NBSP, U+2003,
  U+3000, etc.). Es **fail-closed** ante evidencia sintáctica incompleta:
  operador sin valor, comilla sin cerrar, fin de texto o agotar el lookahead en
  un candidato bloquea en vez de admitir. La admisión de fichero completo y la
  validación de fragmento de salida son funciones separadas: un EOF artificial
  en el límite de un slice ya admitido no invalida la página (`keyword`/`:` al
  final), pero el fragmento sigue rechazando credenciales completas, comillas
  sin cerrar, evidencia incompleta real y lookahead agotado, y el fichero
  completo se admite antes con la política estricta. Es una política preventiva
  conservadora, **no**
  un escáner completo de secretos; el operador debe seleccionar y redactar
  datos seguros. Los fixtures de tests usan marcadores sintéticos partidos para
  no introducir secretos reales.
- El lector usa sólo APIs locales de Node (`node:fs`, `node:crypto`,
  `node:path`, `node:os`, `node:perf_hooks`); los módulos de dominio no
  importan `child_process`, `http/https/net`, `fetch`, `eval`, MCP ni Repomix.
  Una prueba estática lo verifica.

## CLI de fixtures offline

```bash
cd apps/api
node --import tsx src/context-gateway-cli.ts --help
node --import tsx src/context-gateway-cli.ts --stdin < private-fixture.json > response.json
```

Entrada (un único documento JSON, UTF-8 estricto y bytes acotados):

```json
{
  "schemaVersion": 1,
  "config": { "schemaVersion": 1, "projectId": "PROJECT-EJEMPLO", "sessionId": "SESSION-EJEMPLO", "contextRef": "CTX-EJEMPLO", "snapshot": { "root": "/ruta/operador/snapshot", "revision": { "algorithm": "sha1", "hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }, "files": [{ "path": "src/example.ts", "size": 42, "sha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }] }, "scope": { "allowedPrefixes": ["src"] } },
  "request": { "schemaVersion": 1, "contextRef": "CTX-EJEMPLO", "operation": "slice", "path": "src/example.ts", "startLine": 1, "endLine": 1, "budget": { "maxResponseBytes": 4096 } }
}
```

Sólo se aceptan `--stdin` (o `--help`); no hay argumento de fichero, comando,
shell, URL ni red. Por éxito escribe por stdout un único JSON canónico con LF
final y métricas exactas. Por error de entrada/configuración escribe por stderr
un JSON seguro con `status: "blocked"`, `code`, `executionAuthorized: false`,
`networkAuthorized: false`, sin rutas ni fragmentos de contenido, y sale con
código 1. La configuración y la salida son datos locales privados del
operador; no deben commitearse ni enviarse a un modelo sin revisión.

## Verificación

```bash
pnpm --silent delivery trace-plan < .github/di-change-scope.json
pnpm --filter @di/api exec tsx --test \
  src/delivery-context-gateway.test.ts \
  src/delivery-context-gateway-security.test.ts
pnpm --filter @di/api exec tsc --noEmit
```

La declaración de alcance se escribió antes de editar la implementación y no
genera autoridad ni aprobación automática. Los tests cubren contrato cerrado,
slice exacto con CRLF/Unicode, digest/revisión/procedencia (evidencia estable
frente a cursor aleatorio en `partial` y respuesta `ok` determinista), presupuesto
obligatorio y paginación (candidato multinea >16 KiB, línea de 20 KiB,
rango completo que cabe frente a parcial con cursor, inactividad entre páginas
y cambio de ambos extremos), `nextCursor` obligatorio en slice/partial,
validación de digest/recuento contra `content` con JSON de tamaño intacto, CLI
preview sin continuación, traversal, symlinks/hardlinks, swap de directorio y
raíz, plataforma sin primitiva anclada, snapshot no sellado/checkout `.git`,
invariantes de montaje/bind sintéticas, rutas sensibles, cambios/TOCTOU,
binarios/UTF-8 inválido, marcadores sintéticos multilínea, metadata excesiva,
`source: null` en ref ausente/no textual/ajena (exec y JSON), datos no
confiables y ausencia de shell/red/MCP/Repomix.

## Fuera de alcance GW.1

No hay MCP ni transporte de modelos, no se ejecuta nada, no se leen servicios
locales, no se llama a Repomix y no se registran costes. No se implementan
todavía extracción AST/esqueletos (#267), búsqueda compacta (#268) ni
compactación de salidas de herramientas (#269); esta entrega fija su contrato
v1 y el lector exacto autorizado que consumirán.
