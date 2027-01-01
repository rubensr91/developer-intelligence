# Diagnóstico local de DI (#143)

DI tiene un doctor independiente de las dependencias del monorepo. La finalidad es observar el fallo de la propia instalación, no inspeccionar el equipo ni ejecutar agentes. Desde el checkout:

```bash
node .github/scripts/di-doctor.mjs --help
node .github/scripts/di-doctor.mjs check --execute
```

Sin `--execute` solo se muestra vista previa/ayuda; `check` lee el manifiesto/lockfile y presencia de dependencias del workspace (sin importar módulos), Node, versión instalada de pnpm registrada por `node_modules/.modules.yaml` y SHA/estado de cambios rastreados en Git cuando está disponible. `lock: different` o `missing` significa ejecutar `pnpm install --frozen-lockfile` según el flujo normal; no se instala automáticamente, y `match` no certifica integridad de todos los paquetes. No se ejecuta el gestor para evitar descargas implícitas. No se enumeran variables de entorno ni se abren archivos privados de configuración, solo se indican tres indicadores de presencia. La API dev usa `node --import tsx`, que evita IPC adicional de la CLI tsx.

Consulta únicamente HTTP directo a los puertos loopback fijos 3000/4200, sin redirecciones, cookies, credenciales ni URL configurable: API health, web por título esperado y health proxy. `not-listening`, `timeout`, `access-denied`, `authentication-required` y respuestas inesperadas son observaciones, no diagnóstico concluyente del proceso propietario; una respuesta 200 de la web no certifica funcionalidad completa. No se lee el contenido de otros servicios, no se invoca radar/empleo/modelos ni se sigue enlace externo. Cada respuesta se limita a tiempo/tamaño acotado y se descarta después de obtener el código. `healthy` no garantiza que el código en ejecución coincida con el SHA del checkout.

## Registro local opt-in de arranque propio

La ejecución ordinaria de `pnpm dev:api`/`pnpm dev:web` no escribe registros nuevos automáticamente. Para registrar un intento bajo supervisión, cerrar **solo** las instancias DI propias si están en ejecución (no matar otros procesos) y preparar el directorio privado POSIX fuera del checkout:

```bash
mkdir -p "$HOME/.local/state/di-diagnostics"
chmod 700 "$HOME/.local/state/di-diagnostics"
D=$(realpath "$HOME/.local/state/di-diagnostics")
# Terminal 1:
node .github/scripts/di-doctor.mjs run --service api --state-dir "$D" --execute
# Terminal 2 (definir D de nuevo):
node .github/scripts/di-doctor.mjs run --service web --state-dir "$D" --execute
```

El launcher ejecuta únicamente los dos puntos de entrada fijos de DI, usando el Node actual y dependencias ya instaladas. Si falta un prerrequisito, registra `blocked`; no instala, actualiza ni ejecuta comandos de terceros. Salida estándar/error sigue visible en la terminal del operador. En disco solo se conserva el último intento por servicio, con SHA de checkout, ID, fechas, etapa, salida/señal y recuentos de categorías de error conocidas; no se guarda ninguna línea bruta, fragmento, secreto, ruta, host, argumento o dato de otra app. Las categorías son heurísticas, no causa raíz garantizada. Máximo 10 000 líneas clasificadas, línea parcial acotada, snapshot atómico de tamaño limitado (sin historial ilimitado), directorio 0700, archivos 0600, no seguir symlinks, lock por servicio, un propietario local. Se rechazan archivos inesperados; configuraciones desconocidas se marcan no disponibles. Si falla el guardado durante ejecución, se pide detener únicamente el grupo del proceso propio, no otros procesos. No es barrera frente a otro proceso del mismo UID.

Consulta desde una tercera terminal:

```bash
node .github/scripts/di-doctor.mjs check --state-dir "$D" --execute
```

`observed` indica el último snapshot con edad entre 0 y 120 segundos; `historical` no prueba estado actual (la salud loopback es independiente). El informe toma una única marca temporal **después** de las consultas loopback y de leer los registros. Así una actualización concurrente durante la consulta no alterna falsamente `observed`/`historical` ni genera avisos espontáneos repetidos; un snapshot genuinamente futuro o antiguo sigue marcado histórico. No se toca el journal, la reserva de solicitudes ni la identidad del buzón. Ctrl+C solicita detener el proceso propio y registra salida; si hay crash y lock huérfano, verificar primero que no hay otro supervisor antes de retirar solo ese lock. Eliminar únicamente archivos de diagnóstico cuando los supervisores estén detenidos; ningún borrado de otras aplicaciones. No instalar servicios ni reinicios automáticos desde git pull.

La futura entrega #144 añadirá intercambio de proyecciones cerradas por el buzón privado, con activación explícita independiente de OpenCode. Esta entrega no transmite información a Dot, no habilita ejecución remota y no afirma que el fallo del PC haya sido diagnosticado o solucionado. Un fallo observado puede orientar una PR, pero la verificación posterior debe comprobar estado real y versión de instalación.

## Worker de diagnóstico remoto (#144)

El transporte de diagnóstico no depende de OpenCode. Tras preparar y verificar la GitHub App privada del puente, arrancar **una sola vez y explícitamente** un worker independiente del watcher de mensajes. Usa los mismos IDs y configuración privada, pero un ledger y un lock propios en el directorio de diagnóstico. Ejemplo desde el checkout:

```bash
D=$(realpath "$HOME/.local/state/di-diagnostics")
R=$(realpath "$HOME/.local/state/di-relay/relay.json")
pnpm --silent relay:diagnostics --config "$R" --state-dir "$D" --expect api,web --execute
# Variante con estado de snapshots del doctor separado (layout de di-up):
DS=$(realpath "$HOME/.local/state/di-doctor-state")
pnpm --silent relay:diagnostics --config "$R" --state-dir "$D" \
  --doctor-state-dir "$DS" --expect api,web --execute
```

`--expect api,web` indica que el operador espera esos servicios activos: envía un estado inicial y posteriores cambios significativos, no cada lectura. Omitir `--expect` para responder únicamente a solicitudes de diagnóstico autenticadas. El worker lee los snapshots del doctor desde `--doctor-state-dir` si se indica (por defecto, `--state-dir` para compatibilidad); el diario, sus locks, marcadores y estado/revocaciones del grant siguen siempre en `--state-dir`. En el layout de `di-up`, los snapshots propios van a `$STATE/di-doctor-state` (0700) y `$STATE/di-diagnostics` conserva diario/marcadores/grant; el supervisor recibe `--diagnostic-dir` para los snapshots y `--journal-dir` para la guardia de rotación. No arranca ni reinicia servicios, ni ejecuta código de comentarios, ni llama a un LLM. Usa el doctor local en el mismo proceso, con consultas fijas loopback, y transmite únicamente la proyección cerrada de categorías, recuentos, SHA y estado; los indicadores de configuración pertenecen al entorno de observación y no demuestran configuración efectiva de otro proceso. Los registros históricos no certifican salud actual. Un puerto no disponible no demuestra por sí solo fallo de DI; distinguir parada deliberada o instalación pendiente del estado esperado. No se envían logs brutos, rutas, CV o secretos.

El protocolo versión 2 admite solo `diagnostic-request` (Dot, literal `di-health`), `diagnostic-result` (agente, respuesta correlacionada) y `diagnostic-status` (agente, estado observado). La App verifica identidad, privacidad y binding como en v1. El modo normal de MCP/watcher solo recibe v1; el worker recibe v2 y no interpreta preguntas de texto. Caducidad máxima 15 min, reportes recientes ≤2 min, tamaño máximo 4 KiB, sin claves adicionales. El ledger privado mantiene reservas antes de POST y no reintenta automáticamente una petición incierta, incluso tras reinicio; nueva consulta con ID nuevo solo tras reconciliar. Una respuesta como máximo por solicitud, intervalo mínimo 60 s entre envíos y 5 min entre avisos de cambio. El presupuesto restante es el menor entre los huecos del buzón verificado (200 comentarios, incluyendo los descartados) y las plazas del diario (100 reservas durables). El worker avisa `mailbox-near-capacity` cuando quedan 20 o menos y se detiene antes de recopilar o publicar cuando no quedan huecos. El transporte revalida la capacidad antes del POST. La rotación es explícita y conserva el ledger. Una excepción POST detiene el worker como estado desconocido; fallos temporales de lectura tienen backoff acotado. Ctrl+C detiene el worker manual; `di-up stop` confirma la parada del worker supervisado.

El aviso de salud es una observación, no una orden de reparación. Dot debe verificar el actor/fecha, correlación y alcance, identificar causa con evidencia, hacer PR/CI y fusionar únicamente el SHA validado en develop según el permiso del propietario. El mismo worker puede verificar la salud y versión del checkout tras una actualización previamente autorizada; no aplica git pull, instala dependencias ni reinicia por recibir un mensaje. Un git pull del usuario sin reiniciar no demuestra que cambió el binario en ejecución. La prueba real sin intervención después de activar el worker, y la corrección + nueva observación en la instalación del operador, quedan pendientes hasta ejecutar el piloto. No atribuir el fallo actual a una causa sin evidencia local.


### Reubicación de snapshots del doctor (#169)

Al actualizar desde una versión que usaba `di-diagnostics` para todo, los
snapshots antiguos `di-api-diagnostics.json`/`di-web-diagnostics.json` de ese
directorio **no se migran ni se borran automáticamente**; el siguiente arranque
del supervisor en `di-up` crea y escribe los nuevos en
`$STATE/di-doctor-state`. El worker con `--doctor-state-dir` lee solo esos
snapshots nuevos (sin flag conserva el default legacy `--state-dir`), así que
los antiguos quedarán como histórico no leído hasta una limpieza manual con
supervisores detenidos. El lease de rotación y su `guardInput` **todavía no
incluyen `di-doctor-state`**: la guardia solo retiene/escanea los directorios
del diario/marcadores, control, config y ancla ya existentes; esta separación
no promete aislamiento ni protección de rotación para el estado del doctor.

### Continuidad de diagnósticos tras la cuota del piloto (#169)

Tras actualizar a una versión validada, detener el worker anterior si sigue activo y relanzar el mismo comando `relay:diagnostics` con el mismo config y directorio privado. No mover, editar ni reiniciar el journal. La versión 1 existente con 20 reservas es compatible y mantiene IDs, digests, último envío y huella de estado. Una nueva solicitud válida puede continuar con la reserva 21 si la capacidad verificada lo permite; no se repiten solicitudes anteriores. El límite de 100 del proveedor es una política del adaptador (una página íntegra y acotada), no un límite absoluto de GitHub. Si se agota, se necesita elegir explícitamente una nueva vinculación privada y conservar el ledger antiguo; renovar el buzón automáticamente y reunir su historial entre épocas es trabajo posterior. Desde el corte offline B.4, un directorio retirado no acepta worker y un diario destino activado (`schemaVersion:2` con `ancestors`) sólo se abre con época y marcador de transición correlacionados; antes de abrir diario para escritura o iniciar transporte, el worker valida bajo el gate exacto de marcadores pendiente+completado de su config, de modo que una caída entre época y completado no reserva ni toca el diario y reconciliación sigue posible. En diagnóstico V2/V3 el gate del directorio padre de config se adquiere antes de la reserva durable y se mantiene hasta completar el POST: la contención entre configs del mismo padre devuelve busy sin reservar ni enviar, conserva el orden reserva antes de POST y no reenvía incertidumbres. Un pendiente sin completado exacto bloquea envíos y un marcador de transición sin época válida no crea diario vacío ni cae a legacy. Worker y remitentes usan `flock(2)` sobre el inodo de directorio (sin locks de nombre que se desenlacen; fail-closed si la primitiva no se verifica); si config y diario comparten directorio, el worker reutiliza el gate ya retenido verificando identidad, marcadores y locks legacy. Hereda `lastPostAt`/`lastFingerprint` y `ancestors`, mantiene el cooldown y bloquea cualquier ID reservado en épocas anteriores (un digest divergente detiene el worker y el mismo ID no se responde). Las revisiones con el preflight de handoff fallan cerradas ante el diario `schemaVersion:2` o el directorio retirado; las revisiones antiguas sin ese preflight (por ejemplo el piloto `9b16f0c` de #250) no leen el marcador de retiro y quedan fuera de esta garantía. Los estados v2 del borrador c3ff6e0 (sin transición/config markers) son incompatibles: se conservan y bloquean sin migración automática. Armado/revocación/envío de piloto no cooperan aún con este handoff y quedan fuera del gate previo a reserva; el planner B.1 y el contrato B.4 comparten el layout de configs con padre privado `0700` disjunto de directorios fuente/destino. La activación real, verificación del proveedor, supervisor y round-trip con Dot siguen bloqueados/pendientes; la pérdida simultánea de marcadores/diario en destino requiere verificación externa de época y los clientes/copias fuera del gate no quedan cubiertos. Esta garantía no sustituye pruebas operativas ni autoriza envíos. Las reservas inciertas, los límites de frecuencia, identidad, privacidad y bloqueo por páginas restantes no se relajan.

Tras una activación B.4 completa, un puntero privado de época
(`$STATE/di-up/diagnostic-epoch.json`, escrito por el operador; el escritor CLI
no forma parte de este corte) permite a la guardia devolver `handoff`
solo si el verificador compartido (una única implementación para TS, guardia,
`di-up` y bootstrap) valida con el root confiable del proceso el origen
retirado/locks, el `planDigest` B.1 recalculado, destino correlacionado con
diario v2/ancestros/cooldown, evidencia B.3/D.2 completa de todas las épocas y
pins de selección/lifecycle. Sin
puntero válido, los markers siguen bloqueando. `di-up` pasa el puntero
best-effort, latchea el modo handoff al arrancar y lo revalida antes de
relanzar watchers, usa la config destino para `history`/`inbox` y bloquea
fail-closed si el puntero desaparece sin caer a la config origen, evita
escribir en `di-diagnostics` `0500` y deja el grant/agentObservation como
`agent-observation-handoff-unverified` si no puede comprobarlo en origen. El
watcher diagnóstico **no se autoarranca**; `ensureWatcher('diagnostics')` y
`diUpWatcherRotationGuard` siguen denegando. La verificación real de proveedor,
la activación real y el almacén externo antirollback/S3 siguen pendientes.

La guardia de arranque (`di-rotation-startup-guard.mjs` +
`di-rotation-startup-bootstrap.mjs`, integrada en `di-up` y supervisor) usa un
**ancla Linux `flock` privada preaprovisionada** (archivo `$STATE/di-rotation-anchor`
0600, fuera de los directorios sustituibles del layout) sin crear/borrar en el gate, con flags obligatorios
`--rotation-anchor`, `--control-dir`, `--relay-config` y opcional
`--epoch-pointer`. Valida layout y ancla
(dev+ino+UID/permisos) antes y después, escanea los objetos retenidos y
detecta ausencia/sustitución antes del spawn. El inventario de escritores DI
marca los no migrados/legacy como no verificables y bloquea; `flock` no
protege renombres/sustituciones de un mismo UID no cooperante ni copias
antiguas. Observación read-only y exclusión cooperativa siguen separadas;
**BUSY siempre bloquea** sin fallback, sin PID/`/proc`, sin señales y sin tocar
par/journal. Un operador con control DI autenticado prepara la parada offline
del watcher con el procedimiento existente (`di-up stop`/parada de hijos
propios); mientras siga vivo los arranques/actualizaciones quedan bloqueados.

El supervisor se lanza mediante el bootstrap de confianza: lease y FD de
directorios necesarios heredados por stdio e IPC privado versionado
`VALIDATED→GO→ACK` con nonce y deadline monotónico Linux común comprobado antes
de GO/ACK; el plazo se fija al crear el proceso hijo y el padre lo mantiene
también tras recibir `VALIDATED` antes de GO/ACK, sin contarlo desde readiness;
el hijo valida los FD contra ancla/layout,
posesión no mutante por `/proc/self/fdinfo`, apertura independiente BUSY y
reescaneo de marcadores, sin servicios ni escrituras antes de GO; el padre
revalida antes de GO y espera ACK; los FDs se conservan hasta la frontera de
salida, las copias cierran sin `LOCK_UN` y no se propagan a nietos y el bucle de
readiness revalida el lease antes de marcar `running`/emitir. El ancla privada
se preaprovisiona una sola vez fuera del gate con
`node .github/scripts/di-rotation-startup-bootstrap.mjs --provision-anchor "$STATE/di-rotation-anchor" --execute`
(no crea/borra carpetas ni se ejecuta desde el gate). El supervisor retiene el mismo lease desde antes de
`journal.set(stopping,switch)` hasta parada/preflight/spawn/readiness/rollback
sin readquirirlo; BUSY previo no toca par/journal; un readiness fallido con
lease vigente registra el SHA fallido y revierte; `stopped/candidate-failed`
recuperable solo aplica si el gate quedó inválido y no hay hijos tras parada
probada, y parada incierta bloquea sin adopción ni replay. `di-up` sincroniza
sin autobloquearse, registra el OpenCode dedicado provisional en el momento de
crearlo y valida su salud con un temporizador independiente del evento de
readiness, contando el deadline desde la creación del proceso: si no confirma
salud autenticada dentro del plazo, limpia solo su handle propio; si la salud
quedó confirmada dentro del plazo, conserva el proceso aunque el stage real o
`running` lleguen después de 15 s, pero **revalida salud/proceso vivo** antes de
consolidar y no consolida un proceso muerto. Solo consolida tras readiness real
y último recheck del lease/identidad de directorios, limpiando únicamente
handles propios en rechazo/salida/timeout/error, conservando existentes o
compartido; `stop` espera la limpieza o reporta `stop-unconfirmed`. El estado
`opencode` y el watchdog comprueban liveness/salud del provisional incluso sin
evento de readiness y limpian si muere o se degrada; límite explícito: si el
supervisor nunca emite readiness ni termina y el provisional **sigue vivo y
sano**, puede permanecer `opencode-provisional-ready` sin segundo límite de
consolidación; no se promete limpieza automática en ese caso.

Cualquier parada no confirmada persiste `$STATE/di-up/stop-unconfirmed.json`
(0600) y bloquea el siguiente arranque/update/stop; si falla la escritura, el
bloqueo en memoria consultado por `start/update/stop` se mantiene y
`controlStorageReady` comprueba antes de lanzar una creación real `O_EXCL` +
fsync archivo/directorio + rename + limpieza en el directorio de control (no
solo `W_OK`), sin adoptar ni relanzar OpenCode previo si no puede garantizar el
marcador. Reconciliación explícita: con el operador habiendo verificado que no
quedan procesos DI propios, retira el marcador si existe (sin borrar locks ni
diarios ajenos) y ejecuta `di-up stop`; el controlador revalida handles propios
cerrados, ausencia de provisional pendiente y, para fallo de supervisor,
puertos 3000/4200 libres, y solo entonces limpia el bloque en memoria. El
OpenCode dedicado consolidado y retenido por `stop` no cuenta como handle
incierto y se conserva intacto. Mientras el marcador siga presente o quede
proceso/puerto incierto, `start`/`stop` siguen bloqueados. Un fallo verificado
de limpieza del OpenCode provisional propio se reconcilia en un único `stop`
posterior que confirme el cierre de ese handle. Los timeouts del cliente de
control (61 s) superan los plazos acumulados de parada del diagnóstico y
limpieza de procesos propios. Un cambio/retiro de grant con
supervisor vivo bloquea antes de efectos;
el siguiente arranque o update tras parada confirmada revoca la concesión
previa. BUSY nunca es éxito.
El watcher diagnóstico de una instalación independiente en estado `clear`
puede arrancar supervisado desde #298. `di-up` comparte el lease anclado del
supervisor; el worker valida FDs, identidad y marcadores de `controlDir` antes
de cargar la configuración o usar el diario, credenciales o red. Ante un
release antiguo, handoff, marcadores de rotación o estado incierto, el
arranque sigue bloqueado. `di-up.sh status` sale con código 1 cuando
`diagnostics` está bloqueado. La guardia offline de época no autoriza
rotación real ni sustituye el almacén antirrollback; #169 permanece abierta.

En `di-up status`, `diagnostics.running` y `supervisorLinked` indican que el
controlador confirmó el bootstrap del hijo propio, asociado al lease y SHA
del supervisor. `diagnostics.ready` requiere además una lectura reciente
del buzón privado por ese mismo hijo. `di-up logs` muestra etapas saneadas,
sin rutas, claves ni IDs del buzón. `update`, cambios de release y `stop`
esperan el cierre confirmado del handle de diagnóstico antes de proseguir.
Las reservas, el último envío y el cooldown se conservan al reiniciar.

`di-up status` añade `diagnosticsEpoch` como proyección read-only y saneada del
handoff verificado: `state` (`not-configured`, `blocked`,
`open-start-unconfirmed`, `handoff-verified`), `handoffVerified`,
`pointerState`, `lifecycleOpen`, `lifecycleSequence`, `lockState`,
`ownerState: "unverified"`, `workerState: "unverified"`, `stopConfirmed:false`,
`stopUnconfirmed`, `preSpawnOnly:true`, `operationalWorkerSupport:false`,
`scope: "offline-pre-first-start"`, `readOnly:true` y flags de autoridad en
falso. No incluye rutas, digests ni secretos y no modifica puntero, locks ni
journal. No deduce `running` de marcadores/locks/sockets ni `stopped` o
`alreadyStopped` de un lock libre o puntero inválido; informa no verificado. El
watcher de una época rotada sigue fallando cerrado (`rotation-startup-guard`). En este corte
la superficie pública de ejecución/owner y la escritura ejecutable del
puntero están retiradas. El verificador offline separa la evidencia sellada
inmutable del diario operativo vivo: admite una continuación legal tras la
primera reserva durable (`posts>0`, cooldown posterior, binding/ancestros
exactos) sin escribir ni restaurar el diario, mantiene negativos sobre
divergencias/evidencia sellada y no afirma antirollback del journal sin pin
externo ni parada segura. Ver
[diagnostic-rotation.md](diagnostic-rotation.md) y [reconcile.md](reconcile.md).

## Lectura puntual de agentes por el buzón privado (#241)

Etapa opcional de observación, no de control. El mismo worker puede responder
una solicitud V3 fija `agent-observation-request` (`request: "di-agent-observations"`)
desde el principal Dot previamente vinculado. El worker existente sin esta
concesión sigue funcionando como antes: no recibe ni responde V3. Una ausencia
de respuesta no prueba que haya cero agentes. No hay respuestas V3 espontáneas.

**No activar automáticamente:** además del config y journal de diagnóstico
existentes, el operador debe aprobar expresamente tres nuevos argumentos:

- `--agent-observation-dir /ruta/privada/registro`: raíz canónica del registro
  ya preparado, 0700, manifiesto y snapshots 0600, fuera del repositorio y
  disjunta del estado de diagnóstico y de la configuración/clave del relay.
- `--agent-observation-base-ref` y `--agent-observation-head-ref`: las dos refs
  exactas aprobadas del borrador privado perteneciente al mismo repositorio;
  si el PR deja de ser borrador o cambia una ref, el worker no seguirá.

No se heredan rutas `DI_AGENT_REGISTRY_DIR` ni `DI_MCP_AGENT_REGISTRY_DIR`.
Autorizar las rutas no autoriza a seleccionar, iniciar o controlar sesiones.
La concesión se fija al manifiesto, identidad del directorio y selección de
sesiones. OpenCode exige su configuración privada validada y fija su digest,
IDs normalizados y vínculos exactos. Otros adaptadores quedan limitados a las
identidades de sesión/vínculo ya validadas al arrancar. Una identidad nueva
no puede entrar mediante un snapshot posterior con el mismo manifiesto;
también se rechaza una selección OpenCode modificada antes de que el observer
publique el siguiente snapshot. Si cambia la concesión o deja de estar
accesible se invalida para el resto de vida del worker. La respuesta
V3 es entonces `unavailable`, `knownTotal: null`, sin filas. Una configuración
inválida de partida bloquea el arranque antes de hacer red. Reiniciar y renovar
la concesión exige acción local explícita; no duplicar el worker ni reiniciar
el journal existente. El arranque manual de tres argumentos no persiste el
permiso. El arranque supervisado puede comprobar una concesión explícita
previamente fijada como se describe a continuación; no se habilita en ningún
equipo por defecto.

En el modo de descubrimiento automático revisado en #246 (`retention: "live"`),
la concesión fija el manifiesto y el digest de la configuración
`{"schemaVersion":2,"discovery":"active"}`, no una lista fija de IDs. Por ello
acepta únicamente filas dinámicas de la única fuente `opencode` configurada,
con `binding: null` y IDs opacos deterministas (`SESSION-`/`AGENT-` de 40 hex
mayúsculas); cualquier vinculación añadida, identidad de otro formato o cambio
de manifiesto/selección revoca la concesión igual que en el modo explícito.
Esta ampliación solo es válida si el operador eligió explícitamente el
descubrimiento automático; no se activa por defecto ni relaja el resto de
comprobaciones de buzón, cooldown, capacidad o journal.

La respuesta `agent-observation-result` tiene `replyTo` exacto, lectura nueva
posterior a la solicitud, caducidad no posterior a la solicitud (TTL <=15 min),
y máximo cuatro filas externas ya seleccionadas y validadas. Solo IDs opacos
de referencia derivados del registro (no IDs/nombres de origen), estado,
fuente y fechas de observación, `binding` con ID de tarea explícitamente
configurado y attempt o `null`, y recuentos/cobertura acotados. Un binding no
es prueba independiente de la tarea real. No incluye texto de tarea, prompts,
conversaciones, nombres, rutas, modelos, costes, claves ni IDs del proveedor.
Los registros históricos/omitidos pueden ser `unknown`/`stale`; no indican
actividad actual. `knownTotal` es el número de filas externas conocidas de
fuentes observadas, no de agentes activos ni del total de sesiones del PC: es
`0` cuando una fuente externa observada confirma vacío (por ejemplo
descubrimiento activo sin sesiones activas), y `null` cuando ninguna fuente
está observada (ausente, stale/unknown o cobertura íntegramente no disponible),
aunque existan filas históricas en caché; en ese caso no se devuelven items ni
se inventa cero. Una fuente stale/unknown no aporta filas al recuento ni a
items aunque conserve evidencia antigua; cobertura parcial se indica en
`sources`. `omittedKnown` cuenta las filas conocidas fuera del límite;
cobertura parcial no es total.

La respuesta comparte la misma reserva durable previa al POST, identidad,
protecciones de replay, cooldown, lock y capacidad del diagnóstico existente.
Con 20 o menos plazas se conservan para solicitudes explícitas. Se bloquea
al alcanzar 200 comentarios verificados o 100 reservas durables. Una
entrega incierta no se repite.
Las precomprobaciones offline de rotación también bloquean IDs V3 reservados
en épocas anteriores; no activan ni renuevan un buzón automáticamente.
Los clientes antiguos pueden ignorar V3; el historial local anterior lo omite
deliberadamente y conserva su recuento en `ignored`, sin persistir sus tareas.

Solo se han añadido pruebas sintéticas offline del contrato/transportador y
journal. Para acreditar #241 falta activar la concesión local autorizada y
verificar que la conversación móvil prevista recibe una respuesta fresca
correlacionada de la sesión real observada, no del diagnóstico de salud.
Enviar una instrucción y recibir una respuesta de esa sesión sigue siendo
otra aceptación: V3 no despierta, asigna, pausa ni ejecuta nada.


### Comprobación local de visibilidad en el Centro de control

El puerto 4200 muestra las filas del mismo snapshot que sirve
`GET /api/agents` en la API local; no descubre sesiones por su cuenta. Si
falta una sesión conocida o aparece `selected-session-unavailable`, comparar
primero `di-up status` (`observer.source`, estado y motivo) con
`/api/agents` y con el proceso OpenCode que contiene realmente el ID
seleccionado. En modo `shared`, DI solo acepta el proceso y listener
descritos por el archivo privado `opencode/service.json` (0600, directorio
no escribible por grupo u otros); un puerto dedicado distinto no observa
sesiones del servicio compartido. El motivo `observer-source-unavailable`
indica que esa verificación falló, sin usar el registro o el puerto como
prueba de identidad.

En modo automático (`discovery: "active"`), el observador deriva
`parentSessionId` del `parentID` real y lee como máximo el padre inmediato de
cada sesión activa para publicar su fila cuando falta; nunca sigue la cadena
a ancestros adicionales. Por ello una hija inactiva puede aparecer como fila
padre enlazada si es el padre inmediato de una sesión activa (por ejemplo,
de una nieta activa); de esa fila padre no se sigue su propio `parentID` ni
se leen abuelos. En modo explícito solo se consultan los IDs seleccionados:
un padre no seleccionado puede quedar referido por `parentSessionId` sin
fila observada, y seleccionar un padre no incorpora ni autoriza a sus hijas.
Una hija solo aparece si se añade explícitamente en modo explícito o, en
modo automático, si está activa (sesión o shell activa) o si es el padre
inmediato de una sesión activa y se publica como fila padre enlazada.
Comprobar la relación
padre/hijo solo con metadatos locales de sesión (ID y `parentID`), sin copiar
títulos, prompts ni credenciales. Un estado `unavailable` o una lista vacía
no demuestran que no existan sesiones: pueden reflejar una selección o un
proceso observado incorrectos. La verificación del observador compartido
depende de `/proc/net/tcp` y `/proc/PID/fd` de Linux y espera como máximo 1 s
evidencia positiva del listener o socket verificado; si no la obtiene falla
cerrado sin enviar credenciales. No cubre a un proceso comprometido del
mismo UID que comparta, herede o transfiera descriptores del PID verificado.

### Concesión persistente en di-up

Solo el operador local puede aprobar el alcance para reinicios supervisados.
No se reutilizan automáticamente las refs de histórico ni se agregan sesiones.
Primero actualiza el checkout a una revisión validada, prepara el registro
privado con las sesiones exactas y verifica el borrador privado y sus refs,
la configuración del relay y los permisos locales. Si estás migrando un
controlador anterior, detén **solo DI** mediante
`bash .github/scripts/di-up.sh stop` y confirma la parada. No detengas ni
reinicies OpenCode compartido; no arranques un segundo worker de diagnóstico.

Desde la raíz del checkout, sustituye las dos refs de ejemplo por las
aprobadas. El preview **no** abre la clave, accede a GitHub, instala, inicia
procesos ni toca el journal; requiere las dependencias congeladas ya
instaladas y los directorios privados existentes.

```bash
STATE="$(realpath "${XDG_STATE_HOME:-$HOME/.local/state}")"
(
  cd apps/api
  node --import tsx ../../.github/scripts/di-diagnostic-relay.mjs \
    --config "$STATE/di-relay/relay.json" \
    --state-dir "$STATE/di-diagnostics" \
    --agent-observation-dir "$STATE/di-agent-registry" \
    --agent-observation-base-ref develop \
    --agent-observation-head-ref relay/private \
    --preview-agent-observation
)
```

Revisa localmente el alcance de tu selección y del buzón. Si lo autorizas,
copia exclusivamente el objeto `agentObservation` del resultado dentro
del JSON privado `$STATE/di-up/settings.json` (0600, dueño local, sin enlaces);
conserva los demás campos. Ese objeto contiene `baseRef`, `headRef`,
`grantId`, `grantDigest` y `stateDigest`. No copies el objeto de preview completo ni
publiques el registro, el resultado o la configuración. El digest opaco
vincula el directorio, manifiesto, selección e identidades aprobadas, la
ruta/configuración e identidad del buzón, refs exactas, identidad física del estado de diagnóstico y un identificador
aleatorio de esta autorización. No se guarda ningún ID de proveedor ni
clave en los settings de DI.

Arranca con el comando habitual `bash .github/scripts/di-up.sh`. Si ya
ejecutas un controlador que admite este ajuste, `bash .github/scripts/di-up.sh update`
lo relee incluso si el SHA del release no cambia. El arranque supervisado
admite V2 y, en una instalación inicial con lease verificado, V3 con la
concesión persistente completa. El worker supervisado no habilita V4.
El modo manual conserva su contrato.
Para revocar de forma durable, si hay supervisor vivo detén primero **solo DI**
con `bash .github/scripts/di-up.sh stop` y confirma estado saludable; un
`update` con el supervisor aún vivo y retirada/cambio de grant responde
bloqueado `agent-observation-revocation-requires-stop` sin efectos. Después
elimina el campo completo `agentObservation` y arranca o aplica `update`: tras
confirmar la parada de su worker, DI marca esa concesión revocada bajo el lock
de diagnóstico. El controlador conserva en
`$STATE/di-up/agent-observation-grant.json` (0600) la referencia de la última
concesión aplicada, de modo que la retirada o cambio de configuración con DI
detenido también produce revocación durable en el siguiente arranque/update y
reinicio; no depende del estado en memoria ni de que el controlador anterior
siga vivo. Restaurar el objeto antiguo no la reactiva y el arranque queda
bloqueado como `agent-observation-revoked`; en cada arranque se valida también
el `stateDigest` físico del directorio de diagnóstico. Detener DI normalmente
**no** revoca un permiso que siga configurado. Si la identidad del estado
privado no coincide o el lock sigue ocupado, no se puede certificar la
revocación, no se actualiza el contexto y se bloquea sin iniciar otro worker.

Al arrancar desde cualquier release, DI exige soporte explícito al pin
persistente. Una versión anterior usa solo V2. Con soporte, el worker
compara el digest antes de leer la clave o hacer red. Una discrepancia
revoca V3 y continúa V2 únicamente si el journal y el buzón lo permiten.
El worker comprueba el alcance también durante el sondeo y antes de enviar.
Un cambio de buzón detectado durante el proceso bloquea la entrega y
revoca el permiso. Una contradicción definitiva en la identidad privada del
repositorio, borrador, refs o principal que devuelve GitHub también marca
la concesión revocada y detiene el worker para reconciliación; un timeout o
respuesta desconocida no se confunde con una contradicción verificada.
Si se reemplaza físicamente el directorio de diagnóstico, se bloquea el
worker en vez de iniciar un journal nuevo o borrar un lock ajeno. Un
envío ya iniciado no se puede retirar; no se repite una reserva incierta.
La revocación se registra de forma durable en el estado privado de
diagnóstico, bajo el lock existente; restaurar la selección original o
reiniciar no renueva ese permiso. Si el directorio del diario quedó en modo
`0500` durante una transición de rotación, los snapshots y locks del doctor en
`di-doctor-state` siguen operativos, pero la revocación/grant en
`di-diagnostics` no puede escribirse y se degrada a no verificada hasta
reconciliar el directorio; no se mueven esos marcadores al estado del doctor. El máximo de 100 marcadores de revocación
bloquea nuevos permisos V3 sin descartar historial ni afectar reservas V2.
No borres marcadores ni journal. Para renovar tras cambiar de selección o
buzón, repite el preview local y aprueba el nuevo objeto; nunca actualices
el digest automáticamente. Si no se confirma la parada del worker, no se
inicia otro.

`di-up status` muestra `agentObservation` como no configurada,
pendiente de evidencia, release incompatible, revocada o grant y buzón
autenticados. Este último estado no prueba que exista una sesión actual
ni que una solicitud desde el móvil haya recibido respuesta: comprueba
una correlación V3 concreta y vigente con el interlocutor real. El
permiso no autoriza prompts, instrucciones, ejecución ni control.

### Piloto de creación remota y tarea en cola (#250)

Etapa V4 independiente y opcional: [guía de concesión local y prueba](remote-agent-pilot.md). Solo una sesión nueva de OpenCode 2.6.7 (por
defecto) o 2.7.0 (con concesión versionada explícita y verificación previa)
en una fixture privada, con mensaje fijo y `resume:false`. En 2.7.0
se comprueba además la cola propia y el estado de sesión; no acredita
ejecución del modelo. Usa el mismo
worker, binding y reserva durable previa; no usa la reserva de las últimas
20 plazas ni permite iniciar modelos. Una concesión de lectura V3 no da
permiso V4. Falta la ejecución de desarrollo con presupuesto e aislamiento
comprobados y la prueba real desde el móvil.

### Selección offline del supervisor para época rotada (#169)

El contrato `apps/api/src/delivery/diagnostic-rotation-supervisor.ts` modela
la selección durable de época y el reinicio del supervisor sin modificar
`di-up` ni arrancar workers: selección inmutable, cadena start/stop con head
externo obligatorio (`lifecyclePin` secuencia/digest) que depende de un
almacén independiente durable antirrollback (un rollback conjunto de registros
y pin no es detectable y se documenta como límite), compuertas de handoff/pin
B.3 con identidad de proveedor correlacionada y hash del diario destino
reconciliado exigido contra el diario destino sellado B.2 con bytes iniciales
(`posts:0`, sin worker offline; el verificador del puntero admite por separado
una continuación legal del diario vivo posterior a la primera reserva sin
afirmar antirollback ni habilitar supervisor/worker), bloqueo de
`lifecyclePin` sin selección
incluso tras restauración local total (nunca `unmanaged-legacy`), evidencia de
proveedor y de persistencia aceptada sólo como texto JSON primitivo comprobado
con `typeof` (sin coerción; `Buffer`, objetos, callbacks, getters y Proxy
rechazados sin acceso a propiedades) con límites de bytes y JSON, sin afirmar
garantías de no ejecución sobre otros inputs internos, y V3 explícitamente
bloqueado/no verificado sin migración.
Antes de cualquier permiso de lanzamiento se exige evidencia de persistencia
previa del pin start; aun declarada queda no verificada y el lanzamiento sigue
bloqueado (`workerLaunchPermitted:false`, `externalAntiRollbackPinStore:false`).
Todos los resultados son offline y mantienen `realActivationBlocked:true`,
`executionAuthorized:false` y `providerVerified:false`; los flags de red/
inferencia son sólo del módulo (`moduleExternalNetworkUsed:false`,
`moduleInferenceUsed:false`), sin afirmar ausencia global de efectos ni
ejecución de objetos JS ajenos. Sigue vigente el límite de capacidad del buzón
y la rotación operativa continúa bloqueada hasta disponer de garantías
compartidas, almacén de pin independiente durable, persistencia confirmada,
verificación real de proveedor y adaptador.
