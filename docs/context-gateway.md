# DI Context Gateway v1.3: contrato, lector exacto, esqueleto AST y búsqueda compacta (#266–#268)

Base offline de la especificación #265. GW.1 (#266) define el contrato v1
cerrado y el lector autorizado de snapshot exacto; GW.2 (#267) añade el
esqueleto sintáctico TypeScript/Angular/Nest y la ampliación exacta por
slice; GW.3 (#268) añade `search` compacta y determinista sobre el mismo
lector y contrato. **No** implementa MCP, red, modelos, inferencia, shell,
ejecución de código/configuraciones del repositorio, costes, caché, métricas
nuevas ni Repomix. La salida de herramientas (`output`) sigue respondiendo
`unavailable` con `operation-unavailable` cuando se solicita.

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
  ejecución de `slice`/`skeleton` sobre un único lector autorizado.
- `apps/api/src/delivery/context-gateway-ast.ts`: extracción sintáctica con el
  parser oficial de TypeScript (`createSourceFile`), sin `Program`, resolución
  de módulos, ejecución ni lectura implícita de plantillas externas.
- `apps/api/src/delivery/context-gateway-search.ts`: búsqueda literal/regex
  segura acotada, agregación por archivo, recorte explícito, presupuestos,
  ranking determinista y cursores con caducidad sobre el lector autorizado.
- `apps/api/src/context-gateway-cli.ts`: CLI de fixtures offline y concesiones privadas explícitas por stdin.
- `apps/api/src/delivery-context-gateway.test.ts`,
  `apps/api/src/delivery-context-gateway-ast.test.ts`,
  `apps/api/src/delivery-context-gateway-search.test.ts` y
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
`maxOperationsPerBatch: 8` sigue **reservado** para fases posteriores (GW.1 no
expone ni aplica lotes). `maxConcurrencyPerScope: 2` se aplica de forma
acotada por la búsqueda GW.3 por instancia de lector y scope; no es un límite
global entre lectores, procesos ni hosts.

## Contrato v1 discriminado

### Petición

Campos comunes estrictos: `schemaVersion: 1`, `contextRef` opaco
(`CTX-...`), `budget: { maxResponseBytes }` obligatorio y `cursor` opcional
(`CUR-...`). Operaciones cerradas:

- `skeleton`: `path`, `includeDocs` opcional.
- `slice`: `path` y o bien `startLine`/`endLine` 1-based inclusivos con
  `sourceDigest` opcional, o bien `startOffset`/`endOffset` UTF-8 semiabiertos
  con `sourceDigest` obligatorio y sin `cursor`; `startLine`/`endLine` y los
  offsets son modos excluyentes y `sourceDigest` debe coincidir con el fichero
  del snapshot.
- `search`: `query` acotada (1-256, sin saltos de línea), `mode`
  `literal|regex-safe` opcional (`literal` por defecto) y `pathFilter`
  opcional (ruta literal o prefijo autorizado dentro de `scope`).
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
  `omittedCount` es el número conocido de la unidad documentada para esa
  operación o `null` si se desconoce o la omisión es heterogénea. Para
  `blocked`/`unavailable`: `omittedCount: null` y `reason` es un código estable
  de la lista segura.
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

#### Ampliación exacta por rango/offset UTF-8

Para líneas que no caben en presupuesto (por ejemplo un cuerpo de más de
16 KiB en una sola línea), `slice` admite una petición de rango de bytes
alternativa: `startOffset`/`endOffset` en bytes UTF-8, semiabierto
`[startOffset, endOffset)`, con `sourceDigest` **obligatorio** (el
`fileDigest` del fichero que emitió `skeleton`). No se mezclan con
`startLine`/`endLine` ni admiten `cursor`. El lector comprueba que los offsets
estén dentro del fichero, ordenados y en frontera de punto de código UTF-8 (no
dividen una secuencia multibyte); un offset interior a un carácter devuelve
`blocked/invalid-range`. Devuelve `content` con los bytes exactos decodificados
sin normalizar, `contentSha256` del fragmento, `fileDigest`, `startOffset`/
`endOffset` y `startLine`/`endLine` informativos de las líneas tocadas; el
sellador exige que `byteLength(content) === endOffset - startOffset`. Si el
fragmento pedido no cabe en el presupuesto devuelve `blocked/budget-too-small`
sin recortar; el cliente pide un rango más estrecho y compone la evidencia
exacta. El rango de bytes también respeta `caps.maxSliceLines`: si las líneas
tocadas por el fragmento superan el techo (aunque el presupuesto sea amplio)
devuelve `blocked/limit-exceeded` sin datos. Un `ok` de este modo es completo **sólo respecto al rango solicitado**:
no implica que el símbolo o cuerpo completo se haya entregado, y `skeleton`
sigue marcando `omittedBody` y `partial` hasta que la ampliación lo recupere.
El modelo de líneas compartido entre `skeleton` y `slice` usa CRLF, LF y los
separadores Unicode U+2028/U+2029 como delimitadores; los bytes del delimitador
se conservan al final de la línea y nunca se normalizan.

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
  `snapshot-mutable`, `parse-error` (AST TypeScript con errores de sintaxis).
- `unavailable`: `context-unavailable`, `path-not-found`, `stale-source`,
  `snapshot-invalid`, `operation-unavailable`, `busy`,
  `unsupported-language` (extensión no admitida por el esqueleto AST).

Los errores no incluyen stack, ruta raíz, rutas privadas ni contenido denegado.

### Búsqueda compacta (#268)

`search` reutiliza el mismo contrato GW.1, el lector autorizado, la allowlist
del manifiesto, `scope.allowedPrefixes`, la política de texto no confiable y
los límites del operador. No hay lector paralelo, shell, ripgrep, red,
`child_process`, `eval`, MCP, Repomix ni ejecución de código del snapshot; el
módulo de búsqueda no usa `RegExp` para el patrón del modelo ni acceso directo
al sistema de ficheros.

- **Modo literal por defecto**: `mode` omitido equivale a `literal`. La query
  es texto literal (sin interpretar metacaracteres), se busca por línea con
  coincidencias no solapadas y en orden determinista. Se rechazan queries con
  saltos de línea (`blocked/invalid-request`).
- **Regex segura opt-in**: `mode: "regex-safe"` admite un subconjunto acotado
  (literales, `.`, clases `[...]`/rangos, `\d\w\s` y sus negaciones, anclas
  `^`/`$`, grupos simples, alternancia y cuantificadores `* + ? {m,n}` con
  `m,n <= 16`). Rechaza lookaround, backreferences, cuantificadores perezosos
  (`a+?`), escapes no admitidos, cuantificadores anidados (`(a+)+`), patrones
  de más de 128 caracteres, más de 192 estados NFA, profundidad de grupo > 8
  o alternativas > 16. La semántica es **leftmost-longest**: en cada posición
  de inicio se consume la coincidencia más larga posible (`a+` sobre `aaa` es
  un `aaa` de 3 bytes, `ab?` sobre `ab` es `ab`, `[0-9]{2,4}` sobre `12345`
  es `1234`) y las coincidencias son no solapadas. En la alternancia se elige
  la coincidencia más larga y **no se respeta el orden de las alternativas**;
  esto difiere de `RegExp` de JavaScript, que es leftmost-first: `a|ab` sobre
  `ab` devuelve `ab` (length 2) aquí, frente a `a` en `RegExp` JS. Se evalúa con una simulación NFA de pasos acotados
  (`2 000 000` pasos por petición) y checkpoints de deadline; agotar pasos o
  tiempo devuelve `blocked/limit-exceeded` y nunca evalúa una expresión
  regular nativa sin cota.
- **Allowlist y `pathFilter`**: sólo se leen ficheros regulares rastreados del
  manifiesto dentro de `scope`. `pathFilter` es una ruta literal o prefijo
  (`src` cubre `src/...`), validado con la misma política de rutas: traversal/
  glob/absoluta/backslash devuelven `blocked/invalid-path`, ruta sensible
  `blocked/sensitive-path`, fuera de scope `blocked/path-not-allowed` y sin
  ficheros coincidentes `unavailable/path-not-found`. Un fichero existente en
  disco fuera del manifiesto nunca se lee. Cuando `pathFilter` está presente,
  los ficheros que selecciona son evidencia obligatoria: no se omiten por
  presupuesto/límites; si no caben o exceden 5 coincidencias por fichero o 20
  ficheros resultado, se devuelve `blocked/budget-too-small` o
  `blocked/limit-exceeded` en vez de un parcial silencioso. En modo obligatorio
  el recorte de línea larga (`truncated: true` / `partial/range-limit`) también
  falla cerrado con `blocked/limit-exceeded`: la evidencia obligatoria debe
  recuperarse con `slice` en vez de aceptar un recorte parcial.
- **Agregación y ranking**: resultados agrupados por fichero con `path`,
  `fileDigest`, `matches` y `trust: "untrusted-data"`. Máximo 5 coincidencias
  por fichero y 20 ficheros por página. Orden estable: ficheros obligatorios/
  con `pathFilter` primero, luego ficheros cuya ruta contiene la query y
  desempate lexicográfico por ruta; dentro de cada fichero, por línea y
  offset ascendentes. Cada match incluye `line` 1-based real, `column`
  1-based en puntos de código Unicode (un BOM inicial U+FEFF se conserva en
  `offset`/`text` y bytes, pero no suma en `column` de la línea 1), `offset`
  real en bytes UTF-8 desde el inicio del fichero, `length` en bytes UTF-8 del
  match, `text` y `truncated`.
  `offset`/`length` permiten recuperar el fragmento exacto con `slice` usando
  `sourceDigest = fileDigest` y `startOffset`/`endOffset`; la línea completa se
  recupera con `slice` por `startLine`/`endLine`.
- **Líneas largas y recorte explícito**: si la línea cabe (≤ 512 unidades
  UTF-16) `text` es la línea sin terminador y `truncated: false`; si no cabe,
  `text` es un fragmento exacto de ≤ 512 unidades alrededor del match
  (hasta 128 antes), `truncated: true`, y la respuesta queda en
  `partial/range-limit` con `omittedCount: null` (el rango se recupera con
  `slice` por offset). No se parte un par sustituto ni se recorta JSON/UTF-8.
- **Parciales y total desconocido**: sólo se devuelve `ok` si se escanearon
  todos los ficheros autorizados del scope sin omisiones ni recortes. Cualquier
  límite por ficheros, coincidencias, bytes de escaneo o presupuesto de
  respuesta devuelve `partial` con `complete: false`, `omittedCount: null`
  (total de coincidencias no observable) y `reason` estable (`file-limit`,
  `result-limit`, `scan-limit`, `budget` o `range-limit`). Si coexisten causas,
  se informa primero la causa estructural del escaneo (`file-limit`,
  `result-limit`, `scan-limit`) y sólo después el recorte por presupuesto de
  respuesta. `sourceBytes` es la suma de bytes leídos en la petición. No se
  declara ausencia ni éxito cuando el escaneo fue parcial.
- **Presupuestos y concurrencia**: presupuesto obligatorio
  `min(budget.maxResponseBytes, caps.maxResponseBytes)`; `maxFileBytes` por
  fichero; `maxTotalReadBytes` agregado por petición (si se agota antes de un
  fichero se devuelve `partial/scan-limit` con cursor); `timeoutMs` por
  petición con checkpoints antes/después de lecturas, líneas, matches y
  sellado (`blocked/limit-exceeded`, sin entregar ni registrar cursor); y
  concurrencia limitada a `2` operaciones simultáneas por scope **dentro de
  una misma instancia de lector** (`unavailable/busy`); no es un límite global
  entre lectores, procesos ni hosts. El CLI mantiene presupuesto de
  entrada/salida y un único JSON canónico por stdout.
- **Cursores**: estado opaco en memoria del mismo lector (token aleatorio,
  sin criptografía propia), ligado a proyecto, sesión, `contextRef`, digest del
  snapshot, revisión, scope, caps, query, modo y `pathFilter`. Caduca a los
  60 s desde su emisión; token desconocido/alterado, de otra operación o lector
  devuelve `blocked/cursor-invalid`; query/modo/`pathFilter`/scope/caps
  cambiados o cursor expirado devuelve `blocked/cursor-stale`. El mapa está
  acotado a 256 estados (se descartan los más antiguos). El CLI crea un lector
  nuevo por invocación: un `nextCursor` de CLI no continúa en otra invocación.
- **Ficheros excluidos y seguridad**: el lector sólo admite rutas del
  manifiesto dentro de scope y rechaza rutas sensibles/binarias/traversal/
  symlinks/hardlinks/cambios igual que GW.1. Los errores no exponen raíz,
  stack, rutas privadas ni contenido denegado; no se devuelven coincidencias
  de ficheros no listados ni se registran secretos. Las pruebas cubren
  coincidencias masivas, Unicode/CRLF, líneas largas, regex costosa, límites,
  cursores caducados, cambio de revisión, archivos excluidos y ausencia de
  shell/red/MCP/Repomix/`eval`.

### Esqueleto AST TypeScript/Angular/Nest (#267)

`skeleton` reutiliza íntegramente el contrato GW.1, el lector autorizado y la
misma política de rutas, snapshot sellado, TOCTOU, contenido no confiable y
límites. No hay un segundo lector ni se relajan controles: el fichero se lee
por `snapshot.read` (manifiesto SHA-256, tamaño, inodos, mounts y texto seguro)
y después se analiza sintácticamente con el parser oficial de TypeScript.

- Extensiones admitidas: `.ts`, `.tsx`, `.mts`, `.cts` (incluido `.d.ts`). Una
  extensión no soportada, como `.html`, devuelve
  `unavailable/unsupported-language` sin inventar esqueleto.
- Sólo se usa el AST sintáctico: **no** se crea un `Program`, no se resuelve
  `tsconfig`, imports, tipos, rutas ni plantillas, y no se ejecuta código,
  decoradores, configuraciones ni plugins del snapshot. Un `@Component` con
  `templateUrl` conserva la referencia textual en el decorador (firma exacta o
  truncada explícita); la plantilla externa **no se lee implícitamente**. El
  fallback exacto autorizado es un `slice` explícito sobre la ruta de plantilla
  si está en el manifiesto y scope del operador; si no, falla cerrado.
- Símbolos extraídos de forma determinista y ordenados por offset: `import`
  (declaraciones de import con módulo e `ImportEqualsDeclaration`), `export`
  (re-exportaciones/export assignment), `type`, `interface`, `class`,
  `property`, `method` (constructores/incluye overloads y accessors),
  `function` (declaraciones, overloads y variables función) y `decorator`
  estructural (clase, método, propiedad y parámetro). Los miembros de
  clase/interfaz se emiten con su propio rango, incluidas firmas de llamada/
  construcción de interfaz (`call`/`construct`); no se desciende al interior de
  cuerpos de función. Las declaraciones `Routes`/`Route[]`/`Array<Route>`
  (también `as`/`satisfies`) emiten propiedades de ruta observables con claves
  conservadoras (`path`, `component`, `canActivate`, `children`,
  `loadComponent`, etc.; valores complejos como funciones quedan sólo en
  cabecera y se recuperan por slice). La forma abreviada `{ path }` conserva la
  referencia textual `path` sin evaluarla. Los alias sintácticos de imports
  `@angular/router` (`Routes`/`Route`) y `@angular/core`
  (`input`/`output`/`model`/`inject`), incluidos namespace imports, se mapean
  sólo por su declaración de import: homónimos locales sin import Angular no se
  infieren. Las propiedades de clase o variables con llamadas Angular
  `input`/`input.required`/`output`/`model`/`model.required`/`inject` sin
  funciones internas conservan la llamada estructural completa (por ejemplo
  `inject(Service)` declarado, sin resolver módulos ni ejecutarlo); si contienen
  funciones o exceden el límite quedan en cabecera omitida. No hay resolución de
  imports ni inferencia de tipos.
- En inicializadores de variables de nivel superior, una referencia literal
  relativa en `import(...)`, `require(...)` o el patrón
  `createRequire(__filename)(resolve(__dirname, ...))` (con imports de valor
  nombrados de `createRequire` desde `node:module` y de `resolve`, sin asumir
  de qué módulo proviene ni cómo funciona este último) conserva una ancla
  adicional `other` / `module-reference-candidate`. La firma y los offsets
  contienen sólo el literal exacto; sin argumentos ajenos, rutas absolutas,
  expresiones calculadas, escapes ni descenso a cuerpos. Es una pista
  sintáctica (incluidos posibles homónimos de `require` o resolvers propios), no prueba de
  resolución, binding, dependencia ejecutada ni ausencia de otras relaciones.
  No usarla para excluir pruebas. Está sujeta al mismo scanner, presupuesto,
  caché y scope de los demás símbolos.
- Cada símbolo incluye `startLine`/`endLine` 1-based reales según el modelo de
  líneas compartido con `slice` (CRLF/LF/U+2028/U+2029 sin normalizar bytes),
  `startOffset`/`endOffset` en bytes UTF-8 del fichero, `signature` con un
  tramo exacto del fuente (sin reformatear ni ejecutar), `omittedBody` explícito
  y `signatureTruncated: true` cuando la firma supera 2048 caracteres. Un
  cuerpo, inicializador o firma truncada nunca se presenta como completo: se
  recupera con `slice` indicando `sourceDigest = fileDigest` y el rango de
  líneas u offsets UTF-8 del símbolo, con revisión y digest del snapshot.
  `export default`/`export =` conserva la referencia segura de `export default
  handler;`; para arrow/función por defecto conserva parámetros, retorno y
  decoradores y corta al inicio del cuerpo (`omittedBody: true`) sin emitir
  implementación. Los bloques `static` y sentencias no admitidas emiten sólo
  cabecera AST: `static {` o un keyword estructural permitido (`if`, `debugger`,
  etc.) con `omittedBody: true`; si el primer lexema es un literal o una
  expresión no estructural se omite la emisión y se marca `partial/result-limit`
  con `omittedCount: null` en vez de proyectar el literal. Nunca se proyecta un
  cuerpo entero como firma y el slice recupera el original exacto. Los nombres/firmas usan lexemas originales del
  fuente (no se decodifican escapes de literales) y el texto final de nombres,
  firmas, docs y decoradores se valida con la política defensiva compartida de
  fragmentos: si una proyección resulta insegura se devuelve
  `blocked/unsafe-content` sin relajar los controles GW.1.
- `includeDocs=false` (por defecto) no adjunta comentarios a la firma; los
  comentarios con invariantes, contratos o seguridad del fichero permanecen
  intactos en el fuente y en cualquier `slice` exacto, no se eliminan ni se
  convierten en código. `includeDocs=true` adjunta sólo el bloque de comentarios
  inmediatamente anterior al símbolo, acotado al mismo límite de firma y sin
  quitar comentarios del original.
- No hay verificación semántica: los imports no se resuelven y las referencias de
  plantilla/DI/selector/standalone/inputs/outputs son observables sólo como
  texto sintáctico exacto de firmas y decoradores.
- Parse errors (`sourceFile.parseDiagnostics` no vacío o excepción contenida
  del parser) devuelven `blocked/parse-error` sin esqueleto inventado ni
  detalles; el cliente puede usar el fallback exacto por `slice` si la política
  lo autoriza. Los errores no exponen stack, ruta raíz ni fragmentos del
  contenido.
- Antes de parsear hay una preadmisión determinista con el scanner oficial de
  TypeScript que sólo acota el número de lexemas (100 000) y el deadline; **no**
  infiere sintaxis ni cuenta delimitadores dentro de literales regex/plantillas,
  de modo que TypeScript válido con paréntesis en regex no se rechaza. Tras
  parsear, la proyección recorre el AST de forma iterativa y acotada con
  profundidad total 64 y 20 000 nodos (`blocked/limit-exceeded` si excede; prueba
  con genéricos anidados). La extracción tiene checkpoints de deadline
  cooperativos entre sentencias/miembros/símbolos y tras sellar; el parser
  oficial es síncrono y no se puede expropiar, cancelar ni garantizar una
  profundidad máxima de pila sin cambiar el contrato GW.1, por lo que **no** se
  promete timeout duro ni límite de profundidad del parser: los límites de
  lexemas acotan el coste, las excepciones del parser se contienen como
  `parse-error` y la cota real se aplica sobre el árbol ya parseado. El deadline
  se revalida después del sellado incluso cuando no hay símbolos, para no
  entregar respuestas expiradas.
- Límites y ampliación: máximo 256 símbolos por página y 2048 símbolos
  extraídos por operación; presupuesto obligatorio por petición y
  `min(budget, caps.maxResponseBytes)`. Si todo el rango de símbolos cabe se
  devuelve `ok`; si el presupuesto limita se pagina con `nextCursor` ligado a
  proyecto/sesión/`contextRef`/snapshot/revisión/scope/caps/ruta/`fileDigest`/
  `includeDocs` y siguiente índice, o `blocked/budget-too-small` si ni un símbolo
  cabe. Cualquier firma truncada, omisión por límite o exceso de extracción
  deja la respuesta en `partial/result-limit` y nunca en `ok`. `omittedCount`
  tiene una unidad estable: en paginación pura por presupuesto es el número de
  símbolos pendientes extraídos; cuando hay truncación/desbordamiento
  heterogéneo o el total no es observable se usa `null` (nunca se mezclan
  unidades). El cursor es estado opaco en memoria del mismo lector; usar un
  cursor desconocido, de otra operación o lector o alterado falla
  `blocked/cursor-invalid`, y cambiar `includeDocs`, ruta, fichero o
  configuración ligada falla `blocked/cursor-stale`. Fuente o manifiesto
  cambiados se detectan por el lector y devuelven `unavailable/stale-source` o
  `blocked/snapshot-mutable`.
- El CLI de fixtures mantiene el preview sin continuación: cada invocación crea
  un lector nuevo y un `nextCursor` de `skeleton` o `slice` no sirve en otra
  invocación CLI.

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

El modo fixture acepta `--stdin` (o `--help`); no hay argumento de fichero, comando,
shell, URL ni red. Por éxito escribe por stdout un único JSON canónico con LF
final y métricas exactas. Por error de entrada/configuración escribe por stderr
un JSON seguro con `status: "blocked"`, `code`, `executionAuthorized: false`,
`networkAuthorized: false`, sin rutas ni fragmentos de contenido, y sale con
código 1. La configuración y la salida son datos locales privados del
operador; no deben commitearse ni enviarse a un modelo sin revisión.

### Consola del runtime: concesión real

Desde un checkout/runtime DI verificado por el operador, la misma concesión
privada y sellada que usa MCP puede consultarse sin abrir otra sesión MCP:

```bash
cd apps/api
# Usar únicamente una concesión ya configurada y verificada por el operador.
# DI_MCP_ENABLED=true, DI_MCP_GATEWAY_DIR y DI_MCP_GATEWAY_SHA256
# se suministran por el entorno privado de arranque, nunca en el JSON.
node --import tsx src/context-gateway-cli.ts --grant-stdin < private-request.json
```

La entrada contiene **sólo** una solicitud v1 (por ejemplo, la propiedad
`request` del ejemplo anterior, no su configuración). Se admiten `skeleton`,
`search`, `slice` u `output` únicamente si la concesión realmente cubre la
operación. Se reutilizan validación de esquema, lector sellado, identidad,
revalidación y serialización canónica del mismo Gateway MCP; observaciones
locales únicamente si ya se configuraron expresamente. No se lee el cwd como
fuente ni se crean concesiones automáticamente. No se invocan shell, API de
modelos o red. Este modo es de una solicitud: no acepta cursores; una salida
parcial puede incluir `nextCursor` pero éste no se puede consumir en otro
proceso. Para paginar, usar MCP persistente o acotar la solicitud inicial.
La fuente sellada mantiene sus restricciones originales de plataforma y
montaje; si no es compatible, se bloquea, no usa un lector alternativo. El
paquete `di` portable aún no ejecuta este runtime; este comando pertenece a
la instalación local verificada de DI. Salida privada, no copiar a repositorios
ni prompts automáticamente.

## Verificación

Antes de editar una entrega nueva, declarar su propio `SCOPE_FILE` siguiendo
[los manifiestos independientes](dogfood.md#manifiestos-independientes-315).
No reutilizar el manifiesto fijo ni modificar declaraciones históricas.

```bash
# SCOPE_FILE: ruta literal del manifiesto propio, declarado antes de editar.
pnpm --silent delivery trace-plan < "$SCOPE_FILE"
pnpm --filter @di/api exec tsx --test \
  src/delivery-context-gateway.test.ts \
  src/delivery-context-gateway-ast.test.ts \
  src/delivery-context-gateway-search.test.ts \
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

## Fuera de alcance GW.3

No hay MCP ni transporte de modelos, no se ejecuta nada, no se leen servicios
locales, no se llama a Repomix y no se registran costes ni métricas nuevas.
El esqueleto AST no ejecuta ni resuelve código/configuraciones/plantillas del
snapshot ni usa verificación semántica o inferencia. La búsqueda no persiste
caché, no ejecuta el repositorio ni usa shell/ripgrep. No se implementan
todavía compactación de salidas de herramientas (#269) ni MCP/caché/
observabilidad (#270); el mismo contrato v1 y lector autorizado quedan listos
para consumirlas.

## GW.5: entrada MCP local (primera entrega #270)

El alcance histórico anterior (GW.1–3) no incluye transporte. La primera
entrega de GW.5 añade la herramienta `context_gateway` en el MCP existente:
una concesión explícita y fijada por SHA-256, snapshots sellados y/o capturas
GW.4 revisadas, cursores ligados al proceso, y una sola respuesta de texto
canónico. Ver [configuración y límites](mcp.md#di-context-gateway-opt-in-270-transporte-inicial).
No modifica los lectores, no ejecuta herramientas ni modelos, no habilita
configuración de IDE y tampoco afirma ahorro de tokens todavía. Caché de
cómputo, métricas UI y piloto específico quedan por validar en entregas
posteriores de #270/#271.

### GW.5 segundo corte: caché de cómputo AST

Cada lector privado mantiene hasta 8 proyecciones AST completas en memoria,
con un límite agregado de 256 KiB de JSON serializado más claves. El lector
está ligado a una única configuración normalizada (scope, revisión, digest,
política, sesión y caps) y al parser del proceso. La clave interna combina
ruta relativa, SHA-256 **verificado en la llamada actual** y opción
`includeDocs`. Se sigue abriendo y leyendo el snapshot sellado, comprobando
permisos, identidad, bytes, digest y política de texto en cada petición.
Un fallo de relectura vacía la caché; el cierre o revocación del grant descarta
el lector. No se reutiliza entre procesos ni se escribe a disco.

Se admiten solamente extracciones completas sin errores o firmas recortadas,
tras el sellado de una respuesta dentro del deadline. La política LRU limita
entradas y bytes; una proyección demasiado grande no se almacena. Se prepara
cada página, se verifica su presupuesto y se crea un cursor nuevo como antes.
Nunca se utiliza un hit como permiso, recibo de memoria del modelo, respuesta
`unchanged`, ni atajo a los controles de seguridad.

`reader.skeletonCacheStats()` devuelve exclusivamente contadores agregados
locales de hits, misses de extracción, expulsiones, invalidaciones, entradas
y bytes serializados. No contiene rutas, identificadores, texto, ni estima
tokens o dinero. No se añade otra herramienta MCP ni se modifica la respuesta
enviada al modelo. Esto optimiza trabajo de cómputo local, **no demuestra
reducción de tokens** por sí mismo; benchmark #271 y piloto real
continúan pendientes.

### GW.5 tercer corte: observación de contexto en la consola

La [configuración opt-in](mcp.md#observación-local-opt-in-de-gw5) permite mostrar
la última respuesta sellada registrada localmente. El panel distingue datos
incompletos, ausencia, caducidad y desconexión. Registra el número de elementos
devueltos (la unidad depende de la operación) y omisiones declaradas, no el
contenido de los elementos. Las magnitudes de respuesta y fuente están en bytes;
los tokens reales permanecen desconocidos. Las estimaciones disponibles son
las heurísticas GW.4, no una comparación de facturas ni una prueba de ahorro.
La evidencia no se agrega entre procesos, no se vincula a agentes y no se
envía por el relay. El impacto real por tarea aceptada y el piloto de IDE
siguen pendientes en #271 y la validación opt-in correspondiente.

### GW.6: benchmark offline y prueba de impacto

Ver [benchmark reproducible de contexto](context-gateway-benchmark.md):
medición de coste de transporte y recall exacto con fixtures pequeños y
largos, búsqueda/rangos, skeleton/ampliación, relecturas y veredictos de
capturas. No representa tokens facturados ni adopción automática. El
piloto real por tarea aceptada sigue pendiente.

### Visor de eficiencia de contexto (#387)

El centro de control de agentes muestra la última observación Gateway antes
del registro de sesiones, sin añadir peticiones de red. La observación local
v2 añade únicamente el tamaño del payload compacto y del estructurado original
para salidas servidas, y el acierto/fallo de cómputo AST de una llamada
esqueleto cuando exactamente un contador del lector privado avanzó. No es un
ratio de caché del proveedor ni una prueba de uso por el modelo. Las
operaciones que no usan esa caché muestran «no aplica»; cuando no existe
incremento verificable, «no observado». El lector nuevo admite registros v1
sin inventar desglose ni caché; el escritor actual produce v2 tras revalidar la
concesión. Un lector/escritor anterior desconoce v2 y falla cerrado: actualizar
DI/cliente de forma coordinada, sin reiniciar otras sesiones ni borrar el
registro para recuperarlo. Se preservan TTL, aislamiento y formato acotado.

La UI distingue entrada (fuente + estructurado), payload de datos y tamaño
serializado de la respuesta. Puede haber menos tokens estimados del payload
y más bytes de respuesta por el envelope. La diferencia de representación
no incluye catálogo MCP, llamadas, relecturas ni consumo del proveedor. No
se vincula el último registro con tareas, sesiones o estrategias nativas no
observadas, ni se afirma ahorro real de tokens/dinero. El historial y
comparaciones por intento se añadirán sólo con fuentes reales y atribución.
