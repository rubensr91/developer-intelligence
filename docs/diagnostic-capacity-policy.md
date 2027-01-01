# Capacidad de diagnóstico: candidato versionado (no operativo)

Issue #169. El objetivo es que un PC no se quede sin respuestas justo antes de
que el operador lo necesite. El aumento de capacidad requiere una migración
de extremo a extremo, no cambiar un máximo del buzón de forma aislada.

## Corte 1: codec offline

La política actual sigue siendo exactamente 200 comentarios, 100 reservas,
16 KiB de diario y reserva preventiva de 20. El cálculo de #392 contempla
los ancestros dentro de ese presupuesto. No se toca el transport, guard,
worker, concesiones, diario real ni la autorización del piloto.

El perfil candidato fijo `comments-1000-posts-500-v1` propone 1000 comentarios,
500 posts por época, hasta 8 épocas previas de 500 reservas cada una y
4000 IDs históricos más 500 actuales. No es una opción de configuración:
`schemaVersion:3`, `mode:offline-capacity-journal` y los máximos están
codificados exclusivamente en el codec offline. Los lectores operativos
actuales no aceptan esta versión. No implica ocho rotaciones operativas.

Se conserva el orden exacto y el par ID/digest de cada reserva, sin
truncar, resumir, Bloom filters ni descartes. Los dos arrays lógicos se
serializan como bloques contiguos de 128 entradas (sólo el último puede
ser menor). Se rechazan duplicados globales, incluyendo entre histórico
y actual, y un número de peticiones superior al contador de posts.
El JSON canónico del perfil usa orden fijo de propiedades, escalares
ASCII restringidos, y comparación byte a byte tras decodificar. No
acepta formatos históricos ni tolera campos extra, claves duplicadas,
UTF-8 inválido, bloques irregulares o reordenamientos de propiedades.
Los límites generales de profundidad 16, nodos 20 000 y 256 elementos
por contenedor no cambian. Sólo el lector del candidato amplía su
envolvente de bytes hasta 768 KiB. No cambia el parser genérico de entrega.

Fixture máxima: 4500 reservas de ID de 63 caracteres y digest de 64,
670 911 bytes canónicos, frente a 786 432 bytes de techo (115 521 margen).
4000 ancestros son 32 bloques; 500 peticiones son cuatro.
Una medición local Node 24.24.0 de la fixture en memoria registró 21 ms de
codificación y 39 ms de decodificación (una ejecución, no promesa de
rendimiento). No se midieron tokens ni coste de inferencia; cero red,
llamadas a modelo o escrituras de estado. La prueba verifica exactamente
los 4500 pares y el tamaño, no sólo que la serialización no lance error.

## Dependencias que aún impiden aumentar el límite efectivo

| Capa | Límite/contrato actual | Siguiente requisito |
|---|---|---|
| GitHub/transport | 200 comentarios; 100 por página; 512 KiB por respuesta | Demostrar lectura completa hasta 10 páginas, verificación de identidad, recuento y orden ante ediciones, páginas incompletas y rate limit. Sin enviar mensajes de prueba a los PCs. |
| Recepción y correlación | 256 registros; arrays genéricos 256 y 20 000 nodos | Representación específica de relay o almacenamiento acotado, sin ampliar todos los contratos de entrega. Verificar replay y rechazo de duplicados a escala. |
| Inbox/snapshot/history | 1 MiB e inventario 200 | Verificar bytes y decodificación de inbox/histórico máximo, incluyendo respuestas amplias y mensajes omitidos. Evitar duplicar datos entre lectores. |
| Escritor/guard/activación | 16 KiB, 100 posts/ancestros; lectura privada genérica 32 KiB | Introducir lector privado específico de nueva versión, comprobación identidad/permisos, reserva durable, rechazo de downgrade/rollback y capacidad calculada; preservar V1/V2. |
| Registro rotación | 32 registros; 64 KiB por registro y 256 KiB total | Separar evidencia sellada de contenido vivo; almacenar bloques/artefactos ligados por digest sin copiar cada diario completo en múltiples eventos. Probar cadena, pin independiente, caída y restauración conjunta. |
| Arranque/doctor | Guard y puntero limitados a contrato anterior | Compatibilidad y abstención explícita ante formato nuevo hasta acreditar transferencia, revocación y parada gestionada. |
| Piloto #250 | Su umbral y reservas actuales | Separar cuota física de autorización de ejecución. No ampliar umbral sólo porque un codec soporte más bytes. |

La activación final debe ser una transición explícita vinculada a release,
buzón e identidad, preservando todos los datos y sin force, vaciado ni
apertura de nuevos permisos. Un fallo conserva la política anterior o
bloquea el escritor; nunca elimina silenciosamente ancestros, repite
un POST incierto ni produce inferencia no autorizada. El codec no se
conecta al runtime en este corte; tampoco prueba que existan 1000
comentarios utilizables ni que puedan hacerse ocho rotaciones.

## Corte 2: descriptores de artefactos sellados

El nuevo contrato offline no incorpora el diario grande en un evento del
registro anterior. Cada descriptor conserva la selección (digest de instalación,
perfil y primer binding), número de secuencia, predecesor, SHA-256 y tamaño
exactos del artefacto externo, conteos, huella y tiempo de último post,
binding siguiente y digest del diario inicial de destino. El descriptor
canónico tiene techo de 2048 bytes. Hasta ocho artefactos separados de
768 KiB (6 MiB máximo agregado). El pin suministrado coincide con la forma
`selectionDigest/sequence/head` del nodo de pin; **no** se obtiene ni se
persiste por este módulo.

La inspección exige el inventario exacto, orden y hashes, sin extra ni
faltantes, y reconstruye cada paso. El diario siguiente conserva en orden
cada par ID/digest de ancestros y peticiones del anterior, usa un binding
nuevo, nace con cero posts/peticiones y hereda tiempo y huella. Una época
viva con posts nuevos debe tener tiempo estrictamente posterior. Una
época de sólo estados puede sellarse sin inventar reservas. El noveno
sellado falla incluso con diarios pequeños que caben en el codec.

`prepareCapacitySeal` calcula sólo un descriptor y una *propuesta* de
avance de pin después de verificar los bytes del destino inicial.
`inspectCapacitySeals` compara con el pin que se le ha suministrado y
con los diarios exactos; un prefijo restaurado falla **si** se conserva
el último pin independiente. Devuelve explícitamente
`externalPinAuthenticated:false` y `liveRollbackVerified:false`.
No prueba que se haya autenticado la cuenta/instalación, que el pin sea
reciente ni que el diario vivo no se haya restaurado dentro de la misma
época. Una cadena nueva exige origen sin ancestros; los diarios V1/V2
preexistentes **no** pueden importarse descartando su historia.

Pendiente de implementar: publicación privada de artefacto y descriptor
sin sobreescribir, fsync y reconciliación de cortes de energía; CAS
autenticado en nodo independiente que no se restaure con el PC;
protección monotónica de **cada reserva viva**, no sólo de la rotación;
migración explícita de la historia previa y verificación del transport
y lectores. Ningún código de envío, guard o persistencia se cambia aquí,
ni se autoriza arrancar el escritor o repetir un POST.

Fixture completa del corte: ocho diarios sellados con 500 reservas por
época, IDs máximos de 63 caracteres, total 2 685 001 bytes de artefactos
y 6981 bytes de descriptores (máximo 881 por descriptor). Se verifica
además el diario vivo con las 4000 reservas anteriores y 500 nuevas.
En una ejecución local Node 24.24.0, preparar y releer los ocho sellos
tomó 756 ms y la última inspección 162 ms. Es una medición offline
de representación y CPU, no una reducción del espacio total, del
consumo de tokens ni una prueba de persistencia.

## Corte 3: publicación local inmutable candidata

`appendCapacityStore` recibe un directorio ya seleccionado, privado (0700),
canónico y disjunto del checkout, la selección, el pin exacto suministrado
y los bytes del diario origen/destino inicial. No crea o descubre un pin
inicial, ni crea directorios, ni admite un origen con ancestros descartados.
Cada secuencia publica dos archivos 0600 separados (diario exacto hasta
768 KiB, descriptor canónico hasta 2048 bytes). Se exige propietario
efectivo, archivos regulares sin hardlinks/aliases y un inventario exacto
máximo de 16 archivos sellados en ocho épocas. La lectura no sigue
symlinks ni abre tipos especiales para lectura; usa límites antes de reservar
memoria. El contrato necesita un filesystem POSIX que soporte exclusión,
hardlink atómico sin reemplazo y fsync de archivos/directorio.

Bajo un único lock exclusivo se relee el pin previo, se calcula la propuesta
y se publican ambos archivos por temporal exclusivo, fsync, link sin
clobber, fsync de directorio, retirada de ese temporal propio y nuevo fsync.
Se releen bytes, inventario y cadena antes de liberar el lock y devolver la
propuesta. Un error anterior a la publicación puede liberar solamente el
lock propio verificado. Cualquier fallo posterior conserva la evidencia
incierta; si se cortó entre ambos archivos, antes de liberar el lock, o
después de liberar pero antes de persistir el nuevo pin, queda bloqueado
por el inventario/pin anterior. La inspección no elimina, repara, adopta
ni vuelve a reproducir nada. Un operador debe decidir reconciliación
explícita; no existe un mecanismo automático de recuperación en este corte.

El resultado acredita publicación local y reread exacto en ejecución exitosa,
no que el disco o un usuario malicioso del mismo UID no puedan alterar los
datos. Tampoco autentica el pin, actualiza el servidor independiente ni
persiste el siguiente diario vivo. Se requieren todavía CAS autenticado,
migración y protección monotónica de reservas vivas antes de activar la
política; no se toca el escritor, transporte, guard, procesos o buzones
vigentes. Pruebas exclusivamente con directorios sintéticos: ocho épocas
completas con 4000 reservas anteriores y 500 vivas, comprobación de bytes
previos intactos, permisos/links, diario o descriptor truncado, archivos
extra, lock ajeno, fallos reales de proceso de prueba durante publicación
y dos procesos contendientes usando el mismo pin. No llamadas a modelos.

## Corte 4: un único compromiso monotónico por cada post

El pin del corte 2 representa únicamente la época sellada y no detecta
por sí mismo la restauración de un diario **dentro de la misma época**.
`capacityMonotonicSelectionDigest` define una selección de pin de dominio
distinto, ligada a la misma instalación/perfil. El nodo independiente
debe enrolar esa selección expresamente. No se reutiliza el pin de
rotación ni se crean dos CAS independientes.

El compromiso SHA-256 liga selección, secuencia monotónica, pin completo
de época y SHA-256 del diario vivo canónico. La secuencia se comprueba
también contra los datos: 1 de ancla inicial + número de sellados +
suma de posts de los diarios sellados y del vigente (incluye estados
sin petición). Techo candidato 4509; el nodo actual admite secuencias
hasta un millón sin cambios de esquema. Sólo pin externo cero, cadena
vacía y diario realmente vacío pueden preparar el ancla secuencia 1.
No se genera pin inicial por inferencia ni se permite reiniciar un pin.

`prepareCapacityPost` exige el compromiso actual exacto y los artefactos
sellados, un único incremento de post, mismos binding y ancestros,
prefijo completo e idéntico de peticiones, cero (estado con huella nueva)
o una reserva nueva no duplicada, y tiempo estrictamente posterior.
`prepareCapacityRotation` verifica el sellado íntegro anterior, diario
inicial exacto, binding nuevo, y propone el compromiso único siguiente,
no un segundo CAS externo. `inspectPinnedCapacityState` rechaza la
restauración del diario vivo o del histórico junto con el diario si el
pin independiente suministrado sigue siendo el último.

El contrato genera una solicitud CAS compatible con el nodo actual,
pero no llama a la red, no lee credenciales ni autoriza el POST. Para
conectar un escritor real, hay que persistir los datos locales de la
transición bajo el bloqueo y validar su reread, autenticar y comparar el
pin independiente, realizar CAS, reread exacto del nuevo pin, verificar
guard/identidad/capacidad y sólo entonces permitir el POST correspondiente.
Si la publicación local avanzó y CAS no está acreditado, o CAS se aplicó
pero el POST no se confirmó, debe bloquearse para reconciliación explícita,
sin reenviar automáticamente (ni siquiera ante una respuesta CAS
idempotente). Un pin declarado no acredita su autenticidad ni frescura,
y una restauración conjunta del nodo y el PC no se detecta con este
protocolo: el nodo ha de vivir en almacenamiento independiente.

Prueba de integración offline: SQLite real, instalación de prueba
enrolada, credenciales generadas sólo en memoria, lectura/CAS autenticados
de cinco transiciones (ancla, dos posts, rotación, post), denegación de
lector/otra instalación, fork y CAS obsoleto; publicación de par sellado
en un directorio distinto, reapertura de SQLite, comprobación contra
histórico/diario restaurados. Ambos directorios son fixtures del mismo
equipo de pruebas; no acreditan un despliegue físicamente independiente.
También se ensayan 500 estados sin reservas, con secuencia siguiente
exacta. Ningún PC, escritor, transporte, guard, credencial real o modelo
ha sido utilizado o modificado.

## Corte 5: transacción durable del primer diario vivo (offline)

`commitCapacityLive` opera sólo sobre la primera época (sin sellados), con
directorio privado 0700 seleccionado previamente y disjunto del checkout.
El lector anterior mantiene su inventario exacto y no acepta los nuevos
archivos. No interpreta ni migra diarios V1/V2 ni inicializa un pin existente:
el ancla requiere directorio vacío, pin seleccionado cero y diario vacío.
Los posts siguientes exigen el diario vigente exacto y un solo incremento
mediante el contrato monotónico del corte 4.

El adaptador síncrono in-process debe autenticar la instalación y la
selección frente a un pin independiente. Se verifica la identidad de la
respuesta y rol writer (reader sólo permite inspección), la lectura exacta
previa y posterior al CAS, y se exige `applied:true`, `idempotent:false`
con el pin siguiente exacto. No se enrola, lee credenciales ni implementa
transporte aquí; la autenticación real sigue siendo responsabilidad del
adaptador. Una devolución caller-declared no prueba independencia física.

Secuencia bajo un único lock privado exclusivo:

1. Validar inventario, pin previo y propuesta; no tocar datos ajenos.
2. Publicar `next-live.json` y `transition.json` (estado prepared, operación,
   hashes previo/siguiente y único CAS), verificar bytes y fsync de datos y
   directorio. Releer el pin previo y verificar también el lock propio.
3. Intentar el CAS una sola vez; comprobar respuesta exacta y releer el pin
   actualizado. Verificar otra vez archivos preparados. Ante cualquier
   conflicto, pérdida de respuesta, replay idempotente o discrepancia, bloquear.
4. Publicar `live.json` sin clobber en génesis o reemplazar sólo el diario
   exacto anterior por nuestro archivo staged bajo el lock. Fsync del
   directorio; releer bytes y compromiso. Segunda lectura del pin nuevo,
   comprobar evidencia exacta y retirar únicamente el intent propio.
5. Liberar el lock propio verificado. `inspectCapacityLive` sólo acepta
   inventario committed, dos lecturas del mismo pin y bytes exactos; una
   lectura no constituye una reserva/lease para otra operación.

Desde cualquier escritura preparada hasta el último desbloqueo, una
excepción o corte conserva el lock y evidencia restante. Si se interrumpe
el fsync final del desbloqueo, el estado exacto y el pin ya están confirmados;
el lock puede reaparecer o no, pero la propuesta anterior ya no es válida.
No se elimina un intent abandonado, ni se adopta una CAS incierta, ni se
repite una operación. La transición es
**offline**: incluso un commit exitoso tiene
`relayPostAuthorized:false`, `executionAuthorized:false` e
`automaticReplay:false`. No implica que un mensaje se haya enviado.
No hay reconciliación automática ni autorización de envío, ni protección
frente a un proceso malicioso del mismo UID. La rotación durable conjunta
de época, migración V1/V2, transporte, guard y autorización operacional
siguen pendientes. Las pruebas usan directorios temporales, SQLite
autenticado de fixture, interrupción real de procesos antes y después
del CAS, lectores/escritores contendientes y respuestas inciertas.

La fixture completa de esta entrega ejecutó ancla + 500 CAS de reservas
de ID máximo, releyó el pin y el diario tras cada publicación y rechazó
el post 501. Una muestra Node 24.24.0 con SQLite y filesystem temporales
registró 10 576 ms para las 500 transiciones (incluidas las verificaciones
y el ancla). No es latencia de transporte, ni ahorro de tokens o coste:
no se llamó a modelos o servicios remotos.

### Corte 6: rotación conjunta durable (offline)

Amplía el mismo almacén y pin monotónico, sin modificar los lectores
legados. Una génesis sin sellos conserva únicamente el diario vivo. Tras
la primera rotación el inventario exige `epoch.json` canónico (referencia
no cero) y los pares inmutables numerados exactos. La ausencia de referencia
sólo admite época cero sin pares y con compromiso monotónico coincidente;
no se deduce el pin de los nombres ni de un contador. Los posts posteriores
validan toda la cadena y el diario contra el mismo pin.

Bajo el lock exclusivo, una rotación prepara exactamente un sello y un CAS.
Persiste primero `next-artifact.json` (bytes del diario anterior),
`next-seal.json`, `next-epoch.json`, `next-live.json` y el intent que
vincula sus hashes y el pin anterior/siguiente. Relee todos los bytes,
historia anterior e inventario, antes y después del único CAS. Publica el
par sin clobber, reemplaza sólo la referencia y el diario exactos bajo
ese lock, fsync, verifica la cadena y el pin, y retira exclusivamente
sus archivos preparados e intent. No existe una segunda CAS de época.
Una interrupción deja la evidencia restante y el lock; no se reintenta
ni se adopta una transición incierta.

Las pruebas con SQLite y filesystem de fixture cubren dos rotaciones
seguidas de posts, ocho épocas pequeñas y rechazo de la novena, alteración
de pares, ausencia de referencia, replay de ID heredado y rollback local.
Los procesos se interrumpen realmente antes del CAS, después del CAS y
durante la publicación de par/referencia. No representan 4500 posts
durables ejecutados ni una instalación real. Sigue pendiente migrar
V1/V2 sin pérdida, reconciliar estados interrumpidos bajo autorización y
validar transporte/guard/capacidad operacional. Ninguna transición de
este corte activa el buzón, autoriza mensajes ni llama a un modelo.

## Corte 7: propuesta de migración de V1/V2 con origen exacto

`prepareDiagnosticCapacityMigration` recibe un conjunto acotado de registros
legacy (el mismo contrato de 32 registros y parser histórico), el binding
activo, los bytes exactos del diario vivo V1/V2 y un compromiso seleccionado
independientemente: instalación, binding raíz/activo, cabeza de historial,
número de registros, SHA-256 del diario vivo y tipo de linaje. La cabeza de
rotación por sí sola no acredita el diario vivo: deben coincidir ambos.
Se valida el UTF-8 y el límite histórico de 16 KiB sin ampliar los parsers
genéricos ni deducir un pin de los datos locales.

V1 sólo se admite como origen inicial explícito sin historial, con el mismo
binding raíz/activo. Un V1 tras una rotación, o con cooldown heredado pero
sin registros que lo acrediten, queda fuera. V2 exige cadena completa
reconciliada con origen V1 declarado, versión de destino y siguiente origen
coherentes, binding vigente exacto y ancestros ordenados idénticos a los
pares ID/digest de todos los diarios previos. Si no hay posts nuevos,
tiempo y huella deben ser los de la época anterior; en otro caso el tiempo
avanza estrictamente. Los duplicados, bytes alterados, prefijos, downgrade
y linajes ambiguos se rechazan.

La propuesta codifica el diario candidato conservando el binding vigente,
los posts efectivos del diario (incluidos estados sin request), ancestros,
requests, huella y tiempo. El manifiesto de migración enlaza el compromiso
de origen, cabeza y número de registros, SHA-256/tamaño de la fuente y
candidato, selección candidata, digests/conteos/cooldown de cada época
previa y conteos actuales. No se fabrican nuevos sellos ni se reinicia
ningún contador. Los registros históricos y el diario original **deben
conservarse literalmente** como evidencia separada; el manifiesto no los
reemplaza. El candidato no es una génesis vacía V3 y no se puede enrolar
como tal en el pin monotónico existente.

El origen externo sigue siendo declarativo: esta función no contacta,
autentica, persiste ni avanza un pin, verifica retirada de un proceso
o prueba ausencia de rollback conjunto. No hay migración durable, puesta
en marcha o permiso de enviar/repetir. Los siguientes pasos requieren
un ancla de migración explícita, persistencia de evidencia, transport
versionado y guard operativo. Las pruebas offline ejercen V1 inicial,
V2 con dos épocas y ocho épocas pequeñas (800 posts históricos
declarados, no 800 envíos reales), variación de estados, y rechazos de
fuentes manipuladas y prehistoria no acreditada.

### Ancla diferenciada para la importación

`capacityMigrationSelection` recalcula la propuesta a partir de los registros
históricos originales, binding, diario bruto y compromiso de origen. La
selección migrada contiene el digest del manifiesto y usa un dominio distinto
de la selección ordinaria, incluso con un V1 vacío. Para cada inspección,
post o rotación migrada se exige y verifica otra vez esta evidencia; sin
ella, con otra fuente o con una selección ordinaria, se bloquea.

`prepareCapacityMigrationAnchor` exige el pin cero previamente seleccionado,
sin sellos nuevos y la proyección inicial exacta. La secuencia 1 corresponde
sólo al ancla nueva; los posts importados, incluidos los de estado, no
pretenden ser nuevas transacciones CAS. La secuencia después del ancla es
1 + nuevos posts (se restan los posts del diario importado) + nuevas épocas.
La primera época mantiene el prefijo exacto de IDs y digests activos,
ancestros exactos y cooldown; los posts nuevos no pueden perder peticiones
previas ni añadir más de una por nuevo post. Las épocas siguientes mantienen
la misma verificación de sellos y la rotación no reutiliza bindings legacy.
Las épocas legacy también consumen el máximo combinado de ocho épocas;
el histórico no se recorta para conseguir más capacidad.

No se enrolla un pin, persiste evidencia, abandona el diario original, abre
red ni envía mensajes. La propuesta requiere un origen independiente
auténtico y retirada verificada del escritor previo para ser operativa; los
contratos de almacenamiento y arranque existentes todavía rechazan esta
selección migrada. Pruebas offline desde V1/V2, continuidad tras posts y dos
rotaciones, selección separada aun vacía, rechazo de fuente alterada,
pérdida de reservas, replay, rollback, binding anterior y límite de épocas.

### Persistencia diferenciada de la migración

`commitCapacityMigrationAnchor` recibe copias de los registros legacy
(literal JSON canónico con salto de línea, máximo 32, 64 KiB por registro y
256 KiB en conjunto), bytes exactos del diario vivo (16 KiB), binding,
compromiso de origen y selección migrada previa. No modifica ni lee por
ruta el almacén original; conservar también su génesis y pin independiente
es responsabilidad del operador. La fuente sigue siendo declarativa.

En destino privado nuevo, la transacción valida la proyección y pin cero,
adquiere su lock exclusivo y publica sin reemplazo los registros
`legacy-record-NNNN.json`, `legacy-live.json` y el descriptor canónico
`migration-source.json` con los hashes, binding y compromiso. Antes de
intentar CAS se preservan los bytes, diario candidato e intención durable
ligada al descriptor. Cualquier interrupción desde la primera publicación
mantiene el lock y evidencia; no se reintenta automáticamente. Se verifica
el pin y toda la evidencia antes y después del único CAS.

`inspectCapacityMigratedLive` y `commitCapacityMigratedLive` reabren
exclusivamente la selección migrada, vuelven a verificar la fuente retenida
sin aceptar sustituciones del caller, y exigen inventario exacto, archivos
privados, pin y transición válida. Los contratos ordinarios no admiten esa
selección ni esos archivos. Los posts y rotaciones conservan la evidencia
original y siguen el contador nuevo, no el histórico. El permiso de envío,
autenticación externa, retirada del origen, recuperación y activación
operativa siguen separados. Las pruebas incluyen SQLite fixture, V1/V2,
rotación posterior, manipulación del descriptor y tres salidas abruptas
antes/después del CAS. No se toca ninguna instalación real.

### Lectura de histórico candidata (sin transporte operativo)

`readGitHubRelayCapacityHistory` usa configuración válida y un recuento
declarado explícito 0–1000; construye la ruta de comentarios desde el binding
y pide páginas de 100 a un lector inyectado. Exige diez páginas como máximo,
tamaño exacto, indicador de continuación coherente e IDs numéricos seguros
estrictamente crecientes incluso en la primera página y en filas ignoradas.
No dispone de credenciales, llamada por defecto al proveedor ni operación de
envío. El recuento declarado no acredita una instantánea estable o autenticada.

El replay candidato comparte las reglas de identidad, esquema, TTL y
correlación con el fixture ordinario. Indexa IDs y respuestas, procesa en
orden histórico y rechaza ambigüedad V3/V4 incluso ante comentarios editados,
pero cuenta también todas las filas no aceptadas. El resultado congelado no
pertenece al conjunto de estados de fixture con capacidad de recepción.
Es evidencia candidata privada, no una bandeja ejecutable ni una autorización.
El límite operativo de 200 comentarios y el fixture ordinario de 256 registros
no cambian. Siguen pendientes la comprobación independiente de metadatos
antes/después de la lectura real, persistencia de histórico acotada y puesta en
marcha del perfil nuevo. Ninguna petición a GitHub ni inferencia en las pruebas.

### Conexión candidata de solo lectura

`observeGitHubRelayCapacityHistory` es una operación explícita separada, no
un modo del transporte que envía. Exige los refs privados de una PR draft y
un guard síncrono del llamador. Comparte las comprobaciones de identidad del
App/instalación/repositorio/bot con el transporte anterior, pero solicita
solo `pull_requests: read` para el repositorio seleccionado, denegando
permisos adicionales. La única petición POST es el intercambio de token
efímero; no tiene operación para enviar comentarios. Referencias oficiales:
[permisos de comentarios](https://docs.github.com/en/rest/issues/comments#list-issue-comments)
y [token de instalación](https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app).

El candidato exige el recuento en metadatos antes, entre y después de dos
lecturas, cada una de hasta diez páginas. Compara hashes privados del JSON
decodificado de cada página completa, incluidas las filas ignoradas;
un cambio de orden de propiedades también puede producir rechazo
conservador. Se mantienen los máximos de 512 KiB por respuesta, el origen
fijo y la validación de Link. Comprueba guard, monotonía del reloj y expiración antes y después
de cada llamada de lectura. Sin renovación, reintento ni escritura
automática. Dos observaciones concordantes **no** acreditan una instantánea
atómica y no otorgan autoridad de ejecución. El estado candidato no puede
usarse como estado de envío del fixture ordinario. La operación no se
invoca por la UI, agentes o arranque existentes; no activa la capacidad,
ni guarda datos ni cambia permisos o credenciales de ninguna instalación.

### Proyección histórica candidata y codec separado

`projectCapacityConversationHistory` vuelve a reproducir el ledger candidato
completo (hasta 1.000 filas físicas, incluidas las ignoradas); exige cero
rechazos nuevos y coincidencia exacta de orden, ID de comentario, principal,
fecha y digest de cada registro aceptado. Reutiliza el enmascarado conservador
de texto, resumen cerrado de diagnóstico y omisión completa de V3/V4 del
histórico V1. Los registros omitidos cuentan en el límite físico. La
validación de enlaces utiliza índices lineales y comprueba la caducidad
también al publicar la respuesta. No interpreta texto ni acredita la
identidad o frescura del proveedor; la etiqueta TTL se refiere solo a
`checkedAt` de la observación.

El nuevo contrato v2 `candidate-history-projection` es independiente de los
consumidores V1. `encodeCapacityConversationHistory` divide en bloques
canónicos de 64 entradas, máximo 16 bloques, 256 KiB por bloque, manifiesto
8 KiB y 4 MiB de bytes totales. El manifiesto declara tamaños, recuentos,
orden e integridad SHA-256 de cada bloque. El lector exige el digest esperado
del manifiesto, copia los bytes acotados, verifica representación canónica y
revalida todos los enlaces y omisiones globalmente, también entre bloques.
No amplía el parser JSON genérico ni el histórico V1 de 1 MiB. El digest
no es una firma, no evita rollback por sí solo ni acredita una generación
real: su selección y persistencia privada quedan para el siguiente corte.

Dogfood offline: 500 pares V1 con texto Unicode de 500 caracteres y IDs
máximos (1.935.265 B de representación en 16 bloques y manifiesto), 500 pares
V2 con resumen diagnóstico, casos de V3/V4 y texto de alto riesgo, límites
exactos, repeticiones, cambio de orden y bloques manipulados incluso con hashes
recalculados. No hay archivos reales, red, almacenamiento operativo, llamadas
a modelo ni coste atribuible; el límite operativo de los PCs no cambia.

### Generación privada del histórico candidato

La lectura autenticada aplica también el tipo User/Bot y login exacto del
bot del observador V1, conserva el recuento físico de filas ajenas y rechaza
IDs de mensaje duplicados de actores vinculados antes del filtro de edición
o caducidad, incluidas páginas distintas. El hash de las dos lecturas sigue
cubriendo todas las filas originales, incluso las descartadas.

`observeCapacityHistoryGeneration` compone una sola observación, proyección
redactada y codec en un directorio POSIX privado 0700 explícito, nuevo,
vacío y separado del proyecto y de las rutas activas. Verifica identidad del
directorio y guard actual durante la lectura y a cada publicación. Usa el
mismo protocolo de bloqueo exclusivo, fsync y publicación sin sobrescritura
del almacén candidato. Publica primero bloques 0600 y al final el manifiesto;
relee y comprueba su digest, inventario exacto y todos los enlaces. El lector
exige digest y número de bloques seleccionados por el llamante. Una publicación
parcial conserva evidencias y bloqueo; no descubre ni reemplaza generaciones
ni crea punteros. Una segunda operación nunca sobrescribe una generación.

Dogfood offline: transporte de prueba de 1000 comentarios, ficheros privados,
duplicados trans-página, metadatos de actor, revocación en lectura/publicación
y dos operaciones concurrentes. No acredita proveedor real, frescura estable,
escritura operativa, migración, autorización, inferencia ni ahorro facturado.

### Reserva y envío de diagnóstico: composición de prueba aislada

`runCapacityDiagnosticFixture` compone el almacén candidato (incluido un
diario migrado) con la autenticación y doble lectura del transporte candidato.
**Solo fixture explícita:** no instala worker, activa un buzón real, selecciona
un proveedor por defecto ni permite V3, V4, comandos, prompts o inferencia.
La identidad y las respuestas del proveedor son datos de prueba, no una
autorización acreditada. El protocolo exige el informe diagnóstico cerrado,
la solicitud V2 exacta y vigente (o un estado espontáneo sin solicitudes
pendientes), ausencia de una respuesta vinculada incluso si fue editada, y
vuelve a validar el recuento antes del POST. Acota el reloj y la vigencia del
token también en la variante de escritura candidata.

Bajo el bloqueo de escritura del almacén, deriva el siguiente diario del
estado exacto previamente validado contra el pin, verifica el digest de
binding, límite físico y de posts, reserva las 20 últimas plazas para
respuestas y mantiene cooldown de 60 s / 300 s y deduplicación del estado
por huella. El codec cubre el peor caso de 500 reservas y 4.000 antecesores,
y vuelve a comprobar bytes al codificar. La reserva se publica con el CAS
único y relectura estricta antes de un único POST de prueba. Revalida el
guard, recuento y compromiso exacto de nuevo inmediatamente antes del envío.
Si se pierde el CAS o el resultado del POST, no reintenta; conserva las
reservas, y también el bloqueo/evidencia de transacción incompleta. No
promete atomicidad del proveedor entre el último recuento y el POST, ni
autentica un pin independiente real. El consumidor operacional y su
exclusión de escritura compartida siguen sin integrar.

Dogfood offline: una respuesta desde buzón de 981 comentarios, última
capacidad reservada, edición, cambio de binding, concurrencia, CAS y POST
inciertos, revocación, capacidad agotada y migración V1. Los registros
originales se conservan; no se han usado modelos, credenciales reales,
red, un PC, ni se ha medido ahorro facturado.

### Candidate HTTP pin adapter

The capacity store now has an explicit adapter for the existing Pin Node
writer contract. It receives a literal loopback origin, expected installation
and selection digest, a private credential file disjoint from the checkout
and journal, and a caller current-state guard. Every read/CAS rechecks the
credential with the existing private-file reader. The fixed child process
performs exactly one bounded HTTP request while the parent retains the
journal lock. It does not inherit provider credentials or proxy/Node loader
environment, does not follow redirects, rejects ambiguous, oversized or
unexpected responses, and never retries a CAS. It verifies the exact writer
identity and selection and accepts only a newly applied CAS matching the
proposed sequence/head. A timeout/revocation after a possible CAS leaves the
existing intent/lock for inspection, not replay.

These are candidate interfaces, not an installed writer or execution grant.
The operator must provide a separately durable Pin Node and verify the
server identity via an authenticated private tunnel; loopback alone does not
prove server identity or independent persistence. No automatic enrollment,
network discovery, migration, PC activation or provider inference occurs.

### Local source preflight (read-only)

Before preparing a migration, the operator can run
`cd apps/api && node --import tsx src/diagnostic-capacity-preflight-cli.ts < private-preflight.json`.
Supply the explicit schema-1 input: absolute canonical `checkoutRoot`,
`configPath`, `journalDir`, externally selected `expectedConfigSha256`,
and the exact existing migration `source` commitment; `history` is null for
a declared initial V1 origin, or an object containing the private evidence
`directory` and independently selected legacy `pin` for V2. The input file
belongs outside the repository. Never paste the config or journal contents
into chat. The existing journal must exist: no empty journal is generated.

The preflight acquires the same kernel directory exclusion as the legacy
diagnostic writer and relay config send, not a second application lock.
It verifies the runtime handoff/epoch using the existing validators, rejects
retirement/pending/legacy locks, exact private file permissions and foreign
inventory, hashes the selected config and journal, validates the selected
legacy history including genesis, and reads all evidence twice under the
exclusion. The output contains only counts, a source manifest digest and the
specific unified monotonic selection digest needed for future pin enrollment;
it never reads the PEM and never emits paths, raw records, request IDs or
credentials. The supplied commitment is caller-declared, not proof of
historical completeness or authenticity. Source exclusion ends when the
read-only command exits: it does not prove supervisor stop, retired writer,
migration permission, external pin independence or rollback protection
before this baseline. Any migration must reacquire exclusion, revalidate
the exact same source, and explicitly retire the old writer before starting
the new one. There is no default activation or write command here.

## Transición local V1: anclaje por etapas, no arranque

La pieza interna `stageCapacityLocalMigration` reutiliza la selección exacta
bajo los mismos locks de directorio del escritor anterior. Exige una selección
explícita V1, consentimiento ligado a la huella exacta, destino privado vacío
fuera del checkout y de las rutas anteriores, y pin previamente enrolado a
secuencia cero. V2 con handoff previo no se modifica en este corte.

El flujo relee configuración y diario (no lee el PEM), comprueba el pin a
través del adaptador HTTP dedicado y, bajo exclusión, escribe de forma
exclusiva y sincroniza el marcador pendiente de configuración de **origen**
y el marcador de retiro del diario. El primero bloquea los envíos protegidos
y el arranque legado incluso si se interrumpe antes del segundo. Sólo entonces
persiste el archivo literal y el anclaje CAS de destino. Una interrupción o
respuesta CAS incierta deja todas las marcas y pruebas; no se borra ni se
reintenta. No hay CLI de activación en este corte ni adopción automática.

La exclusión cooperativa local **no** acredita la parada del supervisor ni
la independencia/autenticación del host remoto. Una restauración conjunta
de un PC con un binario y credencial anteriores podría volver a permitir
el transporte legado aunque el nuevo pin sea monotónico. Antes del piloto
operativo se debe comprobar parada gestionada, controlar el túnel/host
independiente y verificar la revocación del permiso de envío anterior o un
control remoto equivalente que bloquee ese binario incluso tras restauración.
No se cambia credencial, buzón, perfil de cuotas, arranque ni autorización
real en este corte. Hasta acreditar esas condiciones y el worker de destino,
la ampliación permanece no operativa.
