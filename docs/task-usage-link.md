# Vinculación explícita de consumo por tarea: previsualización offline (#186 fase B)

La aplicación actual expone los agregados importados como **unlinked-task**. Los eventos v1 de myopencode contienen un identificador de tarea pseudonimizado por el importador, pero no una identidad DI verificable de proyecto/tarea/intento/sesión, ni una prueba de frescura de la ejecución. Coincidencias de fechas, título, repositorio, rama, rol, modelo o semejanza de consumo no constituyen una vinculación. Los agregados de una tarea pueden incluir muchos agentes e intentos; no pueden convertirse en el medidor de uno individual.

El módulo puro `task-usage-link.ts` prepara y comprueba una **declaración explícita de operador, en previsualización**, sin activar ni persistir una asociación. Usa la importación y snapshots sellados existentes (#13/#80), el plan y reductor de ejecución DI y el validador del registro. No introduce una configuración, endpoint, autoridad ni acceso al PC.

1. Un operador selecciona la identidad opaca del origen (instancia y observación), y la identidad exacta de destino DI (proyecto, tarea, run, intento, rol, sesión, instancia del registro, adaptador y versión). Debe aportar el snapshot importado del origen seleccionado, el bundle verificado y los eventos locales de ejecución, y el registro actual de la sesión seleccionada.
2. `prepareTaskLinkEvidence` exige myopencode-events v1, tarea presente y agregada, sin omisiones y con datos, momento de lectura reciente; valida la proyección y sella el payload actual sin asociación. Reproduce el journal DI para comprobar la identidad de tarea, plan e intento despachado; valida el registro exacto y exige sesión presente (no omitida), binding coincidente, observación declarada/probada, estado no desconocido y heartbeat y snapshot recientes. La evidencia de destino se liga a las revisiones del journal/registro/sesión. No se usa la fecha del origen para buscar una tarea DI.
3. Devuelve únicamente digests de evidencia, selección y destino, para revisar separadamente la declaración. El operador tiene que confirmar expresamente un documento local acotado: `schemaVersion: 1`, `declarations: [{ ...proof, scope: "task-only", kind: "operator-declared", confirmed: true, confirmedAt, expiresAt }]`. Las fechas se expresan UTC ISO con milisegundos, fijadas por el operador. La confirmación debe ser posterior o igual a ambas observaciones y vencer como máximo en 120 s. No se firma ni se genera automáticamente.
4. `previewTaskUsageLink` vuelve a comprobar toda la evidencia y exige igualdad exacta del proof. La modificación del payload, una nueva lectura, revisión del journal/registro, cambio de instancia, versión, sesión, intento o fecha requiere revisar de nuevo. Declara conflicto cuando el conjunto de declaraciones contiene más de una para el sourceKey, la observación independiente de instancia (incluye una copia del mismo origen) o la tarea DI de destino. Una declaración idéntica no equivale a otra cantidad de consumo; no suma ni escribe nada. El alcance del conflicto es el conjunto entregado, no una garantía global de unicidad persistente.

El éxito se llama `operator-declared-task-link-preview`, no «vínculo probado por el origen». `sourceProvenAssociation=false`, `sourceFreshness=not-observed`, `bindingApplied=false`, `attribution=none`, `executionAuthorized=false`. Los importes por run, actor y total cruzado siguen null. No se devuelven IDs originales, etiquetas, rutas, modelos o importes. Cualquier omisión, inconsistencia, ausencia, conflicto o evidencia/confirmación obsoleta conserva unlinked. Leer un fichero recientemente no verifica la actualidad de sus métricas.

Los digests y la reproducción comprueban consistencia estructural, no autentican al operador, al adaptador ni al journal; un registro fixture se etiqueta explícitamente y tampoco puede habilitar asociación externa. Antes de activar la vinculación real, DI necesita una acción local opt-in autenticada, fuentes de journal/registro protegidas, un inventario persistente de declaraciones y conflictos/revocaciones, una política de privacidad y frescura, y una unión explícita al identificador de tarea del origen (idealmente mediante una ampliación versionada del escritor). Solo entonces puede mostrar asociación a nivel tarea declarada, sin repartir ni duplicar los streams native/Go, y sin equiparar el cargo estimado con efectivo o allowance. La API y UI de esta entrega no cambian.

## Inventario privado y acción local autenticada (backend)

El backend añade el almacén privado `task-usage-link-inventory` y la acción local
`GET/POST /api/agents/task-usage/link`; la proyección de consumo sigue
devolviendo `unlinked-task` con la declaración posible descrita más abajo. La acción
está deshabilitada salvo configuración local explícita: modo `single-user` con
contraseña aleatoria, sin `DI_HTTPS_ORIGIN`, mismo origen, cabecera
`x-di-operator-action: 1` en mutaciones y variable `DI_TASK_USAGE_LINK_DIR`
apuntando a un directorio existente, canónico, privado 0700, propiedad del
operador y fuera del checkout. En modo remoto (origen HTTPS configurado) la
lectura devuelve `remote-disabled` y no se muta nada.

Las fuentes de evidencia se leen del disco mediante variables privadas
existentes: `DI_TASK_METRICS_DIR` (eventos myopencode v1, solo lectura),
`DI_AGENT_REGISTRY_DIR` (`registry.json` y snapshot de la instancia seleccionada)
y `DI_DELIVERY_DATA_DIR` / `DI_DELIVERY_AUTHORITY_DIR` (journal de ejecución
verificado de DI). El cliente no envía snapshots, bundles, eventos ni rutas: solo
la selección opaca y, al confirmar o revocar, el documento ya revisado. Cambiar
cualquier fuente, fecha de lectura, revisión del journal o del registro exige
una nueva previsualización. `DI_TASK_METRICS_DIR` aplica la misma política de
canonicalidad que la consulta `task-usage`: ruta absoluta, `resolve` normalizado,
`realpath` canónico, fuera y no ancestro del proyecto; el adaptador vuelve a
comprobar canonicalidad, propietario y modos 0700/0600, por lo que esta
comprobación temprana no amplía el conjunto de directorios aceptados.

`POST /api/agents/task-usage/link` acepta un JSON estricto ≤ 4096 bytes con
`schemaVersion: 1` y `action`:

- `preview` con `selection`: ejecuta `prepareTaskLinkEvidence` sobre las fuentes
  protegidas y devuelve el mismo resultado seguro de la fase B
  (`ready-for-declaration` o `unlinked`), sin escribir ni aplicar nada.
- `confirm` con `confirmation: "confirm-task-usage-link"`, `expectedRevision`
  (CAS del inventario; `null` si está vacío), `sourceReadAt` (el `reviewedAt` de
  la previsualización, ≤ 120 s) y `selection` + `declaration` revisados: vuelve
  a leer las fuentes, exige el mismo `proof`, rechaza fixtures, y persiste la
  declaración explícita `task-only`. Una declaración idéntica activa es
  idempotente; una revocada no resucita; solapamiento con una declaración activa
  por `sourceKey`, observación de origen o tarea DI genera un registro de
  conflicto y responde 409 sin sobrescribir la anterior. Un conflicto idéntico
  no se duplica. Las fuentes se leen y verifican **antes** del lock del
  inventario; el lock solo cubre CAS, conflictos y append para que una lectura
  `GET` no quede bloqueada durante una importación lenta. Las fuentes no están
  bloqueadas: un cambio concurrente después de verificar es un límite TOCTOU
  documentado; la declaración fija el snapshot exacto verificado y nunca afirma
  frescura ni procedencia del origen.
- `revoke` con `confirmation: "revoke-task-usage-link"`, `expectedRevision` y
  `associationDigest`: añade una revocación explícita y conserva la declaración
  como histórico. Es idempotente y no requiere que las fuentes sigan disponibles.

No existe recuperación online ni acción `recover`: un POST con `action:"recover"` se rechaza `400 invalid-request`. `GET` no intenta demostrar si un `writer.lock` pertenece a un proceso vivo o a un crash; nunca lo roba, elimina ni publica un pending ajeno.

**Ventana de confirmación y vigencia del vínculo.** `confirmedAt`/`expiresAt`
acotan la confirmación de evidencia (≤ 120 s, validada al escribir y al leer el
registro). El estado de cada declaración en `GET` se evalúa con `checkedAt`:
`active` mientras no esté revocada y `checkedAt < expiresAt`; pasada esa fecha
es `expired`, que es histórico y **no** se presenta como vigente ni como
`declaredTaskLinkStatus=declared`, y **no** bloquea una nueva declaración por
conflicto. `revoked` prevalece y tampoco bloquea. Declaraciones activas,
expiradas y revocadas siguen siendo solo declaraciones de operador: el inventario
no asume validez ni frescura del origen (`sourceFreshness=not-observed`).

El inventario bajo `DI_TASK_USAGE_LINK_DIR` es append-only con génesis ligado a
la identidad del directorio (dispositivo/inodo/UID), registros JSON canónicos
0600 con cadena de digests SHA-256, secuencia contigua, límite de 512 registros,
32 KiB por registro y 512 KiB totales, lock exclusivo y escritura sin reemplazo.
Un fichero extraño, permiso débil, salto de secuencia o cadena rota falla cerrado
(`unavailable`) sin reparar ni borrar. Un `writer.lock` o `.pending-*.json`
residual deja `GET` en `unavailable` de forma ambigua (también puede ser un
escritor activo); no autoriza a borrar archivos ni a recuperar en caliente.
`GET` devuelve solo digests, fechas, estados, contadores e
histórico (`declarations`, `conflicts`, `revocations`, `history`), nunca rutas,
IDs originales, etiquetas, modelos ni importes. `declaredTaskLinkStatus` permite
a un consumidor de mediciones comprobar igualdad exacta de `proof` y devuelve
`declared`, `expired`, `revoked` o `none` sin inferir ni repartir streams;
`bindingApplied`, `sourceProvenAssociation` y `executionAuthorized` siguen en
`false`, `attribution` en `none` y `runUsage`/`actorUsage`/`crossStreamTotal` en
`null`.

**Códigos HTTP seguros.** El guard responde `401/403` para autenticación,
origen, cabecera de acción o ruta POST deshabilitada. En errores de acción el
cuerpo es `{status:"rejected", reason:<enum>}` sin detalles privados: `400` para
solicitud inválida/selección inválida; `403` para fixture no publicable; `503`
para inventario o fuente no disponible (los estados `not-configured` y
`remote-disabled` del servicio también se mapean a `503` si llegan al
controlador); `507` cuando el inventario está lleno; `409` para CAS, conflictos,
declaración inválida/obsoleta/expirada/revocada o evidencia no coincidente.

**Agotamiento del inventario.** Al llegar a 512 registros o 512 KiB las
escrituras fallan cerrado con `inventory-full` (`507`); los registros no se
borran, compactan ni se reescriben automáticamente, y las revocaciones/conflictos
también ocupan plaza. Procedimiento explícito: conservar intacto el directorio
actual como archivo histórico (no borrar ni editar), crear fuera del checkout un
directorio nuevo vacío 0700 propiedad del operador, cambiar explícitamente
`DI_TASK_USAGE_LINK_DIR` a ese directorio y reiniciar la API de forma
controlada por el operador. Los vínculos del archivo antiguo no se fusionan; no
hay compactación implementada.

**Recuperación offline segura (sin recuperación online).** Ante `GET`
`unavailable` no se debe asumir que el lock sea residual ni ejecutar recuperación
concurrente: puede haber un escritor vivo, un crash durante génesis/registro o
un pending duplicado. Procedimiento explícito sin tocar procesos ajenos:

1. El operador detiene por sus propios medios la API/procesos DI que usen el
   directorio (DI no detiene ni inspecciona procesos de otros) y conserva el
   directorio original intacto como evidencia; opcionalmente hace una copia de
   respaldo privada.
2. Crea fuera del checkout un directorio destino nuevo, vacío, 0700, propiedad
   del operador y disjunto del origen.
3. Ejecuta desde la raíz del repo la CLI offline local:
   `pnpm --silent delivery task-link-rebuild --source /abs/source --destination /abs/dest --confirm rebuild-task-usage-link-offline --execute`.
   La herramienta solo lee el origen (no adquiere lock, no borra lock/pending,
   no modifica ni crea archivos en el origen) y escribe una copia validada en el
   destino con una identidad/génesis nuevos; los registros históricos conservan
   sus bytes y cadena exactos.
4. Evidencia admitida: estado limpio; copia/hardlink duplicado de un registro o
   génesis ya publicado (`ignored-duplicate-pending`, sin duplicar); pending de
   registro siguiente válido (`completed-pending`); pending válido de génesis
   sin publicar tras crash inicial (`completed-genesis-pending`); pending sin
   lock solo si su contenido es inequívoco y encaja con la cadena existente.
   Pending inválido, ambiguo, múltiple, archivo extraño o destino no vacío
   fallan cerrado sin modificar origen ni destino. La salida indica `status:
   "rebuilt"`, `sourcePreserved: true`, `action`, `sequence` y `revision`.
5. Tras verificar el destino, el operador cambia explícitamente
   `DI_TASK_USAGE_LINK_DIR` al destino y reinicia la API de forma controlada. El
   directorio origen se conserva como archivo histórico (lock/pending incluidos);
   no hay limpieza, fusión ni borrado automáticos. Si el rebuild falla a mitad
   de escritura del destino, el origen sigue intacto y el destino parcial se
   descarta creando uno nuevo vacío; no se reutiliza.

## Proyección honesta en consumo por tarea y consola

`GET /api/agents/task-usage` añade `linkDeclarations` (estado del inventario:
`ok`, `not-configured`, `remote-disabled` o `unavailable`) y, por cada tarea,
`declaration` con `status`, `match`, `declarationPersisted`, `conflictAttempt`,
`sourceInstanceVerified: false`, `bindingApplied: false` y
`attribution: "none"`. El estado de consumo (`status`/`snapshot`) y el del
inventario (`linkDeclarations.status`) son independientes. La coincidencia usa solo
`sourceObservationDigest`: digest de `{adapter, observation}` donde
`observation` es el `taskId` opaco de la proyección myopencode. Ese digest no
incluye la instancia de origen (`sourceInstanceId`), por lo que una coincidencia
no demuestra que la fuente actual sea la instancia declarada: se presenta como
posible declaración explícita de operador, nunca como vínculo verificado.
Tampoco se usa la fecha, el título, el rol, la sesión ni el importe para
inferir o ampliar la coincidencia, y no se reparten ni duplican streams.

Estados por tarea: `absent` (inventario legible sin coincidencia ni intento
conflictivo), `not-configured` (sin autenticación local o sin
`DI_TASK_USAGE_LINK_DIR`), `unreadable` (inventario no disponible, con
lock/pending o corrupción; el consumo sigue mostrando tareas), `expired`,
`revoked`, `possible-declaration` (coincidencia activa por digest de
observación) y `ambiguous`. `possible-declaration` es un literal distinto de
`declaredTaskLinkStatus=declared`: este último exige igualdad exacta de todo
el proof, mientras que la proyección solo compara el digest de observación y
nunca afirma prueba exacta de vínculo. `ambiguous` cubre varias coincidencias
activas, cualquier conflicto registrado contra una declaración activa (aunque
el conflicto se deba a `targetTaskDigest` u otro campo y el intento tenga otro
`sourceObservationDigest`), una observación que solo aparece en un intento
conflictivo sin declaración persistida (no se presenta como `absent`) y un
histórico mixto de declaraciones expiradas y revocadas sin activa (no se elige
una parte del histórico). `match: "observation-digest-only"` no implica una
declaración persistida: para un intento conflictivo sin declaración,
`declarationPersisted` es `false` y `conflictAttempt` es `true`; para una
declaración persistida (aunque sea ambigua), `declarationPersisted` es `true`.
La UI usa esos campos para distinguir el intento conflictivo sin declaración
persistida de la ambigüedad con declaración. El binding de consumo sigue siendo
`unlinked-task` y la atribución `source-task-only`; `sourceInstanceVerified` es
siempre `false`.
El inventario se relee en cada `GET` con el `checkedAt` actual, de modo que
una expiración o revocación se refleja aunque la proyección de métricas esté
en caché de 60 s; si el inventario es ilegible no se cae el consumo ni se
expone ruta, digest de prueba, ID original, etiqueta, modelo o importe.

`GET /api/agents/task-usage/link` solo lee el inventario en modo
`single-user` local autenticado con `DI_TASK_USAGE_LINK_DIR`; sin credencial
en `single-user` responde `401`, en modo `local` devuelve `not-configured`
sin abrir ni listar el directorio, y con origen HTTPS responde
`remote-disabled`. La consola muestra el estado de declaración fuera del
bloque de snapshot y deriva el estado del inventario solo de
`linkDeclarations.status`, separado del estado de consumo (`feed.status`):
`not-configured`, `unavailable` y `remote-disabled` tienen mensaje propio,
un inventario `ok` sin snapshot de consumo no se muestra como ausencia ni como
`DI_TASK_USAGE_LINK_DIR` sin configurar, y nunca se presenta falsa ausencia
(`absent`).

Las fuentes pueden haber cambiado después de confirmar la declaración y el
inventario no verifica frescura ni procedencia del origen. La consola etiqueta
el estado como posible declaración explícita por digest (no prueba exacta de
vínculo), con instancia de origen sin verificar y binding sin cambios, y no
atribuye el consumo a ningún agente o sesión. La verificación exacta de
instancia requeriría una identidad de fuente verificable opt-in en el
escritor/importador, todavía no disponible.

Límites y pendientes: la frontera de confianza es el UID/operador local y el
inventario no protege frente a un proceso hostil del mismo UID ni detecta
rollback completo del directorio sin una copia/pin externa. La identidad de
tarea del origen sigue siendo un identificador pseudonimizado del importador y
la vinculación es una **declaración de operador**, no una asociación probada por
el origen; falta la ampliación versionada del escritor de myopencode para una
identidad DI verificable. Esta entrega no activa fuentes privadas reales ni lee
el PC del operador; solo proyecta el inventario persistido de forma honesta y
acotada en la consola existente.
