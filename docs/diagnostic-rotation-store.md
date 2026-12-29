# #169 fase B.3 — escritor durable de evidencia offline

Este módulo extiende el [protocolo B.1/B.2](diagnostic-rotation.md)
con persistencia append-only de **evidencia declarada** para la renovación.
No es el diario de envíos del worker: no crea/rota un mailbox, no verifica
o retira procesos, no cambia configuraciones del relay, no lee claves,
no consulta GitHub y no autoriza actividad. No se conecta a la UI, a un
scheduler ni al arranque del worker.

## Contrato de almacenamiento

`apps/api/src/delivery/diagnostic-rotation-store.ts` usa únicamente un
directorio de evidencia seleccionado expresamente por el operador,
ya existente, vacío para la inicialización, canónico absoluto y disjunto
del checkout. Requiere POSIX con uid e inode, propiedad del usuario y
modo exactamente 0700. Los archivos son regulares del mismo propietario,
modo 0600 exacto, sin enlaces simbólicos ni hardlinks en estado estable.
Se comprueban identidad del directorio abierto y de los archivos alrededor
de lecturas/operaciones; no se presupone protección frente a un proceso
hostil concurrente con el **mismo uid**, ni se admite compartir el
directorio como almacén distribuido/NFS. Requiere un filesystem local
con semántica POSIX de link exclusivo y fsync de archivo y directorio;
errores o funciones no soportadas bloquean la operación.

- `initializeDiagnosticRotationStore(dir, checkoutRoot)`: acción explícita
  exclusivamente si el directorio está vacío. Crea `genesis.json` inmutable
  con UUID aleatorio y dispositivo/inode/uid, devuelve el pin inicial
  (versión, storeId, digest exacto de genesis, secuencia 0, head null).
  Una segunda inicialización se rechaza; no hay recuperación de pin perdido.
- `appendDiagnosticRotationStore(dir, checkoutRoot, expectedPin, event)`:
  valida primero el pin externo exacto, obtiene lock exclusivo, relee
  el mismo historial fijado, valida el evento mediante B.2 y publica un
  único `record-0001.json`, etc. No sobrescribe ni elimina genesis
  o registros, incluyendo reservas inciertas, digests y cooldown heredados.
  Devuelve el nuevo pin solo después de fsync, revisión del resultado y
  liberación durable de su lock.
- `inspectDiagnosticRotationStore(dir, checkoutRoot, expectedPin)`:
  observación read-only del prefijo exacto, sin crear locks, sin actualizar
  archivos y sin asumir que una secuencia válida es completa. Compara
  nombres, tamaño, formato JSON canónico, identidad, digest y cadena B.2.
  Un pin inválido, una entrada no esperada o un estado incierto bloquea.
- `checkDiagnosticRotationStoreRequest(dir, checkoutRoot, expectedPin, body)`:
  comprobación offline de ID sobre todas las reservas ancestrales fijadas;
  una nueva ID no obtiene permiso de respuesta o envío.

El **pin se conserva independientemente** en almacenamiento privado y
fiable del operador, fuera de este directorio. La persistencia del pin
externo queda a cargo del operador; esta API no adivina el head por listar
archivos ni adopta un record final que no fue confirmado. Un pin anterior
con registros adicionales observados se rechaza; perder el pin no permite
resetear. La inspección del pin es una observación temporal, no un permiso
para usar ese estado después sin revalidación; el escritor vuelve a
comprobarlo bajo lock. El máximo absoluto es 32 registros/8 epochs, 64 KiB
por registro, 256 KiB en el almacén, además de todas las restricciones B.2.
Estos límites son de evidencia, no una ampliación del límite de 100
comentarios de un mailbox verificado.

## Publicación y recuperación deliberadamente conservadora

1. Abrir `writer.lock` con creación exclusiva, no seguir symlinks, modo
   privado, escribir marca y fsync del lock y directorio. Si existe otro
   lock o un lock de origen desconocido, no adoptar, borrar ni esperar
   activación automática.
2. Bajo el lock, leer el prefijo exacto y construir un record JSON canónico
   más LF sobre el pin previo. Un error de validación **antes de cualquier
   publicación** permite liberar solo el lock propio comprobado.
3. Crear temporal privado exclusivo `.pending-UUID.json`, escribir todos
   sus bytes, fsync del fd y comprobar identidad/tamaño.
4. Publicar con `link` atómico al nombre final, no `rename` que sustituya
   una entrada existente; si ya existe, rechazar. Confirmar ambos nombres
   del mismo inode, fsync del directorio. Eliminar únicamente el temporal
   propio recién publicado, fsync de directorio de nuevo y cotejar exactos
   bytes del record final regular sin enlaces.
5. Validar de nuevo el conjunto usando el nuevo pin. Liberar únicamente
   el lock propio comprobado, fsync de directorio. Recién entonces devolver
   el resultado para que el operador fije ese pin externamente.

No hay API de replay, rollback, reapertura de lock, eliminación de
records, ni reparación automática. Una caída tras iniciar publicación
conserva lock y cualquier temporal/record final. Una caída tras liberación
pero antes de que el operador fije el nuevo pin deja un head externo viejo
que no coincide con los nombres observados; también bloquea. Si falla la
inicialización, no se reintenta sobre el directorio ocupado. Conservar
todos los artefactos y revisar manualmente el pin y la evidencia de
disco; la fase siguiente debe diseñar una reconciliación verificable sin
reproducir acciones. No se recomienda borrar locks ni reconstruir pins
a partir del archivo más nuevo.

Pruebas con procesos hijo exclusivamente sobre fixtures temporales:

| Estado simulado | Resultado |
|---|---|
| Escritura parcial de temporal (salida antes de fsync) | Lock y temporal conservados, sin record final, bloqueo |
| Error de fsync de record | Lock/temporal conservados; no retry |
| Link final antes de fsync de directorio (salida abrupta) | Lock, temporal, nombre final con nlink 2, bloqueo |
| Record final durable antes de desbloquear | Lock y record conservados, bloqueo |
| Génesis interrumpido después de link | No adoptar el pin ni reinicializar |
| Dos procesos con mismo pin anterior | Uno publica; el otro falla, un único record |
| Pin externo anterior/ajeno, truncado, fork, directorio sustituido | Rechazo sin cambiar registros |

Los tests simulan fallos de proceso/escritura, no un corte de energía real
ni garantías de hardware frente a fallos de almacenamiento. Los helpers
de prueba inyectan fallos dentro de un proceso aislado; el escritor de
producción no incluye un hook de fault injection.

## Gates operativos pendientes (B.4)

El resultado sigue siendo `offline-evidence-only`, con
`executionAuthorized:false`, `retirementVerified:false`,
`providerVerified:false`, `automaticActivation:false` y
`automaticReplay:false`. La persistencia no convierte las declaraciones
en observaciones independientes de operación. Antes de una renovación real
hay que verificar autorización y mailbox nuevo mediante el transporte
existente, adquirir locks de los workers origen y destino, verificar
diarios/configs originales intactos, implementar realmente el retiro de
origen con protección de reinicio (incluidas revisiones antiguas), enlazar
cooldowns y reservas ancestrales al worker nuevo, y reconciliar incertidumbre
sin enviar dos veces. El almacén nuevo puede guardar evidencia de esos
pasos cuando se implementen; **no habilita ejecutar ninguno**. Sigue
vigente el límite operativo de mailbox; #169 no está completada por esta
fase.

## Correlación expuesta para supervisión offline

`inspectDiagnosticRotationTransaction`/`inspectDiagnosticRotationStore`
añaden `latestIntent` (o `null` sin intent) con sólo los campos necesarios para
que el contrato offline del supervisor compruebe que el pin B.3 corresponde al
mismo plan, consentimiento, proveedor declarado, configs, bindings y diario
previo de la activación: `planDigest`, `operatorConsentDigest`,
`provider:{repository,appId,appSlug,installationId}`, `priorConfigSha256`,
`nextConfigSha256`, `priorBindingDigest`, `nextBindingDigest`,
`priorJournalSha256` y `nextJournalSha256` (hash del diario destino
reconciliado; `null` hasta declarar destino). El contrato offline del
supervisor exige que `nextJournalSha256` coincida con el diario destino
sellado B.2 en disco y que ése conserve los bytes iniciales (`posts:0`, sin
reservas nuevas), porque no hay worker. Son metadatos de correlación de
evidencia declarada, no autoridad: el almacén sigue siendo
`offline-evidence-only`, el estado debe seguir `reconciliation-declared` y
todas las banderas de ejecución, verificación de retiro/proveedor y
replay/activación automática permanecen en `false`. No se añade ninguna API de
reparación, migración o activación.
