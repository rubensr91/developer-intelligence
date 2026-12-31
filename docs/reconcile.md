# Reconciliación de actualización de DI (#148 / #150)

**Contrato offline, no ejecuta ninguna acción.** El usuario quiere completar el bucle entre fallo observado, corrección verificada en develop y salud del proceso realmente actualizado. El `git pull` no prueba una instalación actualizada ni un reinicio. El worker #144 informa de observaciones; no interpreta mensajes como comandos. La fase #150 define un planner puramente sintético en `apps/api/src/delivery/reconcile-policy.ts` para impedir que el futuro supervisor confunda una intención o un estado desconocido con autorización.

## Versionado del producto

DI publica una versión conjunta para API, web y CLI. El campo `version` del
`package.json` raíz es la fuente de verdad y sigue [SemVer](https://semver.org/).
La primera versión es `0.1.0`. Durante `0.x`, una corrección compatible
incrementa el parche (`0.1.1`); una funcionalidad nueva o un cambio incompatible
incrementa la versión menor (`0.2.0`). Las notas deben identificar cambios
incompatibles en API, CLI o configuración de instalación y explicar cómo migrar.
`1.0.0` marcará el compromiso de compatibilidad de esos contratos.

Para publicar, integra primero el cambio de versión en `develop` mediante PR
aprobada. Una vez en verde el CI de ese SHA, comprueba el `package.json` de ese
commit, crea un tag anotado `v<version>` apuntando al SHA exacto y publica una
GitHub Release desde ese tag con los cambios y la migración si corresponde. No
muevas tags publicados: cualquier corrección requiere una versión nueva.

El supervisor sigue seleccionando y verificando revisiones por SHA. La consola
puede mostrar la versión declarada del checkout que abrió una sesión de
OpenCode si su raíz está autorizada; ese valor no identifica el SHA de la
instancia de DI que sirve la consola.

## Contrato de evidencia y decisiones

Config local de repo/ID/`develop`, origen HTTPS exacto; candidato SHA inmutable, observación reciente, relación fast-forward desde la última versión verificada (o instalación inicial sin procesos). CI **push** de ese SHA exacto, repositorio/branch y `.github/workflows/ci.yml`, resultado exitoso, las tres versiones Node y los ocho gates DI exitosos. Checkout limpio tanto rastreados como no rastreados; runtime y gestor fijados. No se aceptan offsets web, ramas arbitrarias, CI de PR no fusionada, credenciales ni instrucciones libres.

`propose-stage` es decisión advisory, nunca descarga o instala. Staging del SHA debe comprobar árbol, dependencias congeladas y build. El planner no autoriza detener por nombre/puerto: exige propiedad declarada del proceso, coincidencia SHA y evidencia de stop y puertos libres antes de proponer arranque. Un release activo con nuevo SHA solo se registra verificado con salud API/web/proxy y registros de ambos procesos vinculados a ese SHA. Si falla salud o se supera la ventana, pasa por rollback pendiente, stop propio confirmado, candidato anterior verificado y disponible. Un intento por candidato y un rollback como máximo; no reiniciar contadores por cambio de datos no reconciliado. Foreign/unknown, candidate mismatch, fallo de staging, rollback fallido, crash y permisos desconocidos bloquean. Cancelación solo propone detener el proceso cuya propiedad corresponde a active/candidate/previous SHA observado.

La prueba de propiedad, CI, salud, entorno, staging y presupuesto debe obtenerse **desde adaptadores reales y verificados**, no desde JSON de un comentario. `planLocalReconciliation` acepta exclusivamente `source: synthetic-fixture` y política `mode: synthetic-only`; resultado siempre `providerIdentityVerified:false`, `processOwnershipVerified:false`, `executionAuthorized:false`, sin mutación, red, shell o modelo. Las pruebas ejercitan evidencia mala, estado inválido, cancelación, rollback y reintentos, no un despliegue. Una decisión favorable no es permiso ni aprobación humana.

## Siguiente fase #151

Preparar un supervisor local explícitamente opt-in con identidad de repo fijada, verificación de CI real, clone/release aislado y `pnpm install --frozen-lockfile` con política de red/scripts, límites de tiempo y disco, sin modificar checkout original ni cron. Poseer sus propios procesos, validar health y registros SHA como #143, rollback solo al release anterior comprobado. No arrancar ni instalar en el PC sin activación local específica del operador. Dot puede arreglar código por PR/CI/merge develop autorizado e inspeccionar el diagnóstico v2; no ejecutar mensajes ni enviar secretos. El supervisor deberá distinguir proceso que él posee de otros escuchando en el puerto y estado desconocido tras crash. Activación única local, parada/revocación fácil. Mantener datos y configuración privadas fuera de releases; no se garantiza rollback de cambios de esquema/BD sin un plan separado.

### Evidencia GitHub verificable (#151, primer corte)

El comando de inspección no instala ni arranca nada. Crear fichero propio privado fuera de Git (directorio 0700, fichero 0600, ruta absoluta canónica, propietario y sin symlinks). Ejemplo **sin credenciales**, sustituir los identificadores por los del repositorio y workflow verificados:

```json
{"schemaVersion":1,"repository":"example/di","repositoryId":"12345","origin":"https://github.com/example/di.git","branch":"develop","workflowId":"67890"}
```

```bash
node .github/scripts/di-release-attestation.mjs --help
node .github/scripts/di-release-attestation.mjs --config /ruta/privada/release.json --execute
```

Solo repositorio público, origen HTTPS derivado exactamente del repo, ID estable, workflow CI por ID y ruta `.github/workflows/ci.yml`, ref `develop`, máximo 100 000 KiB de tamaño declarado por GitHub. Utiliza GET HTTPS directo al host oficial `api.github.com`, sin token, credenciales, URLs devueltas por API, redirects ni logs; 10 s por petición y 2 MB de respuesta, sin seguir paginación. Comprueba ref y ejecución exacta de CI de tipo push para SHA observado, mismo repo tanto head como base, intento exitoso sin ambigüedad, exactamente los 3 jobs de matriz, runtime/instalación y 8 gates explícitos completos y exitosos. Reconsulta el intento y la ref antes de devolver evidencia; un cambio o permiso/rate limit/fallo bloquea. Referencias oficiales: [workflow runs](https://docs.github.com/en/rest/actions/workflow-runs) y [jobs de un intento](https://docs.github.com/en/rest/actions/workflow-jobs), [referencias Git](https://docs.github.com/en/rest/git/refs).

#### Preparación del contrato de evidencia CI v2 (#303)

El lector admite de forma retrocompatible la evidencia histórica v1 (las tres suites completas) y prepara un contrato v2 **aún no emitido por el workflow actual**. No cambia la configuración privada ni su binding de repositorio, ni autoriza a ejecutar un candidato por el nombre de un job. La revisión de GitHub, el intento exacto, la ref y el SHA siguen siendo obligatorios.

El futuro workflow v2 debe declarar explícitamente, en cada job, los pasos `DI release policy v2 full` y `DI release policy v2 compatibility` (exactamente uno exitoso, el otro omitido de forma explícita). Node 26.15.1 siempre ejecuta todos los gates. En cambios que admitan compatibilidad, ambos secundarios ejecutan verificación de runtime, instalación congelada, `DI release policy v2 runtime compatibility tests`, build y smoke; los seis gates comunes o completos omitidos deben constar como `skipped`, no como ausentes ni exitosos. Todos ejecutan selección/contrato de perfil, registro y guardado de evidencia; el trace completo se conserva en las suites full. Cambios no admitidos ejecutan v2 full en los tres runtimes. No se admite una matriz mezclada de un único secundario reducido. Si algún indicador reservado v2 existe, un intento parcial no vuelve a interpretarse como evidencia histórica. La salida v2 distingue `checks: pass | not-run`, `profile` y `compatibilityTests`, sin fabricar gates exitosos. El modo `synthetic-only` sigue sin poder autorizar staging.

**Rollout obligatorio:** fusionar e instalar este lector mientras CI sigue full v1, comprobar la revisión efectiva del supervisor (incluidos PC1 y PC2) y su capacidad de leer el release completo. Después, en otra revisión, implementar y comprobar la política de riesgo y la suite de compatibilidad real, el advisory PR y el workflow v2. Los clientes anteriores deben seguir fallando cerrado ante evidencia parcial: no activar v2 en los pushes hasta verificar la actualización de los clientes; dejar fallback a full para cambios sensibles y migración. No se afirma reducción de tiempos todavía. No alterar procesos, configuración ni guardas de rotación por este contrato.

El resultado real solo autoriza **observación** y no se toma del contenido de un mensaje. Un resultado guardado o un fixture no puede ser admitido por el control de frescura/identidad en memoria del mismo proceso; la futura fase de staging deberá obtener una evidencia nueva directamente del adaptador, verificar el checkout por SHA/ancestry y comprobar la política/permiso local. Las pruebas standalone no acceden a red ni ejecutan candidatos. Aún no se incluye aquí instalación, build, lanzamiento, stop ni rollback; #151 sigue abierta para esos cortes y el piloto.

La prueba cloud del cliente HTTPS directo no pudo completar la resolución DNS (`EAI_AGAIN` en este entorno); se contrastaron campos públicos de repo, ref, workflow y run por una lectura separada, pero **no se verificó un resultado real del inspector de extremo a extremo**. En el piloto del operador se debe ejecutar el comando read-only y comprobar la evidencia real antes de cualquier stage. El adaptador falla cerrado si DNS/HTTPS, permisos o cuota impiden comprobarlo.

### Staging privado opt-in (#151, segundo corte)

Preparación exclusivamente local de un release; **no arranca DI, no cambia el clone original ni cron**. Debe haber un fichero de configuración verificado con el comando de evidencia anterior. Se requiere decisión explícita de permitir red/dependencias/build del código del repo propio que acaba de pasar CI:

```bash
mkdir -p "$HOME/.local/state/di-releases"
chmod 700 "$HOME/.local/state/di-releases"
R=$(realpath "$HOME/.local/state/di-releases")
C=/ruta/privada/canonica/release.json
P=$(realpath "$(command -v pnpm)")
node .github/scripts/di-release-stage.mjs --config "$C" --state-dir "$R" --pnpm "$P" --allow-network-install --execute
```

Sin flags muestra preview; stage exige Git y pnpm fijado 10.28.0 realmente instalado, Node compatible y directorio dedicado privado, fuera del checkout. No descargar automáticamente otra versión del gestor (si el shim Corepack necesita una descarga/cache externa, bloquea). Revalida el ref y CI push por HTTPS antes de reservar; clona en `release-<sha>/repo`, sin checkout inicial, hooks, submódulos, credenciales ni config Git global, verifica ref local, SHA, árbol y ancestry desde último stage disponible si existe. Rechaza symlinks, submódulos y configuración local de hooks/registro; manifiestos de layout actual de DI, dependencias de versiones de registro y lockfile congelado. Una evolución de layout/config necesita revisión explícita del adaptador, no una excepción automática.

Instalación `pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile` con store, HOME y configuración aislados en el release, registro npm fijo, concurrencia de red/reintentos limitados y sin variables privadas heredadas. Según [pnpm 10 install](https://pnpm.io/10.x/cli/install), los scripts de instalación se deshabilitan; esto no es una política del SO que impida que un build ya autorizado use red o ejecute código de dependencias. Se invocan únicamente los puntos de entrada de build conocidos de TypeScript y Angular, con entorno limpio. El operador autoriza el código del repo/lockfile aprobado, no comandos de mensajes. Se verifica gestor instalado y lock en node_modules, árbol, SHA y limpieza tras build. El script no actualiza la rama ni ejecuta `pnpm dev`.

Reserva privada atómica y lock exclusivo antes de clonar, máximo cuatro candidatos por directorio, sin reintentar un SHA fallido ni sobrescribir un release anterior; si el estado es `preparing` o `unknown`, bloquea nuevo stage hasta reconciliar. Tiempo máximo por subproceso, tamaño de salida máximo, comprobación de espacio libre (≥2 GiB) y cuota lógica de 3 GiB/200 000 entradas tras cada fase. No es un límite duro de disco o sandbox de descendientes durante una instalación; un timeout/stop desconocido bloquea y conserva directorio/evidencia para revisión. No matar otros procesos ni borrar directorios ajenos. El informe de éxito `staged` no prueba aplicación arrancada ni habilita transición automática; `verifyPreparedRelease` vuelve a verificar registro, SHA, árbol, lock, dependencias y checkout antes de futura propuesta de activación. La verificación de CI debe repetirse si va a arrancarse una versión nueva; el SHA no se cambia a mitad de una preparación.

El supervisor de la fase siguiente deberá gestionar los dos procesos que él mismo crea y verificar su parada/health/release, no reaprovechar puertos de procesos ajenos. No hay un supervisor de releases en este corte; la prueba de usuario sigue pendiente. Pruebas offline sintéticas de comandos fijos y diario sin network ni dependencias. Se conserva el bloqueo de DNS cloud del primer corte, por lo que un stage real no se ha ejecutado desde este entorno. No modificar cron ni abrir este comando a mensajes remotos.

### Supervisor local opt-in (#151, tercer corte)

Primer piloto **sin proveedores IA, sin BD, sin credenciales, sin perfil/vault ni configuración personal heredada**. No es servir la instancia de producción ni migrar datos. Solo loopback 3000/4200, fuentes y scheduler desactivados, HOME/cache del release; permanece en primer plano y Ctrl+C solicita parar sus propios procesos. No modifica cron ni instala un servicio. Las versiones son código del repositorio elegido y validado, no un sandbox del SO.

Después de comprobar el inspector y preparar directorios privados, el operador puede decidir explícitamente iniciar:

```bash
node .github/scripts/di-release-supervisor.mjs --help
# El arranque real se hace desde el bootstrap de confianza (di-up/piloto), no
# invocando el entrypoint aislado: requiere --config/--local-head-repo,
# --state-dir, --diagnostic-dir (snapshots del doctor), --journal-dir
# (diario/marcadores para la guardia; opcional con fallback legacy),
# --relay-config, --control-dir y --rotation-anchor preaprovisionado 0600
# fuera del layout sustituible. En di-up: --diagnostic-dir
# $STATE/di-doctor-state y --journal-dir $STATE/di-diagnostics.
# Aprovisionamiento explícito una sola vez, fuera del gate:
#   node .github/scripts/di-rotation-startup-bootstrap.mjs \
#     --provision-anchor "$STATE/di-rotation-anchor" --execute
```

El ancla no se crea ni borra durante el gate; si falta, el arranque falla
cerrado y hay que ejecutar el comando anterior con DI detenido. El CLI directo
sin bootstrap/lease falla cerrado `rotation-startup-guard`; el
bootstrap hereda el lease y los FD de directorios por stdio y hace
`VALIDATED→GO→ACK` con nonce y deadline monotónico Linux común comprobado antes
de GO/ACK; valida posesión por fdinfo, marcadores y no propaga los FD a nietos. El
supervisor retiene ese mismo lease desde antes de `journal.set(stopping,switch)`
hasta parada/preflight/spawn/readiness/rollback; un BUSY previo no toca
par/journal. El deadline del bootstrap se fija al crear el proceso y se
mantiene tras `VALIDATED`; `di-up` valida el OpenCode provisional con un
temporizador desde su creación independiente de readiness, revalida salud y
proceso vivo y el lease antes de consolidar, conserva el proceso si la salud se
confirmó en plazo aunque el `running` llegue tarde y limpia solo handles
propios; si el supervisor nunca emite readiness ni termina y el provisional
sigue vivo y sano, puede quedar `opencode-provisional-ready` sin segundo límite
de consolidación (límite explícito), mientras el watchdog limpia si muere o se
degrada. Cualquier parada incierta reporta `stop-unconfirmed`,
persiste el bloqueo local (o bloqueo en memoria y comprobación real de
escritura atómica del control dir si falla la escritura) y evita el siguiente
arranque/update/stop hasta reconciliación explícita: verificar ausencia de
procesos DI propios, retirar el marcador si existe y ejecutar `di-up stop` para
revalidar handles/puertos antes de limpiar el bloque.
La revocación durable de una concesión previa incluye retirar o cambiar su
configuración con DI detenido; reiniciar o restaurar el objeto antiguo no la
reactiva. `flock` no protege renombres de un mismo UID no cooperante; todos
los escritores DI deben usar el ancla común y los legacy/no verificables
bloquean. En estado `clear`, el watcher V2 hereda los FDs del supervisor a
través de `di-up`. El controlador se queda con el handle del hijo y publica
readiness solo tras una lectura reciente y verificada del buzón. Antes de
`update` o `stop`, espera el cierre de ese handle. Para cambios automáticos
de release y rollback por salud, el supervisor pide el cierre por el canal
IPC y espera confirmación antes de detener API/web. Una parada incierta
bloquea el cambio; diarios y marcadores se conservan. Un `diagnostics`
bloqueado hace que `di-up.sh status` salga con código 1.

`D` (`--diagnostic-dir`, `di-doctor-state` en `di-up`) es el directorio dedicado 0700, canónico, fuera del checkout y separado de `R` para los snapshots y locks del doctor; puede ser el directorio del worker #144 si **no** hay otros wrappers que escriban los registros. `--journal-dir` (`di-diagnostics` en `di-up`) apunta el diario/marcadores/grant y la guardia de rotación; si se omite por compatibilidad se usa `--diagnostic-dir`. Si `di-diagnostics` queda en `0500` durante una rotación, los snapshots del doctor siguen en `D`, pero revocaciones/grant en el diario no se pueden escribir y quedan no verificadas/degradadas. Tras un handoff B.4 verificado mediante el puntero privado `$STATE/di-up/diagnostic-epoch.json` (o `--epoch-pointer` en el supervisor) contra el root confiable del proceso y el `planDigest` recalculado, `start/update` aceptan el estado `handoff` para los servicios propios, `history`/`inbox` leen la config destino del puntero sin reabrir origen, el controlador latchea el modo y bloquea fail-closed si el puntero desaparece (incluidos reintentos de watcher), y el grant/agentObservation no se reprueba sobre origen retirado (queda `degraded`/`agent-observation-handoff-unverified`). El watcher diagnóstico sigue sin autoarranque y el puntero no verifica proveedor, activación real ni un almacén externo antirrollback/S3. Los snapshots viejos en `di-diagnostics` no se migran; el siguiente arranque supervisado crea los nuevos en `di-doctor-state`. `di-doctor-state` no forma parte todavía de `rotationLease`/`guardInput`, por lo que no se promete protección de rotación sobre él. Los dos puertos deben estar libres; si ya está ejecutándose la instancia del usuario no la adopta ni detiene. El supervisor no se autoarranca por haber actualizado Git. Antes de una primera activación o nueva versión verifica evidencia real de CI, stage/árbol/dependencias y attestation fresca del SHA; si cambia ref o no hay CI verde, conserva la instancia sana. Consulta cada 15 min (la API pública no autenticada tiene límite; no usa tokens ni reintentos agresivos). Hasta cuatro stages en la ventana activa por directorio delegado; desde #167 es posible archivar evidencia de releases históricos con opt-in explícito (abajo). Sin limpieza automática de releases.

Reserva de activación en diario privado atómico y lock único del supervisor. Crea exclusivamente los wrappers `di-doctor run --service api|web` del release preparado; requiere procesos aún vivos, registros nuevos de intento/SHA, marcas de arranque y tres rondas consecutivas API/web/proxy saludables. Antes de cambiar comprueba release anterior. Para detener, usa únicamente los handles de hijos que él creó, una señal SIGINT; exige cierre, registro terminal correlacionado y poder enlazar ambos puertos. El wrapper tiene su propio stop acotado del grupo que creó; el supervisor no señaliza por PID de un fichero, por nombre o por puerto. La comprobación de puertos no elimina una posible carrera con otro proceso local ni acredita aislamiento de todos los descendientes. Si la prueba de parada no es concluyente, bloquea y nunca fuerza rollback.

Al fallar el candidato durante arranque o tres comprobaciones consecutivas de salud de la versión activa, tras stop comprobado intenta como máximo una vez el release anterior verificado y disponible. Registra el SHA fallido, no lo reintenta, y no encadena rollbacks. Un fallo sin versión anterior, rollback fallido, registros inválidos, lock de crash o journal no detenido bloquean y conservan evidencia. Una parada normal deja el último SHA verificado y una futura ejecución explícita puede volver a arrancarlo previa revisión del stage, sin adquirir procesos existentes. No borrar manualmente locks ni journals hasta reconciliar el estado y comprobar que no quedan procesos. No hay rollback de datos ni promesa de operación con perfiles, bases o proveedores reales.

Además de pruebas sintéticas del journal, selección, CLI y correlación, hay pruebas negativas offline que lanzan el controlador real `di-up.mjs _controller` con estado temporal y supervisores/OpenCode de fixture para lease/rollback/revocación/parada incierta; no realizan stage ni activación real. El piloto local y su diagnóstico real por el puente siguen pendientes. No se proclama funcionamiento de extremo a extremo desde el PC de Rubén.

### Prueba de integración CI (#156)

La validación de la fase local no debe depender del PC del usuario. La prueba opt-in de release ejecuta el inspector público exacto y el supervisor real en un runner GitHub desechable y sin datos privados. El step solo se aplica en PR de rama propia de este repositorio, Node 24, cuando se modifican scripts release/doctor/rotation-startup/di-up; no se ejecuta en forks, cambios ajenos al ciclo, ni en CI push que se pretende certificar. El SHA esperado es exactamente la base de esa PR en develop, cuyo CI push debe estar finalizado correctamente. Si el ref cambia o no se pueden obtener las pruebas reales, falla; no se recurre a fixtures ni a tokens.

El harness usa el CLI real y directorios privados nuevos con configuración pública del proyecto, pnpm fijado, entorno sin credenciales y permisos de solo lectura del workflow. Provisiona en el fixture el ancla preaprovisionada 0600, directorio de control y `relay.json`, y pasa los flags obligatorios `--rotation-anchor`, `--control-dir` y `--relay-config` mediante el bootstrap con lease heredado. Antes de stage comprueba que un puerto ocupado por su propio listener benigno provoca el rechazo exacto `foreign-or-unknown-port` sin crear journals ni tocar el listener; después cierra ese listener y arranca el supervisor. Requiere journal de stage listo y SHA/run exactos, recheck del árbol/lock/dependencias, nuevos intentos de ambos servicios con marcas ready, salud API/web/proxy y posterior stop por handle propio con liberación del lease. Comprueba los mismos intentos terminales, journal detenido y capacidad de enlazar ambos puertos. Si el stop es incierto, conserva evidencia y deja al runner desechable su limpieza; no fuerza procesos ajenos. El piloto solo considera parada confirmada con salida limpia y lease liberado; si la señal falla, expira la espera o el stop ya fue pedido sin confirmación, informa `stopUnconfirmed:true` y no libera el gate. El piloto es offline/disponible solo en CI desechable: no activa el watcher diagnóstico ni una rotación real, y su cobertura del flujo nuevo sigue requiriendo una ejecución CI exacta sobre el SHA candidato.

El artefacto `di-release-pilot-<head SHA>` contiene solo metadatos de CI y resultado cerrado; no se publica la salida de los hijos. **No es una prueba del PC de Rubén, ni del cambio de una versión activa a otra/rollback real**. Para esos casos sigue abierto #151/#148 y se requiere activación local explícita, sin credenciales ni datos de producción.

### Diagnóstico cerrado de preflight y CLI (#158)

El piloto local detectó un ejecutable pnpm con permisos 775: el gestor y Node eran compatibles, pero el grupo podía escribir en el ejecutable. El bloqueo previo a la reserva protegió la identidad de la herramienta. A partir de este corte el stage conserva `reason: runtime` y añade un `detail` cerrado, por ejemplo `pnpm-writable-by-group-or-others`, `pnpm-not-canonical`, `git-not-executable`, `pnpm-version-mismatch` o `unsupported-node`. No imprime rutas, UID, entorno, stderr ni texto de subprocesos. El operador puede comprobar propietario y retirar únicamente escritura para grupo/otros de un ejecutable **propio**, o seleccionar otro ejecutable de confianza con la versión fijada; el sistema nunca cambia permisos ni instala automáticamente otro gestor. Una reserva ya fallida o unknown sigue bloqueada; el detalle no reinicia intentos ni relaja la política.

`di-up` usa por defecto `pnpm` de `PATH`. En `$STATE/di-up/settings.json`
puede fijarse `"pnpmPath": "/ruta/privada/pnpm/bin/pnpm.cjs"` para seleccionar
una instalación confiable de `pnpm 10.28.0`. Debe ser una ruta absoluta
canónica al ejecutable, del operador o root, sin escritura para grupo u
otros. Si cambia, aplica el ajuste con `di-up stop` y `di-up start`.
El staging comprueba `pnpm --version` con un `HOME` privado nuevo y
Corepack sin red antes de reservar. Un shim que solo funciona con el caché
del operador devuelve `runtime/pnpm-version-unavailable`. `di-up` comprueba
el mismo entorno antes de lanzar el supervisor.

El CLI supervisor diferencia `invalid-arguments` (por ejemplo un flag desconocido), `missing-opt-in-or-argument` y `state-or-configuration-unverified`. En errores de stage muestra la causa saneada en `update-unverified` o `release-unverified`. No repite los argumentos introducidos ni permite adoptar procesos ajenos. El formato de journal y la política de CI/stop/rollback permanecen iguales. La actualización de un release cambia los procesos API/web que el supervisor posee; el proceso supervisor que ya está en memoria no se auto-reemplaza. Para usar esta nueva versión de sus mensajes posteriormente se requiere una nueva ejecución local explícita, no se confunde con la comprobación de SHA de API/web.

### Verificación de CI y cuota de GitHub

El estado y los eventos distinguen `ci-not-found` (sin ejecución para el SHA
exacto), `ci-pending` (ejecución exacta todavía abierta) y `ci-not-successful`
(ejecución exacta terminada sin éxito). `release-evidence-unverified` indica
que no pudo verificarse la identidad, los checks o la forma de la evidencia;
`github-unavailable` indica fallo de transporte o del servicio. Ninguno
autoriza preparar o activar un candidato. Si DI ya sirve un release sano,
continúa sirviéndolo.

`github-rate-limited` incluye `retryAt` en UTC. El supervisor en ejecución
no consulta otra vez antes de esa fecha, aunque se solicite `update`.
Usa el límite más tardío de `Retry-After` y del reset de cuota válidos
([contrato REST de GitHub](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit));
si faltan, aplica 15 minutos. El sondeo normal puede ejecutarse más tarde.
No se introducen credenciales ni se imprimen cabeceras, cuerpos o mensajes
del proveedor. En un arranque frío sin release verificado, el estado
bloquea el arranque en vez de adoptar un release sin evidencia.

### Directorios opcionales de observación

Al iniciar explícitamente el supervisor, se pueden añadir `--agent-registry-dir PATH`, `--history-dir PATH` y/o `--task-metrics-dir PATH` (#192) para conectar fuentes locales de lectura al API propio. El último flag selecciona explícitamente el directorio de eventos de métricas por tarea documentado en [metrics-import.md](metrics-import.md); se transmite exclusivamente al API como `DI_TASK_METRICS_DIR`, sin seleccionar ni leer la fuente durante stage y sin inferencia ni atribución a agentes. No se hereda de la variable ambiente si se omite el flag. Deben ser canónicos, dedicados, privados del UID y no solaparse con el checkout, estado, diagnósticos, configuración ni entre sí. No se pasan al frontend ni se heredan credenciales, puertos de interrupción o permisos adicionales. No se modifica un supervisor ya iniciado; el operador decide cuándo pararlo y relanzarlo. Sin flags, comportamiento anterior intacto. Los observadores siguen ejecutándose por separado. La nueva opción requiere relanzar el supervisor desde código validado y un release con el endpoint #186; no acredita que el PC esté actualizado ni activa automáticamente ningún origen de datos.


## Recuperación de capacidad de staging (#167)

Si un candidato nuevo tiene CI verde pero hay cuatro registros en el journal, el supervisor conserva la versión sana y emite `journal-capacity` en lugar de omitirlo silenciosamente. El CLI de stage también devuelve `journal-capacity`. **No borrar el journal ni los releases a mano para liberar huecos.**

El arranque local `di-up` habilita esta rotación acotada salvo que el operador
configure `allowJournalRotation: false`. Al invocar el supervisor directamente,
se habilita con `--allow-journal-rotation`. Al arrancar el último release
comprobado se solicita una comprobación temprana y, después, se mantiene el
sondeo cada 15 minutos sujeto a límites del proveedor. Si la nueva revisión no
se acredita, no se rota.

En la ventana llena se archiva primero un intento de staging terminal `failed`
o, si no hay ninguno elegible, un registro antiguo `ready`. No se archivan el
release activo, su anterior de rollback, su vínculo anterior de stage ni los
SHA de la lista de activaciones fallidas del supervisor. Se mantienen los
locks, se relee el supervisor y se conserva el registro original en `archive`
(máximo 1024, diario de stages hasta 512 KiB), mediante sustitución atómica del JSON. El SHA archivado no puede
volver a reservarse ni activarse. `unknown` o `preparing` bloquean la rotación.
Si se agota la capacidad elegible, se conserva la versión sana. El límite anterior de 32 históricos se amplía de forma compatible con journals v1/v2: los tombstones permanecen íntegros, los cuatro stages activos y el límite de 16 KiB del diario del supervisor no cambian. Tras archivar el registro 33 no se puede volver a un controlador anterior que solo admite 32; actualizar el controlador desde develop validado y detener/reiniciar sus procesos propios. No recortar el archivo para recuperar compatibilidad. Si se alcanza el nuevo límite, será necesaria una evolución versionada que conserve la evidencia, no borrar registros. Los releases
no se eliminan y siguen vigentes los límites de espacio libre, tamaño, tiempo
y número de archivos del stage.

La salida `journal-rotated` informa de la transición, no de un deploy; hacen falta nuevos intentos correlacionados de API/web con SHA exacto y los tres checks de salud. La rotación conserva evidencia y deja los artefactos antiguos en disco, por tanto requiere planificación de capacidad y una política separada de limpieza explícita si se agota el espacio o el archivo de historial. No habilita acciones desde el buzón y no libera presupuestos de inferencia. El binario supervisor que ya estaba en memoria sigue siendo anterior: el operador debe parar sus propios procesos y relanzar desde el código validado. No arrancar el supervisor junto a API/web lanzados manualmente.

## Modo local explícito `local-head` (separado del flujo atestado)

El flujo atestado anterior (origin `develop`, CI push verde, atestación) no se
modifica ni se simula. Para desarrollo local, el operador puede optar
explícitamente por preparar el **HEAD commiteado** de su checkout en un
journal y un directorio de releases propios, sin consultar GitHub ni mezclar
registros de CI:

```json
{"releaseMode":"local-head"}
```

Ese campo vive únicamente en `$STATE/di-up/settings.json` (0600, propietario
local, sin enlaces). El valor predeterminado sigue siendo la release atestada.
El cambio de modo se lee al arrancar el controlador: detén solo DI con
`bash .github/scripts/di-up.sh stop`, ajusta el archivo privado y arranca con
`bash .github/scripts/di-up.sh`. En modo compartido de OpenCode, `stop` conserva
ese servidor y sus sesiones; no se detienen procesos ajenos a DI. El estado
local se guarda en `$STATE/di-releases-local` con un binding distinto y
registros `source: local-head` sin `runId` de CI; nunca acepta un registro
atestado como si fuera local ni al contrario. `di-up status` muestra
`release.provenance: "local-head"` para esa procedencia.

Controles de este modo:
- La fuente es el HEAD de Git del checkout desde el que se ejecuta `di-up`; no
  se despliegan cambios sin commitear ni archivos untracked. Se exige ruta
  absoluta canónica, directorio del UID actual, no escribible por otros, raíz
  real de un repositorio Git y separación de los directorios de estado,
  diagnóstico, histórico y registro. El clon local usa solo protocolo `file`,
  `--no-local`, sin hardlinks, hooks, fsmonitor, credenciales, submódulos ni
  red GitHub; el stage conserva la política de árbol, lockfile congelado,
  `pnpm install --ignore-scripts` con store/HOME aislados y los builds fijos
  de API y web.
- Solo se promociona un SHA descendiente del release activo
  (`merge-base --is-ancestor`). Un reset/rewrite hacia atrás, un checkout
  desconocido o un SHA fallido quedan bloqueados y no se reintentan; el
  rollback automático solo usa el release anterior ya verificado. Es una
  limitación deliberada para no degradar el servicio con un salto arbitrario.
- El supervisor solo arranca si los puertos 3000/4200/49166 están libres,
  posee y señaliza exclusivamente sus hijos, exige tres rondas de salud
  API/web/proxy y usa el mismo entorno loopback restringido (autenticación
  local, sin fuentes, proveedores IA, scheduler ni base de datos). El sondeo
  local es cada 60 s; `di-up update` fuerza una comprobación inmediata.
- No se garantiza que un fallo de build/instalación quede aislado por sandbox
  del SO: instala y ejecuta código del checkout local con los permisos del
  usuario, igual que el flujo atestado confía en el repositorio/CI aprobado.
  No sustituye CI, atestación, revisión independiente ni un despliegue
  público; no hay rollback de datos/esquema ni aislamiento multiusuario. El
  proceso supervisor ya cargado no se auto-reemplaza al cambiar scripts del
  checkout: para actualizar su propio código hace falta un `stop`/`start`
  explícito, aunque los releases API/web sí se actualizan al nuevo HEAD.


## Corte offline y parada incierta (#169, retrabajo 1/2)

La superficie pública de ejecución y el owner local con socket/token quedan
retirados/postergados en este corte. No hay socket público que autenticar,
ningún flag/env/argv/pin local arranca un worker real y la barrera
`assertRealDiagnosticSupervisorActivationBlocked` permanece antes de cualquier
mutación o spawn. El CLI rechaza `worker` y `reconcile-unknown-stop` sin
efectos.

La escritura ejecutable del puntero también queda retirada; solo hay
preview/verify read-only. El verificador offline separa la evidencia sellada
(época, transición y registros B.3 con el hash del diario inicial vacío) del
diario operativo vivo: con `posts:0` exige bytes sellados exactos; tras una
primera reserva durable legal (`posts>0`, cooldown posterior, binding y
ancestros exactos, reservas válidas sin IDs ancestrales) la verificación sigue
siendo válida sin modificar ni restaurar el diario, y sigue bloqueando si hay
divergencias de binding/ancestros/cooldown o evidencia sellada alterada. Si
existe un `start-NNNN` durable pero el puntero anterior no corresponde,
`di-up status` lo informa como `blocked`/no verificado (nunca `alreadyStopped`
ni `stopped`); si el lock está libre o hay un puntero inválido, tampoco se
infiere parada. No se detecta rollback del journal a un estado legal anterior
sin pin externo. La prueba `reserva -> verify -> stop -> nuevo start` sobre
evidencia inmutable y diario vivo queda como gate separado con evidencia
positiva de handle, y este corte no habilita worker real, owner ni permisos.

`di-up status` expone `diagnosticsEpoch` read-only elegido para no deducir
`running`/`stopped`: `ownerState` y `workerState` son `unverified`,
`stopConfirmed:false` y `stopUnconfirmed` se calcula sin presentar estados
ambiguos como seguros. El watcher de una época rotada no se autoarranca y
reiniciar `di-up` no crea pares start/stop de una época.

### Perfiles de CI de PR (#303, primer corte)

Node 26 LTS ejecuta toda la suite en cada PR. Si el diff materializado de una PR propia contiene exclusivamente documentación, fuentes web ordinarias o módulos de dominio explícitamente enumerados (además del manifiesto de alcance), Node 22/24 ejecutan instalación congelada, build y smoke. Cambios de CI, dependencias, seguridad, delivery, MCP, infraestructura o rutas no reconocidas mantienen la matriz completa; una revisión/diff desconocidos también. El trabajo no depende de la etiqueta de la issue ni de instrucciones en el título. Los checks omitidos se registran como `not-run`, nunca como evidencia completa. Los jobs conservan sus nombres; el perfil queda visible en el log.

**Todos los pushes a develop mantienen los tres jobs completos y los ocho gates exactos**. El inspector de releases instalado no cambia, de modo que no se bloquea una instalación existente ni se atribuye compatibilidad no verificada a un candidato. Esta primera reducción evita dos suites completas redundantes en las PR ordinarias; no elimina aún la matriz de releases ni garantiza una reducción del tiempo de la suite primaria. Cualquier optimización de CI push requiere una transición de la atestación compatible con versiones previamente instaladas. Medir minutos de runner y tiempo de PR por perfil con evidencia real antes de afirmar ahorro.

**Perfil específico de cuotas:** en PR propia, Node 22/24 ejecutan la suite
fija de observación de Go/Codex, caché SQLite, visor API y MCP para revisiones
que sólo modifiquen la normalización pura de cuota (y su test) y su
documentación específica. No admite IO de proveedor, autenticación, SQLite,
MCP ni interoperabilidad. Se mantienen instalación, secretos, self-check,
lint, build, smoke, trace y artefactos; no se repiten PostgreSQL o navegador
ni el resto de tests no relacionados. Node 26 y todo push a develop conservan
la CI completa. Cambios en CLI, servidor MCP, app API, visor, UI, supervisor,
dependencias, nuevos módulos, tipos/borrados y mezclas de familias no optan
al perfil quota. El advisory de merge exige el resultado de la gate
`Quota compatibility tests`: no lo confunde con el Test completo. No se
declara ahorro de tiempo hasta medir la primera PR real admitida contra la
línea base histórica por clase.


### Perfil CI portable CLI, sólo cambios locales admitidos

El paquete CLI no forma parte del código de ejecución de los servicios
pnpm. Se admite un conjunto cerrado de módulos, tests y README existentes
del paquete, exclusivamente cambios M en PR propia en Node 22/24. Un
archivo nuevo, borrado, cambio de tipo, manifest/dependencia, workflow,
integración con otro paquete o mezcla no usa el perfil `cli` (puede optar al
perfil transversal de aplicación si satisface su política). Los secundarios
ejecutan toda la suite CLI y pack/instalación temporal offline
(`CLI compatibility tests`), más secretos, scope, lint, build, smoke,
traza y artefacto. El primary Node26 y todas las validaciones de push
siguen full con los tres contextos de atestación actuales. El perfil
enfocado nunca se registra como Test completo.

El workflow CLI independiente conserva prueba de Ubuntu, Windows y macOS.
El advisory recalcula si sus filtros de paths deben activarse y exige
explícitamente las tres gates de contrato/pack, mismo candidato, intento
y PR; incluso si la CI principal es full. No es autorización de merge.
Medir PR elegible real por separado, sin usar la suma de tiempos como cargo.

### Perfil CI transversal de aplicación (PR propia, #303)

Para cambios de producto nuevos o combinados se admite `application` en Node
22/24 de una PR propia. La decisión se basa en los límites estructurales del
checkout materializado: código raíz TypeScript de API, dominio `metrics` y
proyecciones CLI de consulta (`*-cli-overview` y pruebas de salud de consola),
presentación web admitida, familias de contexto ya autorizadas, módulos/tests `.mjs` dentro de
`packages/di-cli/{bin,lib,test}` y documentación admisible. No se amplía una
lista por cada módulo nuevo. Los borrados/cambios de tipo en esas rutas,
configuración, dependencias, CI, runtime/bootstrap, relé, credenciales,
seguridad/autorización, persistencia DB, MCP compartido, directorios de
entrega no admitidos y paths desconocidos mantienen full. Los cambios de
cuota pura conservan su política cerrada. La prueba primaria Node26 ejecuta
siempre **todos** los gates, incluido lint, secretos/rango, scope, Test,
PostgreSQL y Playwright.

En los secundarios `Application compatibility tests` recalcula la clasificación
a partir del Git exacto y elige exclusivamente módulos de un conjunto fijo:
API (suite de pruebas API completa si cambia superficie API), CLI (test y
pack si cambia CLI), web (typecheck si cambia web). Instalan, construyen y
comprueban smoke, además del contrato de selección y artefacto exacto. No
repiten Docker/Postgres, Playwright, lint, escaneo de secretos o traza completa
porque son gates obligatorios en la suite primaria de este mismo candidato.
El workflow CLI independiente conserva los tres sistemas operativos cuando
corresponde, sin importar el perfil. El advisory exige la nueva gate
`application: pass`, no considera los tests omitidos como pasados. Un fallo
real, evidencia parcial, rama ajena, diff inseguro o gate faltante bloquea.

La aplicación de este perfil se restringe a PR. **Todo push permanece full
v1**, incluso tras #365, hasta que el lector v2 esté instalado y probado en
los supervisores de los equipos y se implemente deliberadamente el contrato
de release de v2. Esta PR de CI ejecuta ella misma full. Medir una PR de
producto real admitida antes de afirmar ahorro de tiempo o coste.

### Preflight de almacenamiento temporal privado (#368)

El staging gestionado verifica el directorio de estado privado, canónico, del
mismo usuario y separado del checkout. Antes de reservar o instalar comprueba
bytes disponibles e inodos libres cuando el sistema de archivos los declara.
La prueba de pnpm usa un directorio temporal único bajo ese estado, como
`HOME` y `TMPDIR`; Git, instalación, build y API/web del release usan su
propio directorio home privado. El controlador verifica esta capacidad antes
de detener diagnósticos durante una reconciliación solicitada. No modifica
`/tmp` global ni los temporales de OpenCode compartido; no borra archivos,
locks, journals o worktrees ajenos. El temporal de pnpm solo se elimina
cuando su identidad y terminación son verificadas.

Si se agotan bytes o inodos del estado gestionado, se detiene el staging
sin reservar un candidato nuevo; el release que ya funciona no debe ser
sustituido. Los diagnósticos muestran `disk-limit` y un detalle cerrado
(`bytes-unavailable`, `inodes-exhausted`, `temp-creation-failed` o
`temp-identity-unverified`), sin mostrar rutas privadas. Esta corrección no
libera inodos del host ni garantiza que procesos ajenos u observadores que
todavía usen el temporal global funcionen; el operador debe resolver esa
capacidad por separado y verificar el reinicio real.


**Separación de gates PR/release (#303, incidencia del piloto #370):**
`Application compatibility tests` es exclusivamente de PR; el lector
de releases no la considera evidencia v2. La etiqueta histórica
`Runtime compatibility tests` de #369 se acepta en un push v1 únicamente
si aparece exactamente una vez, completada como omitida, en los tres jobs
y todos los gates full requeridos conservan éxito. Cualquier ejecución,
duplicado, aparición parcial, mezcla con etiquetas v2 o con la etiqueta
nueva bloquea. La gate v2 reservada es
`DI release policy v2 runtime compatibility tests`. No se activa v2:
desplegar y comprobar el lector corregido en ambos supervisores antes de
plantear ese cambio de política.
