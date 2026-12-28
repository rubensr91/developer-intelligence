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

El límite independiente de 20 informes ya se eliminó (#170), pero se conserva
la capacidad completa de 100 comentarios por binding. Una renovación no debe
borrar el diario antiguo ni reutilizar su buzón. Esta fase aporta un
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
y disjunto del directorio de logs, diario viejo y checkout. Si el primer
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

## Fase B.4 offline — conmutación durable y deduplicación ancestral

`apps/api/src/delivery/diagnostic-rotation-activation.ts` implementa un corte
**offline** de la conmutación que faltaba entre B.1–B.3 y el worker real. No
expone CLI, no lee la clave de firma, no contacta con GitHub, no arranca ni
detiene procesos y no modifica la configuración de ejecución ni `di-up`. Sus
funciones operan sólo sobre directorios privados seleccionados y devuelven
`providerVerified:false`, `executionAuthorized:false` y
`externalNetworkUsed:false`; ejecutarlas no demuestra autoridad remota.

La activación explícita (`activateDiagnosticRotation`, con `planDigest` B.1 y
un `consentDigest` externo) realiza, en este orden y con fallo cerrado:

1. Antes de adquirir ningún lock exige que **ambas** configs (`--prior-config`
   y `--next-config`) estén fuera de los directorios que pasarán a `0500`
   (`--state-dir` y `--prior-journal-dir`), además de fuera del destino y del
   checkout; así su `send.lock` siempre vive en un directorio privado
   escribible para poder liberarlo. Adquiere locks exclusivos por creación
   `O_EXCL` y orden estable para los `send.lock` de las configs origen y
   destino, y después para los locks de directorio fuente (`--state-dir` y
   `--prior-journal-dir`, únicos) y destino, con valor de transición. Si un
   lock existe o no coincide, no adopta, borra ni espera; libera sólo sus
   locks propios si aún no mutó nada.
2. Relee bajo lock configs, diario fuente, tokens de `send.lock` y objetos de
   directorio, y exige que el plan B.1 recalculado conserve el mismo
   `planDigest`. Comprueba de nuevo diario fuente byte a byte y destino vacío.
3. Publica `di-relay-diagnostic-retired.json` por creación exclusiva y fsync
   en los directorios fuente; el diario antiguo y sus reservas **no** se
   modifican ni se borran. Retiene el lock de diario y el `send.lock` de la
   config origen de forma permanente y deja el directorio fuente en modo
   `0500` (solo lectura/ejecución), tras sincronizar.
4. Materializa `di-relay-diagnostic-journal.json` en destino con
   `schemaVersion:2`, `mode:"activated-diagnostic-journal"`, `posts:0`,
   `requests:[]`, el mismo `lastPostAt` y `lastFingerprint` del origen y una
   lista `ancestors` obligatoria con todos los IDs/digests reservados
   previamente. No resetea el cooldown ni reutiliza el buzón anterior.
5. Publica `di-relay-diagnostic-epoch.json` con identidades de dispositivo/inode
   de los directorios, digests de binding/diario/ancestros/retiro, digest de
   activación y flags sin autoridad; fsync de archivo y directorio antes de
   liberar primero el `send.lock` destino y después el lock de diario destino.
   El lock de diario y el `send.lock` fuente nunca se liberan.

`reconcileDiagnosticRotationTransition` adquiere un lock exclusivo
independiente (`di-relay-diagnostic-reconcile.lock`) antes de inspeccionar o
mutar, fsync archivo y directorio de todo diario/marcador/lock existente que
acepta como prefijo, y libera locks propios sólo tras validar token e inode a
través del directorio abierto (no borra un lock nuevo de worker ni uno
sustituido). Sólo reconoce prefijos exactos de caída (retiro durable, diario
materializado sin marcador, marcador publicado con lock propio) y completa
los pasos deterministas que faltan; nunca envía, no reescribe el diario fuente
y no repara archivos parciales, locks ajenos, directorios sustituidos ni
marcadores alterados: esos casos quedan bloqueados sin mutación. Un estado
limpio no se activa implícitamente. Los directorios `0500` y los locks
retenidos forman parte del retiro; cualquier actor del mismo UID puede
alterarlos manualmente, por lo que la frontera de confianza sigue siendo el
operador local, no un atacante homónimo. Un fallo abrupto del propio
reconciliador deja su lock independiente y bloquea reintentos automáticos
hasta revisión local.

En runtime, `openDiagnosticJournal` rechaza cualquier directorio con marca de
retiro. Si existe marcador de época, exige diario presente `schemaVersion:2`
con `ancestors` válido y verifica siempre el marcador contra identidad de
directorio, binding, hash inicial del diario, ancestros y cooldown heredado;
si el diario falta no crea uno vacío y un diario legacy o un marcador ausente
o alterado se rechazan. Sin marcador sólo se admite el diario legacy v1 y se
rechaza un diario materializado (`posts:0` con `lastPostAt` no nulo). Al
reabrir tras nuevos envíos exige que el cooldown no retroceda y conserva los
ancestros. Las revisiones antiguas del worker rechazan el diario `schemaVersion:2`
y el directorio fuente retirado (modo/lock/marca), de modo que no arrancan
sobre el destino nuevo ni sobre el origen. `diagnosticTick` mantiene el
cooldown heredado y no responde ningún ID ancestral: un digest divergente
bloquea el worker y el mismo digest no se vuelve a responder. El protocolo
B.2 distingue explícitamente el diario legacy v1 (compatibilidad de evidencia
declarada sin activación) del diario activado v2, para el que exige la lista
`ancestors` exacta; omitirla o alterarla se rechaza. `Recovery` expone
`priorJournalVersion`, `nextJournalVersion` y `ancestralGuarantee`
(`none`, `legacy-v1-unspecified` o `activated-v2-exact`) para que el
consumidor no confunda una evidencia v1 sin ancestros con la garantía exacta
v2, también en `reconciliation-declared`.

**Límite de exclusión de escritores:** los `send.lock` coordinan sólo
escritores que usan la misma ruta de config (worker, `relay-local-cli` y MCP
dentro de su ventana de lock) y se retienen en la config origen tras el corte,
pero `relay-local-cli`/MCP no consultan el marcador de retiro ni conocen una
copia de config con otra ruta. Por ello este corte **no ofrece exclusión
global** de escritores (`globalWriterExclusion:false`) y no debe tratarse
como activable en producción hasta disponer de un gate compartido en el
transporte/CLI/MCP o delimitar el despliegue completo. Una copia de config o
un proceso del mismo UID que ignore locks/markers queda fuera de la garantía.

**Sigue pendiente la fase operativa B.4:** no se ha activado ningún mailbox ni
worker reales, no se ha verificado el nuevo proveedor/PR/identidad/capacidad
por el transporte autenticado existente, no hay integración con `di-up` ni
flujo de consentimiento del operador para cambiar configuración, y falta el
round-trip real con Dot. Este corte no cierra #169 ni autoriza ejecución,
gasto, envío o ampliación de límites. No usar esta API para afirmar éxito
operativo ni borrar diarios/locks previos.
