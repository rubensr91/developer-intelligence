# #169 fase B.1 — previsualización local de una primera renovación

## Reserva preventiva de capacidad

El worker reserva las últimas 20 plazas verificadas del mailbox para
responder solicitudes de diagnóstico autenticadas y válidas. A partir de
ese umbral no publica cambios de estado espontáneos ni crea reservas para
ellos; sigue comprobando solicitudes, deduplicación, expiración y cooldown.
Un resultado incierto conserva su reserva, sin reenvío. Con capacidad cero
ningún tipo de mensaje obtiene autorización de envío.

`di-up status` informa `diagnostic-mailbox-near-capacity` como degradado
y `diagnostic-mailbox-capacity` como bloqueado. La cifra requiere observación
reciente del worker: si caduca o falta, el estado es no verificado, no
saludable. Este mecanismo no reserva físicamente comentarios frente a otros
escritores, no amplía límites y no implementa la renovación B.4.

El límite independiente de 20 informes ya se eliminó (#170). Cada buzón
admite hasta 200 comentarios y el diario conserva hasta 100 reservas durables
por binding, con un máximo de 16 KiB serializados de diario. La capacidad
anunciada es el mínimo entre comentarios libres observados, posts restantes
y nuevas reservas que caben de forma conservadora en esos bytes, incluida la
lista ancestral de una época activada. Se dimensiona cada nueva reserva con
el ID y digest máximos permitidos, separador JSON y longitudes máximas del
contador, huella y timestamp. No supone que otros escritores dejen libres
los comentarios, ni que todas las futuras solicitudes tengan IDs cortos.
Si ese margen es cero se bloquean los envíos; los últimos 20 slots
conservadores quedan para solicitudes autenticadas, no para avisos
espontáneos.

Ejemplo reproducible con fixture, no una medición de PC: 100 ancestros con
IDs de 63 caracteres ocupan 15.203 bytes en el diario v2 recién activado.
Aunque el contador nuevo sea cero y el buzón esté vacío, sólo quedan siete
reservas de tamaño máximo (antes se anunciaban 100). Un diario v1 sin
ancestros mantiene sus 100 slots incluso con IDs máximos. La corrección no
amplía límites ni cambia el formato; para disponer de más capacidad real
tras renovar habrá que migrar el presupuesto serializado y sus lectores de
forma versionada, sin olvidar ancestros ni reducir la retención.

Una renovación no debe borrar el diario antiguo ni reutilizar su buzón. Esta fase aporta un
**planificador offline de solo lectura**, no la activación del siguiente
worker ni la creación automática de repositorios, ramas, PR o permisos.
No logra aún continuidad más allá de la capacidad; prepara sus condiciones
de seguridad y pruebas.

## Preparación explícita

El operador conserva el config anterior y el directorio privado que contiene
el diario v1 real `di-relay-diagnostic-journal.json`. Detiene el worker propio
y cualquier envío concurrente; **no** borra locks desconocidos. Prepara por
separado un config nuevo para un buzón distinto que haya autorizado en el
mismo repo privado, con misma App, instalación, identidad del agente, Dot,
sesión/tarea/run/intento y ruta de clave de firma. El número PR y mailboxId
deben cambiar ambos; no sustituir el config anterior ni reciclar el binding.

Escoge explícitamente un directorio nuevo, vacío y privado (0700), distinto
y disjunto del directorio de logs, diario viejo y checkout. Los snapshots del
doctor tienen un directorio propio (`$STATE/di-doctor-state`, 0700 en `di-up`)
separado del diario/marcadores/grant (`$STATE/di-diagnostics`): el supervisor
recibe `--diagnostic-dir` para los snapshots y `--journal-dir` para la guardia
de rotación, y el worker lee los snapshots con `--doctor-state-dir` (por
defecto `--state-dir`) mientras abre y escribe el diario en `--state-dir`. Si
una activación deja los directorios fuente del diario en `0500`, los
snapshots/locks del doctor no se rompen; en cambio las revocaciones/grant que
permanecen en `di-diagnostics` no pueden escribirse y quedan no verificadas o
degradadas, sin moverlas al estado del doctor. Esta separación no activa la
rotación real ni cierra #169. Los snapshots antiguos guardados en
`di-diagnostics` no se migran: el siguiente arranque supervisado los crea en
`di-doctor-state`, y la limpieza del histórico es manual. `di-doctor-state`
tampoco está incluido todavía en el `rotationLease`/`guardInput` de la guardia
de arranque; no se promete protección de rotación sobre ese directorio. Si el primer
worker guardó el diario en el directorio de diagnósticos, puede indicarlo
como ambos `--state-dir` y `--prior-journal-dir`; los futuros diarios deben
estar separados de los logs. La implementación no crea directorios ni
archivos. Requiere rutas absolutas canónicas, propietario local, archivos
privados regulares (sin symlinks/hardlinks), y vuelve a comprobar ausencia
de los locks de diagnóstico/salida antes y después de leer.
El diario previo tiene que existir y contener reservas reales, no una
instancia vacía fabricada. No se lee el archivo de clave de firma.

Desde `apps/api`, tras instalar dependencias (usando su instalación de tsx):

```bash
node --import tsx ../../.github/scripts/di-diagnostic-rotation.mjs \
  --state-dir /ruta/privada/logs \
  --prior-config /ruta/privada/control/prior.json \
  --prior-journal-dir /ruta/privada/epoch-anterior \
  --next-config /ruta/privada/control/next.json \
  --next-journal-dir /ruta/privada/epoch-nueva \
  --plan
```

El resultado incluye solo conteo anterior, digests de configs, diario y
bindings, huella del plan, y flags `providerVerified:false`,
`executionAuthorized:false`, `externalNetworkUsed:false`.
No imprime rutas, mensajes ni IDs de solicitudes; la huella también incluye
rutas y objetos de directorio local comprobados. Las rutas pueden ser
sensibles incluso bajo hashes; conservar la salida en privado.
`verifyDiagnosticRotationPlan` relee el estado y exige la misma huella;
cualquier cambio del diario/config/directorio invalida esa propuesta.
`checkDiagnosticRotationRequest` prueba una envolvente declarada del nuevo
binding contra IDs reservados del diario anterior: repetir el ID se bloquea
aunque el digest cambie al cambiar el binding. Una ID nueva solo es
`unverified-candidate`, nunca una orden, confirmación ni permiso de envío.

## Límites deliberados y fase siguiente

Esta fase solo planifica el primer cambio desde un diario v1; si hay marca
de época o retiro previa, bloquea. **No hay nueva opción de arranque del
worker**, no se modifica su ruta habitual ni se crea un diario vacío para
enviar mensajes. Un preview es una observación local de un instante, no
un lock ni una aprobación. No demuestra visibilidad o identidad remota
del nuevo PR ni que su buzón esté libre: esas verificaciones corresponden
al transporte autenticado existente antes de enviar.

La activación futura requiere una transición durable con consentimiento:
adquirir locks del anterior y nuevo worker, verificar de nuevo los digests,
validar el nuevo proveedor, retirar el origen sin modificar su diario,
conservar historial de todos los bindings/IDs y cooldowns, impedir reinicios
o forks del anterior, y reconciliar incertidumbre por caídas entre marcas
sin borrar nada ni volver a enviar. Hará falta probar esa transición
y reanudación, además de todas las reservas ancestrales. Hasta entonces
el límite operativo existente sigue intacto, no se afirma que la
renovación esté completada, ni se solicita ampliar permisos. No usar la
previsualización para sortear límites de #119/#167 o iniciar otro worker
en un directorio vacío con el mismo binding.

## Fase B.2 — contrato offline de transacción y recuperación

El módulo `apps/api/src/delivery/diagnostic-rotation-transaction.ts` prepara
la representación serializable de un historial de transición inmutable,
no un servicio de renovación. **No escribe archivos ni marcas de retiro, no
adquiere locks, no verifica que un worker esté realmente retirado, no toca
la configuración de ejecución y no arranca ningún proceso.** Tampoco crea
mailboxes, consulta al proveedor, lee claves o soluciona la falta de permiso
operativo. La CLI B.1 sigue siendo exclusivamente una previsualización.

Cada transición tiene cuatro registros consecutivos hash-encadenados:

1. `intent`: huella exacta del plan B.1 y consentimiento explícito por
   digest externo, identidad del proveedor/App/instalación declarada,
   binding anterior y nuevo, bytes UTF-8 exactos del diario anterior
   (incluidos whitespace y todas las reservas). Debe coincidir con
   los digests y contadores de plan B.1. No contiene rutas ni claves.
2. `retirement-evidence`: declaración del operador de que se retiró el
   origen y se bloqueó su reinicio, vinculada al mismo diario intacto
   y al intent. No constituye prueba verificada de retiro.
3. `destination-evidence`: declaración del operador de que el destino
   está preparado, aún sin arrancar. Requiere el diario v1 propuesto
   del nuevo binding, cero posts y reservas nuevas, herencia exacta del
   timestamp de último post y fingerprint de origen. No se resetea
   el cooldown; los IDs y digests de origen permanecen en el intent.
4. `reconciliation-evidence`: declaración de revisión de retención y
   destino exacto, con todos los hashes correlacionados.

`appendDiagnosticRotationRecord(records, pinnedHead, event)` construye un
registro JSON canónico y devuelve su SHA-256 encadenado. Solo acepta el head
fijado externamente, no actualiza un archivo ni resuelve la concurrencia.
`inspectDiagnosticRotationTransaction(records, pinnedHead)` inspecciona el
prefijo validado. Todos los estados, incluido el último, devuelven
`evidence:caller-declared-unverified`, `retirementVerified:false`,
`executionAuthorized:false`, `automaticActivation:false` y
`automaticReplay:false`. Un head externo es imprescindible: no se puede
deducir completitud a partir de una cadena local coherente pero truncada.

| Prefijo tras una caída | Revisión necesaria antes de seguir |
|---|---|
| Sin intent | Consentimiento y plan explícitos |
| Intent | Verificar estado de retiro del origen |
| Retiro declarado | Verificar preparación del destino |
| Destino declarado | Reconciliar evidencia de retención |
| Reconciliación declarada | Gates independientes de activación, todavía bloqueada |
| Record parcial, falta de evento, head antiguo/incorrecto o fork | Rechazo; investigar sin replay |

El contrato conserva en cada intent el JSON exacto del diario previo,
incluidos IDs/digests de reservas inciertas, y exige los mismos principales,
repo/App/instalación, sesión/tarea/run/intento en la cadena. Una nueva época
solo puede proceder del destino previo declarado reconciliado, con diferente
PR, mailbox y config nunca antes vistos, y timestamp de último post mayor.
La inspección de solicitudes del destino bloquea coincidencias con **cualquier
reserva ancestral**, aunque cambie el digest de envolvente: una ID fresca
sigue siendo candidata no verificada incluso tras reconciliación declarada.
Se prueban cadenas sintéticas de varias renovaciones; límite de evidencia
ocho transiciones/32 registros, sin convertirlo en cuota adicional de posts:
el límite real sigue siendo el del mailbox verificado. Debe revisarse la
retención antes de alcanzar ese límite; nunca se trunca o borra la cadena.

**Siguiente fase obligatoria:** un escritor durable debe tomar locks
exclusivos de todos los actores relevantes, revalidar el plan real justo
antes de cualquier mutación, persistir únicamente por creación exclusiva,
fsync de registro y directorio, fijar head independientemente y detectar
fallos entre esas operaciones. Estos registros son el protocolo que ese
escritor validará; este módulo no implementa persistencia, recuperación
automática ni transición de dos directorios. La prueba de retiro tiene que
corroborar el bloqueo real del worker antiguo (incluidas revisiones antiguas)
y el de activación verificar identidad, capacidad y visibilidad del nuevo
proveedor por el transporte autenticado existente. Sin integrar estos gates
en el arranque real, **no usar un nuevo directorio vacío como renovación** ni
declarar el servicio operativo. Toda evidencia de retiro/destino que se
presenta aquí sigue siendo declarada, sin autoridad.

## Integración de B.1, B.2 y B.3 offline

La [fase B.3, escritor durable de evidencia](diagnostic-rotation-store.md)
implementa la persistencia del protocolo B.2 mediante pin externo exacto,
creación exclusiva, fsync y bloqueo conservador ante fallos. B.1 sigue
siendo un planificador de solo lectura y B.2 un protocolo declarativo puro;
B.3 solo escribe el almacén privado de evidencia seleccionado expresamente.
Los tres se entregan juntos para que sus contratos sean coherentes y
probables sin tocar el worker ni la ruta de envío.

La fase B.4 operativa **permanece pendiente**: verificar y retirar de verdad
el worker anterior, bloquear su reinicio, comprobar el nuevo mailbox y su
autoridad/capacidad con el transporte existente, integrar reservas y
cooldowns ancestrales en el proceso nuevo, y reconciliar incertidumbre sin
replay. La persistencia de declaraciones no acredita que se ejecutasen esas
acciones. Ninguna de B.1/B.2/B.3 autoriza la renovación operativa de un
mailbox, un envío, un proceso o una ejecución externa. Los locks de evidencia
B.3 no son locks de workers. No se debe declarar #169 cerrada ni cambiar
manualmente el diario/binding para superar el límite real de comunicación.

## Fase B.4 offline — conmutación durable, exclusión OS y deduplicación ancestral

`apps/api/src/delivery/diagnostic-rotation-activation.ts` implementa un corte
**offline** de la conmutación que faltaba entre B.1–B.3 y el worker real. No
expone CLI, no lee la clave de firma, no contacta con GitHub, no arranca ni
detiene procesos y no modifica la configuración de ejecución ni `di-up`. Sus
funciones operan sólo sobre directorios privados seleccionados y devuelven
`providerVerified:false`, `executionAuthorized:false` y
`externalNetworkUsed:false`; ejecutarlas no demuestra autoridad remota.

### Exclusión por inodo estable (sin borrar locks por nombre)

`apps/api/src/delivery/directory-lock.js` toma un lock exclusivo no bloqueante
`flock(2)` sobre los **inodos de directorio existentes** de origen, destino y
directorios padre de ambas configs, en orden estable. No crea ni elimina
archivos de lock por nombre: el inode permanece estable y la liberación es
sólo cerrar el descriptor; el kernel libera el lock si el proceso termina,
incluso abruptamente. Antes de mutar, la primitiva ejecuta una autoverificación
de exclusión real mediante `flock` de util-linux sobre dos descriptores del
mismo directorio. Si el comando no existe, falla, no devuelve la exclusión
esperada o el inodo cambia durante la adquisición, la operación se bloquea
**antes de cualquier mutación**. El entorno soportado para activación,
reconciliación y gates runtime es Linux/POSIX local con `flock` verificado;
no se admite NFS/almacén distribuido ni protección frente a un proceso
hostil del mismo UID.

`activateDiagnosticRotation` y `reconcileDiagnosticRotationTransition`
adquieren exactamente el mismo conjunto de locks de directorio y lo mantienen
durante toda la verificación y mutación. Por ello una transición viva nunca
es adoptada por reconciliación: ésta falla sin modificar nada mientras el
proceso de activación mantiene el lock; tras una terminación abrupta, el
kernel libera el lock y reconciliación sólo puede completar los prefijos
exactos reconocidos. Los locks de directorio y los marcadores inmutables no
se eliminan en ninguna liberación, de modo que liberar no puede borrar el lock
de otro escritor. Los locks de path legacy (`*.send.lock` o
`di-relay-diagnostic-journal.lock`) se rechazan y preservan sin borrarlos.

### Marcadores de handoff y runtime

- La activación escribe primero marcadores inmutables de rotación pendiente
  junto a **ambas** configs (`*.rotation-pending.json`) y un marcador durable
  de transición en el destino (`di-relay-diagnostic-transition.json`). Retiene
  de forma permanente el `*.send.lock` de la config origen y
  `di-relay-diagnostic-journal.lock` en los directorios fuente con el token de
  la transición, publica `di-relay-diagnostic-retired.json` por creación
  exclusiva y fsync, deja los directorios fuente en `0500` y conserva el
  diario previo y todas sus reservas byte a byte.
- El destino recibe el diario materializado `schemaVersion:2`
  (`mode:"activated-diagnostic-journal"`, `posts:0`, `requests:[]`, mismo
  `lastPostAt`/`lastFingerprint` heredados y `ancestors` obligatorio con todos
  los IDs/digests reservados), después el marcador de época
  `di-relay-diagnostic-epoch.json` y, sólo tras su fsync, el marcador
  `*.rotation-completed.json` que referencia el hash del pendiente. Ningún
  lock destino de path se crea ni se libera.
- `relay-local-cli`, MCP y el envío del worker (`withLocalRelaySendLock`)
  usan el lock de directorio del padre de config, rechazan locks legacy y
  exigen que un pendiente de rotación tenga su completado exacto. Un pendiente
  de origen nunca se completa; un pendiente de destino sin completado bloquea
  envíos hasta reconciliación.
- `lockDiagnosticState` (worker y revocación) usa el lock del directorio del
  diario y rechaza `di-relay-diagnostic-journal.lock` legacy, sin crear ni
  desenlazar archivos. Antes de abrir el diario para escritura, leer la clave o
  crear transporte, el worker ejecuta bajo ese lock
  `assertDiagnosticRuntimeHandoff`: exige transición y época correlacionadas y
  los marcadores pendiente+completado exactos del binding/config destino
  (`configSha256`, `transitionId`, `planDigest`, consentimiento y hash del
  pendiente); en estado legacy exige ausencia de marcadores de rotación. Una
  caída entre época y completado no abre diario, no reserva ni inicia
  transporte: el diario permanece byte a byte y reconciliación sigue siendo
  posible. `openDiagnosticJournal` rechaza directorios retirados, un marcador
  de transición sin época válida (no crea diario vacío), diarios
  `schemaVersion:2` sin ambos marcadores válidos y diarios legacy dentro de
  una época activada. `verifyDiagnosticRuntimeActivation` verifica época y
  transición correlacionadas con identidad de directorio, binding, hashes del
  diario/ancestros/retiro y cooldown heredado; tras nuevos envíos exige que el
  cooldown no retroceda y conserva los ancestros. `diagnosticTick` mantiene el
  cooldown heredado y bloquea cualquier ID ancestral, incluso con digest
  divergente.
- Si la config vive en el mismo directorio que el diario, el worker reutiliza
  el gate de directorio que ya mantiene: `withLocalRelaySendLock` verifica
  identidad actual del inodo, marcadores exactos y ausencia de locks legacy
  (`.send.lock` y `di-relay-diagnostic-journal.lock`) y no intenta un segundo
  `flock` que se auto-bloquearía; un remitente externo sin el gate retenido
  sigue excluido. El planner B.1 y el contrato B.4 aplican el mismo layout:
  configs canónicas con directorio padre privado `0700`, fuera del checkout,
  del destino y de `--state-dir`/`--prior-journal-dir` (que pasan a `0500`);
  si una config está dentro de esos directorios, B.1, activación y
  reconciliación rechazan el layout antes de mutar, y B.1 también exige
  ausencia de marcas de época/retiro/transición en ambos directorios fuente.
  La migración es manual y offline: conservar artefactos, mover la config a un
  directorio de control privado `0700` disjunto y actualizar la ruta explícita;
  no hay migración automática.
- En diagnóstico V2/V3 el worker adquiere el gate cooperativo del directorio
  padre de config (`tryAcquireLocalRelaySendGate`) **antes** de
  `journal.reserve()` y lo mantiene hasta completar el POST. Si otra config del
  mismo padre retiene el gate, el tick devuelve `send-gate-busy` sin reservar
  ni enviar y el diario queda byte a byte intacto; al liberarse, el reintento
  reserva una sola vez y conserva el orden reserva durable antes de POST. Un
  POST fallido o incierto deja la reserva y no se reenvía. El armado y envío
  del piloto V4 (`di-remote-agent-pilot.mjs`, #250) no se modifica y queda
  **fuera de esta garantía de gate previo a la reserva**: su gate se adquiere
  sólo en la llamada de envío; no compartir directorio padre entre config de
  piloto y config de diagnóstico ni ejecutarlo durante una transición.
- `reconcileDiagnosticRotationTransition` sólo completa prefijos exactos tras
  retiro durable (diario ausente, diario exacto presente, época publicada sin
  completado); sincroniza diario/época/marcadores existentes y publica sólo lo
  que falta antes de crear el completado. Un estado parcial, ajeno, sustituido,
  con locks legacy o con marcadores alterados se rechaza sin mutación y sin
  replay. Un estado limpio no se activa implícitamente.

El protocolo B.2 distingue el diario legacy v1 (compatibilidad de evidencia
declarada sin activación) del diario activado v2, para el que exige `ancestors`
exacto; `Recovery` expone `priorJournalVersion`, `nextJournalVersion` y
`ancestralGuarantee` (`none`, `legacy-v1-unspecified`, `activated-v2-exact`).

### Límites y gates operativos pendientes (NO aprobación de producción)

- **Proveedor, supervisor y activación real pendientes:** no se ha verificado
  el nuevo proveedor/PR/identidad/capacidad, no hay arranque rotado positivo
  conectado a `di-up` ni flujo operador de retiro/reinicio (solo la guardia
  negativa descrita abajo), no se ha activado ni retirado ningún
  mailbox/worker real y falta el round-trip real con Dot. `providerVerified`,
  `executionAuthorized`, `automaticReplay` y `automaticActivation` siguen en
  `false`; este corte no cierra #169.
- **Verificación externa de época pendiente:** si se pierden simultáneamente
  en destino el marcador de transición, el de época, el diario y los
  marcadores pendiente/completado de la config, el runtime local no puede
  distinguir un directorio vacío nuevo de una época borrada y volvería a
  crear un diario legacy v1. (Si quedan marcadores de config, el preflight
  bloquea; si quedan época/transición sin diario, también.) El retiro en
  origen no basta como prueba externa: se requiere conservar y cotejar
  externamente el pin/época antes de cualquier activación operativa.
- **Escritores fuera del gate:** el gate de directorio coordina worker,
  `relay-local-cli`, MCP, activación y reconciliación que usan esas rutas y
  esta revisión; copias de config en otras rutas, revisiones antiguas que
  ignoren los marcadores/gate, procesos del mismo UID o almacenes
  compartidos/NFS quedan fuera. `globalWriterExclusion:false`.
- **Incompatibilidad con estados v2 del borrador `c3ff6e0` (nunca
  desplegado):** aquel borrador escribía diario `schemaVersion:2` y época sin
  marcador de transición ni marcadores pendiente/completado de config, y
  usaba locks de path (`journal.lock`/`send.lock`). Esta revisión no adopta ni
  migra automáticamente esos estados: el preflight de worker, reconciliación y
  las comprobaciones de layout los bloquean sin borrar, renombrar ni reparar
  artefactos. Si existen fixtures o evidencias de ese borrador, conservarlos
  intactos y revisarlos manualmente en un procedimiento offline separado.
- **Piloto no cooperante y activación bloqueada:** el armado/revocación del
  piloto (`di-remote-agent-pilot.mjs`, grants y marcadores de estado) no
  consulta los marcadores de rotación, la época ni el gate de configuración;
  la revocación de agente detenido sólo comparte el gate del directorio de
  estado, y su envío no tiene gate previo a la reserva durable. Por tanto no
  se debe ejecutar armado/envío/revocación de piloto durante una transición ni
  compartir padre de config con diagnóstico, y no se debe activar producción
  hasta coordinar ambos ciclos y separar sus marcas; esta entrega no modifica
  #250 ni sus archivos.
- **Auditoría y aceptación:** esto es evidencia técnica local offline, no
  auditoría independiente ni aceptación funcional de Dot; no autoriza
  ejecución, gasto, envío, ampliación de límites ni borrado de diarios/locks.

## Integración offline del supervisor — selección durable de época y reinicio

`apps/api/src/delivery/diagnostic-rotation-supervisor.ts` define el contrato
**offline** que un supervisor futuro deberá cumplir antes de arrancar el
worker de una época rotada. No modifica `di-up`, `di-release-supervisor.mjs`,
el worker, la configuración de ejecución ni `#250`; no lanza ni detiene
procesos, no crea directorios, no lee la clave de firma, no contacta con
GitHub. Los flags `moduleInferenceUsed:false` y
`moduleExternalNetworkUsed:false` son **sólo del módulo**: no afirman ausencia
global de efectos en el entorno del llamador ni garantizan nada sobre objetos
JavaScript ajenos; no se afirma `callerInputsExecuted:false` porque otros
inputs internos (`paths`, `pins`, `now`, registros/eventos de B.2) siguen siendo
valores JS del llamador y no se garantiza su no ejecución. La evidencia de
proveedor y la evidencia de persistencia tienen una frontera de confianza
explícita: se aceptan exclusivamente como **texto JSON primitivo**
(`typeof === 'string'`, sin coerción), con límite de 4096 bytes comprobado antes
de decodificar y el parser JSON acotado de `decodeDeliveryJson` (profundidad,
nodos, entradas, enteros seguros y claves duplicadas) antes de validar el
esquema. `Buffer`, objetos, funciones, números, getters y Proxy se rechazan
comparando `typeof`, sin acceder a propiedades ni invocar callbacks, traps o
coerción. La activación real
permanece **explícitamente bloqueada**
(`assertRealDiagnosticSupervisorActivationBlocked` lanza error y todos los
resultados devuelven `realActivationBlocked:true`, `workerLaunchPermitted:false`,
`externalAntiRollbackPinStore:false`, `executionAuthorized:false`,
`providerVerified:false`, `automaticActivation:false`, `automaticReplay:false`,
`globalWriterExclusion:false`). La única salida `offline-ready` describe una
simulación local; no autoriza un arranque productivo.

### Selección, inicio y parada durables

El directorio privado 0700 elegido por el operador para el supervisor
(`supervisorDir`) contiene únicamente artefactos inmutables creados con
exclusión `O_EXCL`, comprobación de identidad, fsync de archivo y directorio:

- `diagnostic-epoch-selection.json`: selección única de época `next` con la
  identidad del directorio, `transitionId`, `planDigest`, `consentDigest`,
  `activationDigest`, hash del config destino y pin externo exacto del almacén
  de evidencia B.3. No guarda rutas ni IDs de reservas. Una segunda selección
  o un directorio no vacío/ajeno se rechazan; no se renombra ni migra.
- `start-NNNN.json`: intención durable escrita **antes** de lanzar el worker,
  encadenada al stop anterior y al digest de selección. `record...Start`
  revalida todas las compuertas bajo locks de directorio y se niega si existe
  un intento sin parada confirmada.
- `stop-NNNN.json`: confirmación de parada emitida sólo tras verificar la
  parada real por el supervisor; enlaza el digest del start exacto. No exige
  evidencia de proveedor fresca para poder detener, pero no inicia nada.
- `lifecyclePin`: **head externo obligatorio** devuelto por selección/start/stop
  y conservado fuera de `supervisorDir` en un **almacén externo independiente,
  durable y con anti-rollback/monotonicidad** (por ejemplo ledger/WORM o
  versión monotónica que no pueda retroceder junto con `supervisorDir`), con
  `{selectionDigest, sequence, head}` donde `sequence` cuenta todos los
  registros start/stop y `head` es el digest exacto del último. Evaluación,
  start y stop exigen el pin exacto: ausencia (`lifecycle-pin-required`),
  prefijo restaurado, último start perdido, rollback parcial, crash sin pin
  actualizado o mismatch bloquean con `lifecycle-pin-mismatch` sin escribir ni
  reintentar. Un start sin stop con pin exacto se informa `crash-ambiguous`; no
  se adopta ni se completa solo. **Dependencia explícita:** si los registros de
  `supervisorDir` y el pin externo se revierten **conjuntamente**, el módulo no
  puede detectarlo: verá un prefijo coherente y lo aceptará como estado
  offline-ready; esa detección depende íntegramente de que el almacén externo
  sea independiente y antirrollback. El test de rollback conjunto documenta
  este límite como no detectado, no como bloqueo. La persistencia del pin
  start en ese almacén externo debe confirmarse **antes de cualquier permiso
  de lanzar el worker**; `evaluateDiagnosticSupervisorWorkerLaunch` exige
  texto JSON primitivo de evidencia de persistencia del pin start exacto,
  bloquea si faltan/están inválidos/no coinciden y, aun coincidiendo, los marca como
  declarados no verificados y falla cerrado
  (`external-pin-persistence-unverified`, `workerLaunchPermitted:false`):
  como el runtime sigue bloqueado, el módulo no garantiza esa persistencia
  externa ni emite permiso de lanzamiento.

Un estado sin selección y con retiro presente bloquea; nunca se deduce la
época origen. Cualquier prefijo ambiguo (start sin stop, stop huérfano,
archivo parcial, digest/encadenado incorrecto o archivo inesperado) bloquea el
reinicio, no escribe intentos nuevos y no envía/reintenta: la etapa de envío
no se alcanza y el diario destino permanece byte a byte. Sólo tras una parada
confirmada explícita puede registrarse un nuevo intento, y siempre con la
misma selección y compuertas revalidadas. Un estado limpio sin marcadores de
rotación se informa como `unmanaged-legacy` sin selección; no toca la ruta
legacy existente. Si se presenta un `lifecyclePin` vigente sin selección,
incluso tras restaurar localmente el estado a un estado limpio sin marcadores
(conservando el pin externo), se bloquea con `lifecycle-pin-without-selection`
y nunca se devuelve `unmanaged-legacy`.

### Compuertas y límites honestos

Antes de seleccionar o iniciar se exige todo esto, releyendo configuración,
diario y marcadores:

- retiro durable e inmutable en **ambos** directorios fuente, modo 0500,
  locks de transición retenidos, pendiente origen sin completar y diario
  previo intacto; el retorno a la config origen es imposible por el esquema y
  por el retiro;
- handoff completo del destino: directorio con sólo diario/transición/época,
  marcador pendiente+completado de la config destino,
  `verifyDiagnosticRuntimeActivation` sobre el diario `schemaVersion:2` y
  exigencia de que ese diario destino sellado B.2 conserve los **bytes
  iniciales** del destino preparado (`posts:0`, sin reservas nuevas): el
  contrato offline no tiene worker, aunque el verificador local de activación
  sea permisivo con `posts>0`;
- pins externos exactos (`planDigest`, `consentDigest`, `transitionId`,
  `activationDigest`, pin B.3) más el head externo de la cadena start/stop y
  correlación con el último intent B.3 (`latestIntent`: plan, consentimiento,
  **identidad exacta repository/App/instalación**, hashes de configs, bindings,
  diario previo y `nextJournalSha256` reconciliado), exigiendo que ese hash
  coincida con el diario destino sellado en disco; todos expuestos sin
  relajar B.2/B.3; el estado B.3 debe estar `reconciliation-declared` con
  garantía ancestral `activated-v2-exact`;
- evidencia de proveedor: el módulo no invoca callbacks ni verifica al
  proveedor. Acepta únicamente **texto JSON primitivo** (`typeof === 'string'`,
  sin coerción) de hasta 4096 bytes con esquema estricto
  (`mode: "declared-provider-mailbox-evidence"`) decodificado con el parser JSON
  acotado; `Buffer`, objetos, funciones, números, getters o Proxy se rechazan
  por `typeof` sin acceder a propiedades ni invocar traps/callbacks. Esta
  garantía se limita a los argumentos de evidencia, no a otros inputs internos
  del contrato. Los datos
  deben coincidir en repo/App/instalación/PR/mailbox y ser frescos (≤120 s);
  aun coincidiendo se marcan `providerEvidenceGate:
  "declared-unverified-data-matching"` y `providerVerified:false`. Datos
  ausentes, inválidos, desajustados o caducados bloquean;
- binding/PR/mailbox y proveedor de ambas configs no pueden cambiar; el
  almacén B.3 se inspecciona con su pin externo exacto, sin escrituras ni
  reparación.

### Grants V3 y no interferencia

En esta fase **V3 queda explícitamente bloqueado/no verificado**
(`v3-grant-unverified`, `v3Grant:"blocked-unverified"`): el módulo no dispone
de fuente confiable para contrastar el grant completo ni sus revocaciones, así
que no acepta `stateDigest` aislado ni afirma `pinsVerified` por un grant. La
selección fija `v3GrantDigest:null`; si se presenta cualquier grant en
evaluación, selección o reinicio se bloquea sin migrarlo, copiarlo, revocarlo
ni reescribir marcadores o archivos del registro. No se inventa una garantía
de grant verificado; obtener una concesión y verificarla sigue fuera de este
contrato offline. Los pilotos V4 de `#250` no se leen ni modifican y quedan
fuera de esta garantía.

Selección e inicio usan `flock` no bloqueante sobre los inodos de los
directorios seleccionados (origen, destino, padres de configs, evidencia y
supervisor). Si otro proceso mantiene el lock, la operación falla sin escribir
nada; no se espera, no se señala ni se elimina ningún lock o archivo ajeno.
Sigue sin haber exclusión global frente a procesos del mismo UID, copias de
config, revisiones antiguas o NFS: `globalWriterExclusion:false` y
`sharedExternalGuarantees:false`. Por eso la activación real y la conexión con
`di-up` continúan pendientes y bloqueadas; esta fase no cierra #169, no autoriza
producción ni sustituye la verificación real de retiro/identidad/capacidad con
el transporte autenticado. Las pruebas usan fixtures privados temporales,
procesos hijo para caídas/parciales y un supervisor simulado; el módulo y sus
tests no usan red ni modelos, sin afirmar ausencia global de efectos en el
entorno del llamador. También se documenta y prueba el límite de rollback
conjunto de registros+pin externo, la obligatoriedad de evidencia de
persistencia previa al lanzamiento, incluyendo `Buffer`/objetos/funciones/
getters/Proxy y JSON sobredimensionado o malformado rechazados al aceptar sólo
texto JSON primitivo con `typeof` y límites previos al parseo, y las pruebas
negativas con evidencias válidas por separado pero incompatibles (diario
evolucionado `posts>0` o diario reconciliado B.3 con bytes distintos al sellado
B.2) y de pin conservado tras restauración local total.

## Guardia defensiva de arranque de supervisor/di-up (#169 etapa 3)

`.github/scripts/di-rotation-startup-guard.mjs` añade una comprobación
**negativa, de solo lectura y offline** al arranque de
`di-release-supervisor.mjs` y `di-up.mjs`. No envía señales, no coordina
procesos por PID/`/proc` y no reanuda watchers automáticamente. No habilita
por sí sola arranque rotado ni simula autorización: sin un puntero privado de
época verificado no existe ruta positiva, y aun con él no sustituye el almacén
externo antirrollback ni la verificación real de proveedor/retiro. Impide que
un supervisor o `di-up` compatibles lancen el legado o el destino cuando
observan estado de rotación ambiguo o retirado.

### Puntero privado de época y estado handoff

`apps/api/src/delivery/diagnostic-epoch-pointer.ts` y su núcleo offline
compartido `diagnostic-epoch-pointer-core.js` contienen una **única
implementación canónica** usada por el wrapper TypeScript, la guardia,
`di-up` y el bootstrap; no hay reglas divergentes entre TS y JS. Los locks
retenidos de la guardia siguen siendo los del layout y el puntero; el verifier
relee por contenido los directorios `sourceJournalDir`/destino/evidence/
supervisor en cada comprobación, pero no los añade como FDs bloqueados, por lo
que renombres/sustituciones no cooperantes de esos directorios fuera del layout
no quedan cubiertos. Verifican de
forma estricta un puntero privado escrito por el operador (el escritor CLI
queda para el PR siguiente; este corte no lo crea). La ruta por defecto de
`di-up` es `$STATE/di-up/diagnostic-epoch.json`, archivo regular `0600` de
propietario local, `nlink=1`, JSON estricto/versionado sin claves duplicadas ni
números no seguros, dentro de un directorio `0700` canónico, sin symlinks;
tamaño acotado y todas las rutas del puntero se validan como absolutas
canónicas y disjuntas del checkout y entre sí.

El puntero `schemaVersion:1`, `mode:"offline-diagnostic-epoch-pointer"` incluye
`root`, `sourceConfig`, `sourceStateDir`, `sourceJournalDir` opcional (por
defecto `sourceStateDir`), `destinationConfig`, `destinationStateDir`,
`evidenceDir`, `supervisorDir`, `planDigest`, `consentDigest`,
`transitionId`, `activationDigest`, `selectionDigest`, `evidencePin`,
`lifecyclePin` y `grant` (pin V3 o `null`). El verificador recibe el **root
confiable del proceso** (`root` de `di-up`, `ROOT` del supervisor o argumento
explícito de la API) y exige que `root` del puntero coincida exactamente con
`realpathSync(trustedRoot)`; un root autodeclarado falso/disjunto bloquea.
También recalcula el `planDigest` B.1 con ese root, paths, identidades de
directorio y resumen de configs/diario/bindings, y rechaza un digest no
derivable.

La verificación reevalúa sin escribir ni leer claves/red: retiro y locks
retenidos en origen (`0500`, retired, pendiente source sin completed y locks de
transición), destino con pendiente+completed correlacionados, época/transición
y diario v2 con `ancestors` únicos y cooldown heredado, marcadores de config
destino, y coherencia de B.3/B.2 **de todas las épocas** con `evidencePin` y
selección/lifecycle del supervisor (`selectionDigest`, cadena start/stop sin
prefijos ambiguos, `v3GrantDigest` si `grant` no es null; el grant V3 sigue
sin verificarse y no autoriza al watcher). La evidencia sellada (época,
transición y `destination-evidence`/reconciliación B.3) conserva el hash del
diario inicial vacío `posts:0`, `requests:[]`; el diario vivo puede continuar
legalmente tras la primera reserva durable (`posts>0`, cooldown estrictamente
posterior, mismo binding y ancestros, reservas únicas sin IDs ancestrales) sin
que el verificador lo modifique, restaure ni descarte. Si el diario vivo sigue
en `posts:0`, exige bytes exactamente sellados. El núcleo reproduce completas
las invariantes de `inspectDiagnosticRotationStore`/derive: cadena de registros
y tiempos crecientes, `observedAt >= priorJournal.lastPostAt`, eventos
retirement/destination/reconciliation encadenados, `destination-evidence`
inicial vacío y con cooldown exacto, unicidad de planes/mailboxes/PR/configs/
evidenceDigest y de reservas, y estado final `reconciliation-declared`; el
wrapper TS consume exactamente el mismo verifier y las APIs B.3/B.4 quedan
correlacionadas por la misma lectura estricta. No hay pin externo que detecte
un rollback del diario vivo a un estado legal anterior: la verificación acredita
evidencia sellada y continuación local fail-closed, no monotonicidad del
journal. La selección del supervisor mantiene su gate previo al primer arranque
con diario sellado inicial `posts:0`.

La guardia acepta `epochPointer` y `root` confiable y devuelve el estado nuevo
`handoff` (`reason:"verified-diagnostic-handoff"`, `blockLaunch:false`,
`handoffVerified:true`, `legacyCompatible:false`) solo si el verifier prueba el
handoff completo y el origen del puntero coincide con el `relayConfig` y
directorio diagnóstico observados. Los findings de marcadores se validan por
directorio y nombre exacto: solo se admiten los markers referenciados por el
puntero en origen/destino, configs y supervisor; cualquier `retired`, `epoch`,
`transition`, `*.rotation-pending.json`, `*.rotation-completed.json` o lock
extra en `releaseDir`/`controlDir`/otros directorios bloquea. Si hay marcadores
y el puntero falta o es inválido, devuelve `blocked`
(`rotation-handoff-unverified` o el motivo previo); nunca reutiliza
`clear`/`legacyCompatible`. Los flags `executionAuthorized`,
`providerVerified`, `automaticActivation` y `automaticReplay` permanecen
`false`. El gate retenido, el lease heredado del bootstrap, el supervisor
(readiness, rollback, health-fail y switch) y `di-up` aceptan `clear` y
`handoff` para los servicios propios, pero `diUpWatcherRotationGuard` y
`ensureWatcher('diagnostics')` siguen denegando el autoarranque del watcher
diagnóstico: el handoff no lo activa ni reabre el buzón origen.

La guardia usa un **ancla Linux `flock` privada preaprovisionada** (archivo
0600 fuera de los directorios sustituibles del layout) y exige los flags
obligatorios `--relay-config`, `--control-dir` y `--rotation-anchor`; un CLI
directo sin ellos o sin el bootstrap de confianza falla cerrado con
`rotation-startup-guard`. Se aprovisiona explícitamente una sola vez fuera del
gate con `node .github/scripts/di-rotation-startup-bootstrap.mjs --provision-anchor "$STATE/di-rotation-anchor" --execute`;
sin `--execute` solo muestra ayuda y falla si el ancla ya existe. El gate
**no crea, borra ni renombra** el ancla ni
los directorios: valida layout y ancla con dev+ino+UID/permisos antes y después,
retiene descriptores para escanear el objeto retenido y detecta ausencia o
sustitución antes de cualquier spawn. El inventario de escritores DI
(`ROTATION_LAYOUT_WRITERS`) distingue los migrados al ancla común de los
legacy/no verificables: un writer legacy o no migrable bloquea; los cambios de
nombres solo quedan cubiertos si todos los escritores cooperan con el mismo
ancla. `flock` **no** protege renombres de un mismo UID no cooperante ni copias
o revisiones antiguas. Bloquea sin borrar, renombrar,
reparar ni reintentar si aparece cualquiera de estos artefactos, aunque sea
parcial o inválido:

- selección de época (`diagnostic-epoch-selection.json`) o rastros de ciclo de
  vida `start-NNNN.json`/`stop-NNNN.json` que no tengan un estado soportado;
- retiro (`di-relay-diagnostic-retired.json`);
- marcadores de época o transición
  (`di-relay-diagnostic-epoch.json`, `di-relay-diagnostic-transition.json`);
- marcadores de config `*.rotation-pending.json`, `*.rotation-completed.json`
  o locks de path de revisiones antiguas/borrador (`*.send.lock`,
  `di-relay-diagnostic-journal.lock`), que se rechazan y preservan sin
  adoptarlos ni desenlazarlos;
- diario `schemaVersion:2`/activado, con `mode` o `ancestors`, o un diario
  inválido/no verificable. El legacy `schemaVersion:1` se valida con el
  esquema estricto equivalente al worker —claves exactas, `bindingDigest` y
  `lastFingerprint` hex de 64, `lastPostAt` UTC ISO o `null`, `posts` entero
  0–100, reservas `{id,digest}` únicas con IDs `MSG-*` y longitud ≤ `posts`,
  `posts:0` sin timestamp, JSON acotado sin claves duplicadas/flotantes— sin
  leer la config del relay ni la clave; la correlación del `bindingDigest`
  con la config sigue siendo comprobación del worker. Un directorio limpio
  sin diario o con v1 válido se considera compatible; un v1 incompleto o
  inválido bloquea sin tocar sus bytes.

Un resultado bloqueado usa el motivo fijo `rotation-startup-guard` en el
evento del supervisor y en el estado de `di-up`; no imprime rutas ni nombres
de artefactos. La guardia separa **observación read-only** de **exclusión
cooperativa**: observar no toma locks y un v1 sano se ve compatible aunque un
worker legacy retenga el lock de directorio del diario durante toda su vida;
tomar la exclusión (`flock` sobre el ancla preaprovisionada) devuelve `rotation-state-busy`, nunca
limpio, si otro proceso mantiene el lock. Por eso `di-up update/preflight` y
el poll del supervisor observan sin bloquearse por el lock vital del watcher.
**BUSY siempre bloquea**: no existe fallback `busy-legacy`, coordinación
automática por PID/`/proc`, `SIGTERM` ni evento de reanudación. Cualquier lock
ocupado (por un watcher legacy, un proceso manual o una transición que aún no
escribió marcadores) impide lanzar, no toca par/journal y permanece intacto:
la guardia no señala, no espera liberación y no quita ni altera el lock. Un
operador con control DI autenticado puede preparar la parada offline del
watcher mediante el procedimiento existente (`di-up stop`/parada ordenada de
hijos propios) antes del siguiente arranque; un watcher vivo mantiene
bloqueados los arranques/actualizaciones hasta esa parada manual y no hay
reanudación automática.

En `di-up`, `layout()` añade `epochPointer` y `diUpGuardInput` lo pasa
best-effort solo cuando existe (si falta, el comportamiento previo no cambia).
El controlador **latchea** el modo handoff al arrancar: tras un handoff
verificado, `history`/`inbox` usan la config destino del puntero sin reabrir la
origen; si el puntero desaparece o deja de verificar, `reconcile` revalida la
guardia y bloquea watchers/outcomes fail-closed sin volver a la config origen
(aunque un watcher salga y quede pendiente de reintento), y cada relanzamiento
comprueba handoff/`handoffLatched` antes de spawnear. `paths.diagnostics` puede
estar en `0500` y no se fuerza a `0700` en el arranque. Si
`agentObservation`/grant V3 está configurado, no se reprueba ni se escribe la
revocación sobre el directorio origen retirado: queda
`degraded`/`agent-observation-handoff-unverified` y el watcher diagnóstico
sigue bloqueado. La verificación real de proveedor, la activación real, el
`start-successor`, el almacén externo antirollback/S3 y la propiedad de
consistencia simultánea de todos los artefactos siguen pendientes y no se
afirman. El handoff no modifica `#250`, la instancia ni el buzón origen.

El **gate de arranque** exige que todos los directorios conocidos declarados
en la comprobación existan, sean privados y válidos; si un padre requerido
falta, el gate devuelve `rotation-state-unverified` sin crear el directorio,
sin tomar locks y sin lanzar. Si ese padre aparece después con marcadores,
el siguiente gate los detecta y bloquea igualmente. La observación read-only
previa puede ignorar directorios ausentes para preflight de configuración,
pero ningún lanzamiento se acepta mientras el gate no los verifique presentes.
La comprobación no autentica procesos ni personas ni usa señales/PID; el
gate abre y retiene un descriptor por directorio, escanea las entradas del
objeto retenido (no una ruta potencialmente sustituida) y verifica identidad y
ausencia de ENOENT bajo el gate. Cualquier reemplazo, desaparición o cambio de
identidad provisional antes del spawn bloquea sin lanzar; la validación no se
posterga sólo al `release` tras el spawn.

El **bootstrap de confianza** ocurre antes del entrypoint del supervisor:
`di-rotation-startup-bootstrap.mjs` adquiere el lease del ancla **y los FD de
directorio necesarios** (los que respetan los escritores DI), los hereda por
stdio (`DI_ROTATION_BOOTSTRAP`, FDs explícitos) y abre un IPC privado versionado
con `VALIDATED→GO→ACK` más nonce y deadline monotónico común verificable en
Linux (`/proc/uptime`), fijado al crear el proceso hijo y comprobado antes de
emitir GO y antes de aceptar/arrancar en el hijo, incluso después de recibir
`VALIDATED`; no se empieza a contar en readiness. El hijo valida cada FD heredado
contra ancla/layout y comprueba posesión no mutante por `/proc/self/fdinfo`
(`FLOCK` asociado al descriptor) sin adquirir locks que estaban libres; tras
ello confirma con apertura independiente BUSY, reescanea marcadores bajo el
lease y **no inicia servicios ni escribe** antes de GO; el padre revalida
layout/marcadores antes de enviar GO y solo considera aceptado tras el ACK del
hijo posterior a la revalidación. Las copias se cierran sin `LOCK_UN` y los FDs
no se propagan a nietos/servidores; el hijo mantiene los FDs de directorio
hasta la frontera de salida para que la muerte del padre no libere la exclusión
de escritores. Un resultado incierto retiene el handle propio hasta cierre
confirmado. `di-up` sincroniza con el supervisor sin autobloquearse reutilizando
el lease retenido; el OpenCode dedicado provisional se registra al crearlo,
valida su salud con temporizador independiente del evento de readiness desde la
creación del proceso y solo se limpia su propio handle en error, rechazo,
salida o timeout, conservando OpenCode existente o compartido; si confirma
salud dentro del plazo no se mata por un `running` tardío, pero revalida salud
y proceso vivo además de la identidad del lease/directorios antes de consolidar;
si el supervisor nunca emite readiness ni termina, el watchdog/estado
comprueban liveness y salud y limpian si muere o se degrada; mientras siga vivo
y sano puede quedar `opencode-provisional-ready` sin segundo límite de
consolidación (límite explícito, no se promete limpieza automática). La señalización es solo sobre
handles propios y cualquier parada no confirmada se reporta como
`stop-unconfirmed`, persiste el marcador privado de parada incierta y bloquea
el siguiente arranque/update/stop hasta reconciliación explícita (sin tocar
locks, diarios o procesos ajenos); si falla la escritura, el bloqueo en memoria
y la comprobación real de escritura atómica en el directorio de control
mantienen el fallo cerrado y evitan adoptar OpenCode previo. La reconciliación
explícita exige verificar ausencia de procesos DI propios, retirar el marcador y
ejecutar `di-up stop` para revalidar handles/puertos antes de limpiar el bloque. La revocación durable de una concesión
previa cubre la retirada o cambio de `agentObservation` con el controlador
detenido (con supervisor vivo el `update` bloquea
`agent-observation-revocation-requires-stop` y exige parada confirmada): el
contexto privado de la última concesión se persiste y el siguiente arranque
valida `stateDigest`/revocaciones y revoca bajo el lock antes de aplicar nada;
restaurar la configuración antigua no la reactiva.

El supervisor retiene el mismo lease desde antes de `journal.set(stopping,
switch)` hasta parada confirmada, preflight, spawn bajo ese lease, readiness
acotado y rollback, sin readquirirlo en el switch. Si el lease está BUSY antes
del switch no se para el par ni se toca el diario. Ante incertidumbre no se
adoptan procesos ni se reintenta/replay: un fallo real de readiness con lease
vigente registra el SHA fallido y revierte sin readquirir el lease; parada
probada y sin hijos deja `stopped/candidate-failed` recuperable solo si el gate
quedó inválido; parada incierta o no probada bloquea (`blocked/stop-unknown` o
`state-unknown`). `guardedReleaseSpawn` sostiene la
sección crítica y registra cada handle propio inmediatamente; si el primer hijo
arranca y el segundo falla conserva y limpia solo lo propio (nunca por
PID/nombre/puerto ni procesos ajenos). Supervisor y `di-up` revalidan bajo el
lease tras cada `await` antes de parar, lanzar, cambiar, preparar o continuar
readiness.

Desde #298, `di-up` puede arrancar el watcher diagnóstico V2 de una
instalación independiente en estado `clear`, con supervisor y SHA verificados.
Pasa al worker copias del mismo lease y FDs que retienen controlador y
supervisor. El modo `--supervised-diagnostics` comprueba identidad y
exclusión de esos FDs y reescanea el layout, incluido `controlDir`, dentro
del plazo monotónico. Tras `VALIDATED → GO → ACK` espera la confirmación
`COMMIT` del controlador y vuelve a comprobar el lease. Solo entonces abre
configuración, diario operativo y credencial o toca la red. Usa el
directorio ya bloqueado para reservar y enviar; las copias se cierran sin
`LOCK_UN`. El worker manual conserva su lock independiente y no se adopta.
Un release que no implementa el modo supervisado, un `BUSY`, estado incierto,
retirada, rotación, marcador de época o handoff bloquean esta ruta. El
diagnóstico supervisado no activa grants ni V4. Un `diagnostics` bloqueado
hace que `di-up.sh status` salga con código 1.
El lanzamiento del supervisor también es no atómico respecto a la
inicialización posterior del hijo y a directorios ajenos al layout; por ello
una transición real no puede habilitarse sin coordinación y gates de las
etapas 2/4. El resto de pruebas del supervisor y `di-up` conservan su
comportamiento cuando no hay artefactos de rotación ni locks ocupados.

El preflight inicial de `start/update` en `di-up` se ejecuta antes de crear
base, control, lock o controlador y antes de responder `already-running`; si
bloquea ahí, no deja efectos. Tras el probe de socket del controlador se
vuelve a revalidar antes de crear el lock y lanzar el daemon; en ese punto ya
pudo crearse el directorio base/control, y los efectos se limitan a lo ya
creado sin prometer atomicidad global ni ausencia de efectos para
revalidaciones posteriores. La parada ordenada y segura no consulta la
guardia ni depende de red o pin: `di-up stop` y la parada por señal del
supervisor siguen disponibles y solo detienen hijos propios aunque haya
marcadores; los marcadores y locks ajenos permanecen intactos. La guardia no
lee claves, no abre red ni modifica procesos, diarios, buzones, `#250` o el
runtime real. Sus límites son explícitos: solo ve los directorios/ancla que el arranque
conoce; una selección o directorio de destino ajeno al layout, un artefacto
añadido después del arranque, un BUSY (siempre se bloquea, sin coordinar),
renombres/sustituciones de un mismo UID no cooperante que no usen el ancla
común, writers legacy no migrados o la desaparición simultánea de marcadores/diario no quedan
cubiertos por una garantía de arranque automático. No se atribuye lectura del marcador de retiro a revisiones
antiguas ni a `9b16f0c` (#250): el piloto remoto de ese corte no consulta
`di-relay-diagnostic-retired.json` y queda fuera de esta garantía, igual que
copias o revisiones que ignoren los marcadores/gates. La ruta positiva seguirá
dependiendo de las etapas 2/4, del almacén externo antirrollback, de la
verificación real del proveedor y del round-trip con Dot. La prueba offline
usa un supervisor simulado con reinicio, prefijos de caída, fuente retirada
bloqueada, hijos propios mock, un `flock` vivo real aislado, un proceso manual
tipo watcher que no se toca, padres requeridos ausentes, reemplazo/ausencia de
directorio bajo el gate, BUSY→liberar→reintento con estado recuperable y
carrera de marcador, sin red ni credenciales. Además, pruebas negativas sobre
el controlador real (`di-up.mjs _controller` y control socket con directorios
temporales) cubren rollback, lease BUSY, revocación durable offline con
retirada de configuración y reinicio, parada incierta, deadline del OpenCode
provisional desde su creación, limpieza limitada a handles propios y
transición sin ventana de exclusión; el deadline del padre se prueba tras
alcanzar `VALIDATED`.

## CLI operadora mínima offline

`.github/scripts/di-diagnostic-rotation-operator.mjs` agrupa los módulos
existentes (B.1, B.3, B.4 y selección de época del supervisor) en una CLI
operadora de solo lectura por defecto. Sin `--execute` ningún subcomando
escribe archivos, marca locks, contacta con la red ni ejecuta activación real;
`--execute` solo habilita la operación concreta documentada abajo. Los flags
son estrictos: no se admiten desconocidos, repetidos, posicionales, valores
vacíos o que empiecen por `--`, ni `--verbose`. La salida es una línea JSON
con `executionAuthorized:false`, `providerVerified:false` y
`externalNetworkUsed:false` salvo la preflight real de proveedor que declara
su fuente; los errores son genéricos y no incluyen rutas, claves, repositorio,
mailboxId, IDs de proveedor ni digests de consentimiento.

Desde `apps/api`, con su instalación de `tsx`:

```bash
node --import tsx ../../.github/scripts/di-diagnostic-rotation-operator.mjs <subcomando> [flags] [--execute]
```

Subcomandos:

- `preflight --config PATH --base-ref REF --head-ref REF [--execute]`:
  reutiliza `createRelayDestinationPreflight` y lee `privateKeyPath` sin
  imprimirlo. Sin `--execute` valida config, clave privada y refs sin red.
  Con `--execute` realiza únicamente las lecturas del preflight y el POST de
  token de instalación acotado del adaptador existente; devuelve solo la
  proyección acotada de identidad, capacidad y flags, sin repositorio,
  mailboxId, IDs crudos, rutas ni tokens. No publica mensajes ni demuestra
  permiso de escritura.
- `activate --state-dir PATH --prior-config PATH --prior-journal-dir PATH
  --next-config PATH --next-journal-dir PATH --plan-digest HEX64
  --consent-digest HEX64 [--execute]`: ambos digests son obligatorios,
  explícitos y nunca derivados. Sin `--execute` es una previsualización B.1
  que exige que el `planDigest` coincida y no muta nada. Con `--execute`
  ejecuta `activateDiagnosticRotation`; la salida omite el digest de
  consentimiento y conserva los límites offline de B.4.
- `reconcile` con los mismos paths y digests obligatorios: sin `--execute`
  muestra el estado de transición mediante inspección read-only; con
  `--execute` ejecuta `reconcileDiagnosticRotationTransition`, que solo acepta
  prefijos exactos y rechaza estados parciales, estados ajenos o
  consentimiento no coincidente sin reparar ni mutar nada.
- `evidence-init --evidence-dir PATH [--execute]`: previsualiza o inicializa
  el almacén B.3 en un directorio privado vacío elegido por el operador;
  devuelve el pin necesario para las siguientes operaciones, sin rutas ni
  contenido de eventos.
- `evidence-append --evidence-dir PATH --pin-file PATH --event-file PATH
  [--execute]`: ambos archivos deben ser privados 0600 regulares. La preview
  inspecciona el pin/almacén sin aplicar el evento (`eventValidated:false`);
  con `--execute` valida el evento B.2 y publica un único registro, devolviendo
  el pin nuevo y un resumen de recuperación saneado (sin `latestIntent`,
  proveedor, IDs ni digests de consentimiento).
- `select-epoch --supervisor-dir PATH --state-dir PATH --prior-config PATH
  --prior-journal-dir PATH --next-config PATH --next-journal-dir PATH
  --evidence-dir PATH --pins-file PATH --provider-evidence-file PATH
  [--execute]`: sin `--execute` evalúa el estado de forma read-only; con
  `--execute` selecciona como máximo una época mediante
  `selectDiagnosticSupervisorEpoch`. La salida no incluye rutas ni
  identificadores del proveedor.

- `epoch-pointer verify` y `epoch-pointer write` (solo preview): `verify` es
  lectura y devuelve `handoffVerified`, `lifecycleOpen` y la secuencia saneada.
  `write` sin `--execute` valida target canónico
  `$STATE/di-up/diagnostic-epoch.json`, pins explícitos de
  `select-epoch`/`evidence-append` y candidato con el verificador canónico sin
  escribir. `--execute` está **retirado**: se rechaza antes de tocar ficheros,
  locks o procesos. No hay publicación ejecutable del puntero en este corte
  porque el lease de guardia no coordina de forma demostrada con todos los
  mutadores (evidencia/supervisor/destino) ni existe prueba local segura de
  monotonicidad frente a rollback sin pin externo. La salida marca
  `writeExecutionAvailable:false`.

## Corte offline previo al primer arranque (retrabajo 1/2)

La superficie pública de ejecución (`worker start|stop|status`,
`reconcile-unknown-stop`, owner local con socket/token y worker fixture) y la
**escritura ejecutable del puntero** quedan **retiradas/postergadas** en este
corte. La barrera existente
`assertRealDiagnosticSupervisorActivationBlocked` sigue intacta y ninguna
combinación de pins locales, flags, variables de entorno, argv, binarios o
scripts sustituibles puede arrancar un worker real. La CLI rechaza cualquier
subcomando `worker`/`reconcile-unknown-stop` antes de tocar ficheros o
procesos.

El puntero abierto (`start` único) se admite como preparación offline y el
verificador mantiene todas las comparaciones B.1/B.2/B.3/B.4 separando la
evidencia sellada inmutable del diario operativo posterior. Con diario destino
virgen (`posts:0`, `requests:[]`) exige los bytes sellados exactos y
ancestros/cooldown heredados; tras una primera reserva durable legal
(`posts>0`, cooldown posterior, binding y ancestros exactos, requests únicas sin
IDs ancestrales) la verificación sigue siendo válida sin escribir, reparar,
restaurar ni descartar el diario. Un diario con `posts:0` alterado, binding o
ancestros sustituidos, cooldown retrocedido o evidencia sellada modificada
sigue bloqueado. La prueba `reserva -> verify -> stop -> nuevo start` sobre
evidencia inmutable y diario vivo queda como **gate separado**: verify no
prueba parada ni autoriza worker operativo, y la ausencia de lock, un puntero
viejo o un `start-NNNN` durable sin puntero actualizado no son `alreadyStopped`
ni `stopped`. Este corte no afirma antirollback del journal sin pin externo.

`di-up status` añade `diagnosticsEpoch` read-only y saneado: `handoffVerified`,
`pointerState`, `lifecycleOpen`, `lifecycleSequence`, `lockState`,
`ownerState: "unverified"`, `workerState: "unverified"`, `stopConfirmed:false`,
`stopUnconfirmed`, `preSpawnOnly:true`, `operationalWorkerSupport:false`,
`scope: "offline-pre-first-start"` y flags de autoridad en falso. No deduce
`running` de locks/sockets/marcadores ni `stopped` de lock libre o puntero
inválido; informa no verificado sin rutas, digests ni secretos. El watcher
de una época rotada sigue bloqueado (`rotation-startup-guard`). Reiniciar `di-up` no crea
pares start/stop ni muta el puntero.

Límites vigentes: almacén del pin independiente/antirrollback (S3/pin externo)
pendiente; no se verifica proveedor real ni adaptador de activación; `#38`
sigue congelado; `history`/`inbox` mantienen su contrato C39; `#250` intacto.
Este corte no promete operación con worker real y sus pruebas son offline
negativas antes de efectos.

## Checkpoint #169: corte offline read-only (base #282)

**Baseline y comandos.** Este checkpoint parte de la base de #282
(`8297c22f5c765fe99a8b0eb1fd03ef10d061917b`) en la rama
`feature/169-epoch-offline`. Es un corte **offline y read-only** de
verificación/preparación previa al primer arranque, no una habilitación de
operación. `epoch-pointer verify` valida el puntero canónico y sus pins;
`epoch-pointer write` solo funciona como preview sin efectos; `di-up status`
expone `diagnosticsEpoch` conservador (`preSpawnOnly`, `ownerState` y
`workerState` en `unverified`, `stopConfirmed:false`). La escritura ejecutable
(`--execute`), el worker y el owner/socket/token están retirados y se rechazan
bloqueados antes de mutar ficheros o procesos. No se afirma readiness del
worker sucesor ni activación real.

**Retirada del escritor y del owner.** El owner/socket se retiró porque no
ofrecía evidencia positiva de cierre ni exclusión verificable frente a
mutadores. El escritor ejecutable se retiró por ventanas no resueltas:
sustitución del ancla durante el `fsync` del temporal podía reportar bloqueo
con puntero ya publicado, un fallo de `fsync` podía dejar temporal residual,
el lease no coordinaba de forma demostrada con mutadores de
evidencia/supervisor/destino, no había monotonicidad segura frente a
retrocesos del ledger sin pin externo y un `ACK`/timeout no probaba ausencia
de spawn ni parada confirmada. En el checkpoint base #282 el verificador solo
admitía el diario destino virgen; el corte posterior de evidencia sellada vs
diario vivo (abajo) acepta una continuación legal tras la primera reserva sin
tocar el diario, manteniendo fail-closed sobre binding, ancestros, cooldown y
evidencia sellada. **No restaurar, descartar ni reescribir el diario/ledger ni
inventar un stop** para forzar el avance.

**Siguientes gates.** Antes de reactivar cualquier escritura o worker se
requiere, como mínimo: prueba offline completa `reserva -> verify -> stop ->
nuevo arranque` con evidencia positiva de handle propio; separación clara
entre evidencia sellada y diario vivo (corte de este checkpoint); pin
independiente/antirrollback (almacén externo pendiente; S3 no está autorizado
y no se implementa aquí); ronda real V2 con reinicio/reapertura que conserve
ancestros y cooldown sin replay ni descarte de reservas; y revisión funcional
independiente. `#38` permanece congelado y no se reabre; `#39`/`#250` y el
runtime real no se tocan. Cualquier publicación futura del puntero debe
coordinarse con todos los mutadores admitidos y demostrar monotonicidad
anclada al puntero publicado (sin secuencia menor, mismo sequence con mismo
head y avance que extienda el head anterior).

**Evidencia offline y límites.** Las pruebas de este corte son sintéticas/
offline: puntero cerrado y `start` abierto con diario virgen o primera reserva
durable legal verificada sin mutar el diario, negativos de esquema/pines y de
divergencias de binding/ancestros/cooldown/evidencia sellada, retirada de
superficie `worker`/owner y `--execute` sin efectos, `di-up status` sin inferir
`running`/`stopped`/`alreadyStopped`, y regresión de guardia/bootstrap. No usan
red, proveedor real, S3 ni modelos externos, y no sustituyen la prueba
operativa ni la revisión independiente. Mientras siga este checkpoint, el
estado seguro es offline: cualquier resultado `blocked`,
`open-start-unconfirmed`, `unverified` o `stopUnconfirmed` debe tratarse como
no verificado y no como permiso de avance.

## Checkpoint #169: evidencia sellada vs diario operativo vivo (base #284)

**Baseline y alcance.** Este corte parte de la base de #284
(`4d8fcdbfc4bc02c61b94ab9eaccb86e923dd4d08`) y retoma los dos commits offline
de `feature/169-epoch-offline` (`bdcce21`, `f96195e`) sin reescribir develop.
Es offline y read-only: no habilita escritura del puntero, owner, worker real,
rotación, gastos, permisos ni fases 2/3. `epoch-pointer write --execute`, worker
y owner siguen retirados y bloqueados antes de efectos; `di-up status` mantiene
`ownerState`/`workerState` en `unverified` y `stopConfirmed:false` sin inferir
`running`/`stopped`/`alreadyStopped` de locks o marcadores.

**Separación evidencia sellada/diario vivo.** El verificador canónico trata
época, transición y registros B.3 como evidencia sellada inmutable: el
`destination-evidence` sellado debe seguir siendo `schemaVersion:2` vacío con
su cooldown/ancestros heredados y su hash inicial debe coincidir con
`epoch.journalSha256` y `transition.journalSha256`, no con el diario vivo. El
diario operativo puede evolucionar tras la primera reserva durable legal
(`posts>0`, cooldown estrictamente posterior, mismo `bindingDigest`, ancestros
idénticos, solicitudes válidas únicas sin IDs ancestrales y `lastFingerprint`
hex) sin invalidar el puntero ni mutar el diario. Con `posts:0` sigue exigiendo
bytes exactamente sellados. Se mantienen negativos fail-closed sobre binding,
ancestros, cooldown retrocedido/borrado, evidencia sellada/registros B.3
alterados, diario inicial no canónico, reservas duplicadas/ancestrales/
inválidas y límites de `posts`. **Límite honesto:** sin pin externo
independiente no se detecta un rollback del diario vivo a un estado legal
anterior; este corte no afirma antirollback del journal, ni parada segura, ni
soporte de worker operativo, ni desbloquea el watcher diagnóstico.

**Aceptación pendiente.** Siguen como gates separados la prueba completa
`reserva -> verify -> stop -> nuevo arranque` con evidencia positiva de handle
propio, el pin independiente/antirrollback, la ronda real V2 con
reinicio/reapertura y la revisión funcional independiente. `#38` continúa
congelado; `#39`/`#250` y el runtime real no se tocan.
