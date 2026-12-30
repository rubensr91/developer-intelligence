# Centro de control de agentes locales
Propuesta de producto de Rubén, 2026-12-25. No se implementa ni autoriza
un motor mediante este documento. Extiende la arquitectura manual
(#69–82), el trabajo de preparación condicional (#83–86) y el nuevo
dashboard (#96).

## Experiencia objetivo
Una sección de DI permite saber, sin saltar de terminal:
- Qué agentes/sesiones locales están conectados, qué tarea y rol tienen,
  modelo si conocido, cuándo empezaron, estado y última señal.
- Qué está haciendo cada agente (timeline de eventos mínimos), si necesita
  una pregunta respondida, si produce salida, y consumo por stream con
  cobertura explícita. Sin inventar atribución, costes ni actividad.
- Qué decisiones requieren intervención humana: responder una pregunta
  ordinaria a esa sesión, rechazar/autorizar una petición de permiso
  separadamente, y solicitar parar o continuar solo cuando lo admite
  realmente el adaptador y el operador está autorizado.
- Historial de tareas, evidencias y resultados, incluso fallos, cancelaciones
  y sesiones desconectadas. No se confunde solicitud de cancelación,
  ACK, salida de proceso y parada verificada.

No es otro IDE: se mantiene OpenCode (u otro cliente) para trabajar;
DI reúne observabilidad, gestión de trabajo y control humano.

## Arquitectura candidata

```text
OpenCode / otro cliente local autorizado
  ↕ interfaz soportada y elegida explícitamente
Adaptador/bridge local de DI (identidad, alcance, capacidades)
  ↕ events snapshots; comandos tipados y supervisados [fase posterior]
API local DI: registro + ledger + política + inbox + feed
  ↕ API autenticada, feed SSE/WS local a decidir
Dashboard Angular: actividad, detalle, preguntas, controles
```

OpenCode es el primer adaptador candidato, no dependencia del dominio.
La selección de la interfaz exacta depende de documentación oficial
vigente, versión instalada y prueba autorizada. ACP es candidato de
negociación/lifecycle, no un sandbox. Una sesión preexistente que solo
permita observación se queda read-only; no intentar control de terminal
o proceso ajeno. La conexión es del backend/bridge local; el navegador
no recibe shell, credenciales ni acceso directo al proceso.
Autenticación y red local de MVP se conservan; sin exposición pública.

### Contrato y estado
Cada sesión registrada tiene identidad opaca de instancia/adaptador,
capacidad/protocolo/version, runId y attempt cuando existe binding explícito,
taskId/rol/provider/modelo solo cuando demostrados, revisión/heartbeat,
eventos y referencias mínimas. No asignar una sesión a tarea o persona por
carpeta, nombre, momento o logs heurísticos. Distinguir los estados
active, idle, waiting-for-human, paused (cuando probado),
stop-requested, stopped, failed, unknown y stale.
Un snapshot no confirma supervivencia del proceso; pérdida de heartbeat
produce stale/unknown, no stopped ni active. Reconciliar snapshots y
eventos de forma monotónica, correlacionada e idempotente; límite de
tamaño/retención y reconexión ante lag, sin polling agresivo. Mostrar
observación y última señal. Reutilizar #80 para streams de uso, no sumar
totales solapados o precios/allowance/cargos.

### Interacción y autoridad
Modo lectura primero. Para preguntas, cada elemento tiene id, sesión,
run/attempt, revisión, tipo, opciones y expiración; el texto de un
agente no es autoridad ni instrucción automática. El operador selecciona
respuesta explícitamente y la envía al id vigente; idempotencia,
confirmación de entrega y estado posterior. Una petición de acceso,
gasto, publicación o ampliación de alcance requiere aprobación separada
según política; no equiparar respuesta ordinary con permiso.

Controles tipados por capacidad comprobada (no por nombre del motor).
No ofrecer "pausa" si no existe pausa real; continuar solo estado
compatible y autorización válida. Cancelación es solicitud seguida
de observación y terminación confirmada por supervisor identificado;
si no puede demostrarse, unknown conserva reserva según #74.
Nunca comandos arbitrarios, señales sobre procesos ajenos, fallback
automático, cambio de modelo/plan, gasto, publicación ni ejecución
desde un navegador no autenticado. Cada acción ligada a versión y
run exactos con CAS, idempotencia y auditoría minimizada. No importar
logs completos, credenciales, prompts o código privado sin permiso.

## Entregas y orden
| Issue | Entrega | Dependencias |
| --- | --- | --- |
| [#110](https://github.com/rubensr91/developer-intelligence/issues/110) | Registro/bridge agnóstico, sesiones opt-in y contrato read-only | #69–80; #83 para adaptador real |
| [#111](https://github.com/rubensr91/developer-intelligence/issues/111) | Dashboard realtime y métricas | #110, #96, #80, #82 |
| [#112](https://github.com/rubensr91/developer-intelligence/issues/112) | Inbox de preguntas y decisiones explícitas | #110–111, #83 |
| [#113](https://github.com/rubensr91/developer-intelligence/issues/113) | Acciones tipadas supervisadas y cancelación verificable | #110, #112, #83–84, #74, #81 |
| [#114](https://github.com/rubensr91/developer-intelligence/issues/114) | Piloto OpenCode y validación de adaptador portable | #110–113, #83–86 cuando apliquen |

La primera demo debe usar mocks offline y ninguna credencial. Las primeras
dos issues dan valor observando sin controlar. Solo después, incorporar
interacción y control a capacidades demostradas. Para pilotar un entorno
local real, elegir versión, alcance y autorizar explícitamente; si
requiere modelo/gasto, revisar C/D y presupuesto por separado. Sin
autorización, no-run y mocks siguen operativos.

## Uso de DI observado en la consola local

Primera entrega de #276, solo local, opt-in y lectura. La consola muestra en cada fila de la fuente OpenCode externa configurada una etiqueta independiente del estado: **«Uso de DI observado»** cuando `GET /api/agents` expone `mcpUsageObserved: true` tras correlacionar una llamada MCP reciente con la clave opaca exacta de esa sesión, y **«No verificado»** cuando el booleano es `false` o falta evidencia fresca. Si la función local no está configurada (o hay `DI_HTTPS_ORIGIN` remoto y la API omite el campo), la etiqueta no se muestra. La etiqueta no es «conectado», no afirma trabajo en curso, ni autenticación de OpenCode, ni cobertura multi-CLI; no altera los tiles de estado, títulos, proyectos, consumo ni controles existentes.

Para habilitarla solo en una prueba local aislada con valores ficticios, crear un directorio privado fuera del checkout (`0700`) con `usage-config.json` (`0600`) que declare el cliente/instancia autorizada:

```json
{"schemaVersion":1,"client":"opencode","instanceId":"INSTANCE-OPENCODE"}
```

Configurar el servidor MCP local con `DI_MCP_USAGE_EVIDENCE_DIR` y `DI_MCP_AGENT_REGISTRY_DIR` (registro con la fuente `opencode` externa y descubrimiento activo), y la API local con `DI_MCP_USAGE_EVIDENCE_DIR` y `DI_AGENT_REGISTRY_DIR`; no configurar `DI_HTTPS_ORIGIN` remoto. No activar en el host real en esta entrega. La API calcula la frescura en cada `GET /api/agents` con caducidad de 120 s y revalida configuración/selección; la consola refresca el feed cada 15 s con retroceso hasta 60 s tras fallos. Si una actualización falla, el booleano verdadero se degrada a «No verificado» en filas e inspector abierto sin inventar estado de conexión, y no se añade el campo a feeds antiguos que no lo traían; el resto de campos se conservan. La consola solo pinta las etiquetas descritas; la captura, cola acotada, límite físico de 64, aislamiento de sesiones, ausencia de IDs crudos/títulos/argumentos/logs y límites de privacidad están en [MCP local](mcp.md#evidencia-local-de-uso-mcp-276-primera-entrega).

## Piloto #114: observar sesiones reales de OpenCode

El observador integrado con el registro ya no usa una allowlist fija de
versiones. Acepta cualquier versión OpenCode con sintaxis semántica válida
(`major.minor.patch`, con pre-release/build opcional) cuando el contrato HTTP
real que consume (`/api/info`, `/api/session/active`, `/api/shell` y
`/api/session/{id}`) valida cerrado: campos obligatorios, tipos, límites,
autenticación `401/403` y JSON de tamaño acotado. Un cambio inocuo de versión
(por ejemplo `2.6.7` a `2.7.0`) no bloquea por el número; una respuesta
incompatible, malformada o no autenticada falla sin reemplazar el último
snapshot válido. El manifiesto conserva su versión declarada (debe tener
sintaxis semántica válida) y el snapshot mantiene esa versión declarada para
no reetiquetar filas históricas; la versión viva verificada se guarda aparte
en `observedVersion` sin cambiar `version`. La versión declarada del manifiesto
es la identidad estable del registro y no se contrasta con la versión viva de
`/api/info`: la compatibilidad la decide el contrato de la versión observada,
nunca el número. `version`/`adapterVersion` son esa identidad declarada
(estable para enlace de uso y claves de presupuesto); `observedVersion` guarda
la versión viva verificada y se publica en `sources[]` y filas. En despliegue
remoto también se expone como metadato de versión del motor, aceptado como no
sensible (sin credenciales, rutas ni datos personales; la versión declarada ya
se publicaba en `sources[].version`). Un snapshot
previo con versión válida distinta se migra automáticamente al nuevo `version`
declarado; solo una versión de snapshot no-semver falla con motivo
`OpenCode snapshot source mismatch` (revisar/corregir el snapshot o usar un
`instanceId` nuevo), sin mezclar motores ni borrar historial. Al
observar una versión nueva válida se conservan `sequence`, sesiones, `binding`,
roles, eventos e historial sin borrarlos. Si `model` o `tokens` están presentes
pero dejan de cumplir el contrato esperado, la observación falla cerrada en
lugar de publicar nulos silenciosos; su ausencia (`model`/`tokens` no enviados
o `null`) es válida y se publica como `null`, sin inventar valores. Una
versión de manifiesto para OpenCode fuera de la gramática semver hace fallar
la fuente con motivo observable `unsupported-opencode-version` en la CLI y
`opencode-version-unconfigured` en `di-up`, en lugar de quedar sin señal. El `service.json` compartido sí exige que la versión del
descriptor coincida con la versión de `/api/info` del mismo PID verificado:
una discrepancia indica servicio/descriptor equivocado y falla cerrado. Esta
compatibilidad cubre solo las rutas HTTP y campos descritos en esta sección;
no certifica otras APIs de OpenCode ni amplía el piloto remoto, que mantiene
su pin propio; el plugin opcional de notificación relay también conserva su
pin exacto `expectedVersion` y queda fuera de esta compatibilidad; un upgrade
deja ese plugin en `disabled` silencioso hasta revisar su pin; el seguimiento
es la issue propia #292 de tipo bug en `area: relay`, referenciada desde #141
y #290 (no dentro de #141; motivo cerrado en vez de `disabled`), y esta entrega
solo afirma sobre las superficies que cubre (observer, registro y supervisor).
Si el operador actualiza la versión declarada en `registry.json`
con snapshot previo de versión válida, el observador migra automáticamente el
envelope a la nueva versión declarada conservando `sequence`, sesiones,
`binding`, roles, eventos, historial y el `observedVersion` por fila; un
snapshot previo con versión no-semver falla cerrado con `OpenCode snapshot
source mismatch` / CLI `{"status":"unavailable"}` (revisar el fichero o usar
un `instanceId` nuevo). Tras cambiar la versión declarada en `registry.json`,
la fuente aparece no disponible y se recupera sola en el siguiente ciclo si el
observador está en ejecución (si está parado, queda no disponible de forma
indefinida hasta arrancarlo): el snapshot almacenado aún tiene la versión
anterior y `apply()` exige igualdad estricta entre versión declarada y del
envelope, aunque el observador sepa tolerar y reescribir ese desajuste de
versión en el envelope al observar. Sin `observedVersion` por fila (snapshot legacy o fila retenida
heredada), sin observación no hay versión observada: fila sin versión observada
propia se publica sin versión observada (no se afirma versión de motor) y la
interrupción devuelve 409 conservador sin reserva hasta re-observar bajo la
versión viva; `sources[].observedVersion` es diagnóstico y no valida filas.
La disponibilidad de interrupción es solo una oferta; la mutación revalida la
versión observada propia de la fila y falla cerrada con motivo
`OpenCode version changed` si falta o cambió. Tras un cambio de motor hay una
ventana transitoria de hasta un sondeo (~15 s) —también normal para filas
anteriores al upgrade— en la que la interrupción devuelve 409 porque la fila
aún refleja el sondeo anterior; pasado el sondeo se permite (caso B) y la
evidencia viva de la tercera puerta rechaza si el motor reinició o cambió el
turno. El API `/api/agents` publica `observedVersion` en `sources[]` y en
cada fila, manteniendo `version`/`adapterVersion` como identidad declarada
estable; el feed remoto lleva versión declarada y observada, el cliente ignora
el campo nuevo (su tipo `Source` no lo declara y su validación tolera claves
desconocidas) y no se muestra en la consola; no se amplía `allowedPrefixes` a
`apps/api/src/app.ts`. Solo se publica la cadena de versión: sin rutas,
credenciales ni identificadores del motor. La prueba de contrato
2.7.0 de esta entrega usa fixtures locales; no accede, detiene ni reinicia el
servicio OpenCode real del operador.
Apunta al puerto de una instancia
dedicada que el operador haya iniciado con
`opencode serve --hostname 127.0.0.1 --port <puerto>` en un proyecto de
prueba, usando la interfaz HTTP documentada
([OpenAPI](https://opencode.ai/docs/build/api)). Pasar la misma credencial
`OPENCODE_SERVER_PASSWORD` al servidor y al observador mediante sus entornos
privados (usuario HTTP `opencode`). No descubre instancias ni accede a
las sesiones del servicio compartido por defecto. El operador puede elegir
explícitamente `observerSource: "shared"` en el archivo privado
`di-up/settings.json` y seleccionar los IDs exactos del servicio compartido
en el mismo registro. Solo acepta el descriptor privado `0600` del
servicio OpenCode (`opencode/service.json` en XDG_STATE_HOME, o bajo
`~/.local/state`), un puerto IPv4 loopback autenticado y el proceso del
mismo usuario con ejecutable, PID, inicio e identidad de escucha
verificados. El directorio padre del descriptor debe ser privado y sin
escritura de grupo/otros (`0700`); si el estado de OpenCode quedó con otro
modo, corregir el permiso local sin detener el servicio. Las conexiones
autenticadas comprueban la propiedad del socket aceptado antes de enviar
credenciales, incluyendo el estado `SYN_RECV` que produce `TCP_DEFER_ACCEPT`
del servidor real mientras solo se ha verificado el listener propietario.
El cliente HTTP envía solo la petición HTTP normal, sin bytes de activación
previos que un parser estricto pueda rechazar. La comprobación depende de
`/proc/net/tcp` y `/proc/PID/fd` de Linux y de un plazo máximo de 1 s para
obtener evidencia positiva; si no la obtiene, falla cerrado sin ampliar
acceso ni enviar credenciales. No defiende frente a un proceso comprometido
del mismo UID que comparta, herede o transfiera descriptores del PID
verificado.
Si la identidad cambia,
el observador queda indisponible y DI solo reemplaza su propio lector.
No inicia ni detiene el servicio compartido, no necesita iniciar el
dedicado en modo shared y no expone secretos, prompts ni control remoto.
Usar un instanceId distinto si cambia la fuente o su asignación.
Actualizar el checkout no cambia el controlador ya cargado en memoria:
para adoptar esta opción por primera vez, detener solo DI y arrancar de
nuevo desde el checkout actualizado, sin cerrar ni reiniciar OpenCode.
Si la parada no se confirma, conservar los procesos y diagnosticar el bloqueo.
Con un controlador compatible, `di-up.sh update` relee la configuración.

En un directorio dedicado privado (`0700`, fuera del checkout), registrar
la fuente en `registry.json` (`0600`). Para OpenCode la versión declarada debe
ser semántica de 3 componentes (`major.minor.patch`, con pre-release/build
opcional); observador, registro, servicio compartido y `di-up` consumen la
regex semver 3 del módulo único `opencode-contract.js` (única definición; CJS
con `checkJs:false` y fuera del glob eslint de `.ts`, cubierto por tests; el
supervisor aplica lo que sabe manejar, no la verdad del contrato) y si no la fuente falla
con motivo observable (`unsupported-opencode-version` /
`opencode-version-unconfigured`) en vez de quedar muda. Para otros adaptadores
`version` sigue siendo `label`. La versión declarada es identidad estable e
inmutable; `sources[].version` y `sessions[].adapterVersion` la conservan
(validFeed exige `src.version===adapterVersion`), y la compatibilidad la
resuelve el contrato de la versión observada, nunca el número.
`sources[].observedVersion` es la versión viva verificada: se expone también
en remoto porque `app.ts` esparce `sources[]`, y no se muestra en la consola
(cambio web fuera de alcance). `delivery-agent-console-health.test.ts` queda
revisado y sin cambios: solo cuenta `status` de sources. No es una allowlist
de versiones admisibles. Ejemplo ficticio:

```json
{"schemaVersion":1,"sources":[{"instanceId":"INSTANCE-OPENCODE","adapter":"opencode","version":"2.6.7","mode":"external"}]}
```

En el mismo directorio, crear `opencode-observer.json` (`0600`). Seleccionar
hasta ocho IDs exactos de esa instancia y asignar a cada uno un nombre
visible (`agentId`) y un vínculo explícito. Usar `binding: null` si no se
conoce la tarea. Los valores siguientes son ficticios:

```json
{
  "instanceId": "INSTANCE-OPENCODE",
  "sessions": [{
    "openCodeSessionId": "ses_demo1",
    "agentId": "AGENT-DEV",
    "binding": {"projectId":"PROJECT-DEMO","taskId":"TASK-DEMO","runId":"RUN-DEMO","attempt":1,"roleId":"ROLE-DEV"}
  }, {
    "openCodeSessionId": "ses_demo2",
    "agentId": "AGENT-QA",
    "binding": null
  }]
}
```

### Descubrimiento automático de sesiones activas (#246)

Para mostrar todas las sesiones activas del **servicio OpenCode compartido
del PC** sin seleccionar IDs manualmente, usar el fuente con retención viva y
la selección de descubrimiento activo (valores ficticios, `0600`):

```json
{"schemaVersion":1,"sources":[{"instanceId":"INSTANCE-OPENCODE","adapter":"opencode","version":"2.6.7","mode":"external","retention":"live"}]}
```

```json
{"schemaVersion":2,"instanceId":"INSTANCE-OPENCODE","discovery":"active"}
```

Por defecto el observador no conserva títulos. El operador puede añadir
`"includeTitle": true` a `opencode-observer.json` (selección explícita o
descubrimiento activo) para publicar como `observedTitle` únicamente el campo
`title` de esa sesión que ya devuelve la lectura autorizada
`/api/session/{id}`; «propio» indica solo pertenencia a esa sesión, no autoría
ni procedencia del dato. Antes de guardarlo se sanea de forma idempotente:
eliminación de controles C0/C1 y bidi/zero-width, normalización NFC, espacios
colapsados, recorte a 160 puntos de código con elipsis si excede y ausencia si
queda vacío o el valor no es texto. Es mutable entre revisiones (una ausencia
posterior lo borra y nunca se hereda del padre) y no se asocia a tarea, binding
ni rol. No se consultan prompts, mensajes, comandos ni rutas adicionales. La UI
lo rotula «Título de sesión» o «Título observado en OpenCode», con ausencia
explícita «Título no observado», y lo presenta como texto no confiable por
interpolación, nunca como HTML. No se envía a MCP, relay, health, logs ni a
`/api/agents` cuando hay un origen HTTPS remoto configurado. El título procede
de OpenCode y puede contener resúmenes o fragmentos de mensajes aunque DI no
consulte los endpoints de mensajes ni prompts: se trata como texto no confiable
saneado, se persiste solo en el snapshot privado local `0600` y no se sincroniza
a Git. Aunque `/api/agents` remoto omita el campo en HTTP, el dato sigue
persistido localmente en `0600` si el opt-in está activo. En
`DI_AUTH_MODE=local` (sin contraseña) o `single-user` sin `DI_HTTPS_ORIGIN` el
título se expone por loopback según el guard existente; un proxy mal configurado
que publique ese backend podría exponerlo. `observedTitle` es opcional y no
cambia `schemaVersion` del snapshot (sigue siendo 1): una API nueva acepta
snapshots antiguos sin el campo, pero una API anterior con `strictObject` rechaza
fail-closed el snapshot nuevo completo; actualizar observador y API juntos.

Con `"observerSource": "shared"` en `di-up/settings.json`, DI verifica la
identidad y autenticación del servicio compartido activo, como antes; este
modo no lo inicia, reinicia ni detiene. Una instancia dedicada tiene sus
propios datos y base, por lo que no ve las sesiones del servicio compartido:
no usar dedicado para este objetivo. El observador consulta únicamente
`/api/session/active` y los shells en ejecución de `/api/shell`, y lee el
detalle de cada sesión activa; no descarga la lista histórica paginada ni
conserva prompts, mensajes, comandos, rutas, `location` ni nombres de agente.
Sin `includeTitle: true` tampoco conserva títulos; con esa opción explícita solo
conserva el título propio saneado descrito arriba. Del `parentID` real expuesto
por `/api/session/{id}` solo deriva un
`parentSessionId` opaco (misma clave determinista de sesión de la instancia);
el ID crudo del proveedor no se conserva ni se publica. Si una sesión activa
apunta a un padre que no está en `/api/session/active` ni en shells en
ejecución, el descubrimiento consulta como máximo una lectura dirigida
`/api/session/{parentID}` para ese padre inmediato (sin listar histórico, sin
seguir el `parentID` del padre ni leer abuelos o ancestros adicionales). Ese
padre enlazado se publica como sesión inactiva con identidad, tiempos y
relación reales, pero con `model: null` y `usage: null`: no se recopila ni
expone su modelo o consumo innecesarios. Las sesiones activas siempre tienen
prioridad sobre los padres enlazados; el cupo total de 64 filas de sesión
reserva primero las activas (y shells) y solo usa los huecos restantes para
padres inmediatos en orden determinista. Si sobran padres candidatos, se
omiten sin tumbar el snapshot y el campo opcional `parentCoverage`
(`candidates`, `observed`, `unavailable`, `omitted`) lo declara por separado
de `coverage` de sesiones activas. Un fallo de lectura del padre que no sea
autenticación/redirección se aísla en `parentCoverage.unavailable` sin
inventar una fila padre ni alterar la cobertura de sesiones activas; una
autenticación o redirección rechazada del padre mantiene el fallo global
cerrado. Las filas de padres enlazados (`parentCoverage.observed`) se
contabilizan por separado y nunca como sesiones activas seleccionadas: la
validación de `coverage` descuenta esos recuentos declarados sin inferir
identidades, por lo que un padre observado no invalida el snapshot cuando una
activa queda ilegible y retenida. La API real 2.6.7 devuelve `/api/session` paginado con
hasta 200 elementos por página y metadatos de título; el descubrimiento
automático no usa esa lista. Se admiten como máximo 64 sesiones activas
distintas (incluidas las de shells en ejecución): un exceso falla cerrado,
conserva la última observación publicada y la CLI sin `--watch` emite el motivo
cerrado `active-session-limit` (en `--watch`, `status: unavailable` con ese
motivo). Los padres inmediatos enlazados no amplían ese límite de sesiones
activas: solo ocupan huecos libres hasta 64 filas totales y los sobrantes se
cuentan en `parentCoverage.omitted` sin bloquear el snapshot. Una versión con
sintaxis inválida o un contrato HTTP incompatible, autenticación/redirección
rechazada o fallo global de `/api/info`, `/api/session/active` o `/api/shell`
también falla cerrado y conserva la última observación publicada. Un cambio
entre dos versiones válidas no se trata como error por sí mismo: se valida el
contrato real de la sesión, la versión observada queda en `observedVersion` y
se conserva la versión declarada; si cambia la versión declarada, el snapshot
previo de versión válida se migra al nuevo `version` conservando filas e
historial; un snapshot previo no-semver falla cerrado. Un `parentID` que cambie
respecto a la relación ya observada para la misma sesión es un conflicto real:
si hay otras observaciones hermanas, esa sesión se aísla como no disponible en
`coverage`, se conserva su fila previa omitida y marcada `stale`/`unknown` y no
se acepta ni reemplaza la relación anterior; si todas las sesiones activas o
seleccionadas entran en conflicto, falla cerrado con el motivo tipado
`parent-conflict` y conserva la última observación válida. Una ausencia
posterior de `parentID` (o `null`) conserva el `parentSessionId` ya observado
en lugar de invalidar el snapshot. Las filas `parentOnly` no siguen ni
revalidan su propio `parentID`, por lo que no producen falsos
`parent-conflict` ni leen ancestros.

Un fallo atribuible a una sola sesión activa (404, detalle malformado, entrada
de actividad malformada para esa sesión, HTTP no-auth, respuesta excesiva o
transporte/timeout de esa lectura) se aísla como cobertura parcial: se publican
las demás sesiones y `coverage.selected/unavailable` cuenta la no disponible;
si había fila previa se conserva omitida y marcada `stale`/`unknown`, sin
inventar estado ni identidad nueva. Si todas las sesiones activas fallan, se
publica la cobertura completa no disponible y la fuente queda `unknown`
(no se presenta como cero activo ni como disponible). Los fallos globales de
autenticación/redirección no se enmascaran como omisiones de sesión.

Cada sesión descubierta tiene `binding: null` (no se infiere tarea ni
project), `observedRole` opcional extraído del campo `agent` real de OpenCode
(solo si cumple la etiqueta acotada de 1 a 64 caracteres
`[A-Za-z0-9][A-Za-z0-9._:-]*`; si falta o no es válido se omite sin inventar
ningún rol y nunca se deriva de `title`, `location`, binding, carpeta ni
relación padre), `agentId` opaco determinista derivado de instancia/ID de sesión y no
se habilitan capacidades de pregunta, interrupción ni control (`allowInterrupt`
no existe en este modo). El descubrimiento publica solo la observación
vigente: `retention: "live"` sustituye las filas presentes en cada snapshot
en lugar de acumular historial hasta el límite de 64; si la fuente falla o
queda stale/unknown, se conserva la última evidencia con ese estado, no se
inventa cero ni parada. El modo explícito anterior sigue siendo compatible y
mantiene su historial e interrupción opt-in; no mezclar las dos formas en un
mismo manifiesto/selección. El mismo `instanceId` puede migrar entre modo
explícito y automático: el snapshot automático lleva `discovery:"active"` y
cada modo usa su propio espacio opaco de `SESSION-`/`AGENT-`. Mientras está
activo el modo automático, las filas explícitas se conservan ocultas en
`history` (no se exponen en API/MCP/relay) para que al volver a explícito se
mantengan identidad, `binding`, eventos y revisión monótona, y el journal de
interrupción siga pudiendo reservar; un `binding`/`agentId` distinto para la
misma sesión explícita se rechaza. El registro exige `discovery:"active"` solo
en fuentes `opencode` externas con `retention:"live"`, y exige esa retención
para todo snapshot activo; un snapshot incompatible se rechaza conservando las
filas en caché sin borrarlas silenciosamente. El snapshot serializado máximo del
lector es 256 KiB; el presupuesto efectivo del observador es el 99% (259.522 B)
como margen de seguridad, con 64 sesiones, eventos e historial explícito
incluidos. Para sostener 64
sesiones con datos máximos, executionRef, revisiones largas y hasta el historial
explícito permitido, el observador conserva exactamente el historial oculto
explícito y, solo en las sesiones actuales, conserva un sufijo contiguo de
eventos por fila (al menos el último, con la revisión vigente) recortando
primero los más antiguos de forma determinista; no cambia identidad, binding,
`revision`, `heartbeatAt`, estado ni el último evento, y mantiene la
monotonicidad. La profundidad retenida puede variar según el presupuesto de
bytes; la UI evalúa la ventana cruda `agent.events` (no la lista filtrada de
actividad) y avisa cuando el primer evento retenido tiene revisión >1 de que el
historial anterior se omitió por límite, incluso si solo quedan heartbeats, sin
presentar el sufijo como historial completo. Si incluso el payload mínimo (identidades, metadatos, `parentSessionId` incluidos, historial
explícito exacto y un evento por sesión actual) supera ese presupuesto efectivo, falla cerrado con
el error tipado `snapshot-size-limit` (`code`, `reason:
minimal-payload-exceeds-limit`; la CLI directa emite ese motivo cerrado y sale
con código 1 sin `--watch`), no reemplaza el archivo, conserva la última
observación válida y puede recuperarse cuando el volumen baja; nunca escribe un
archivo que el lector vaya a rechazar. `di-up` no reenvía stdout/stderr del
observer supervisado: su estado refleja el último snapshot válido/stale, no el
motivo tipado de la CLI. Comprobación local con el servicio
OpenCode 2.6.7 activo: se observaron dos sesiones activas con IDs opacos,
`binding: null`, solo lectura y sin títulos por defecto (opt-in explícito
`includeTitle` para el título visible saneado), IDs crudos ni credencial en el
snapshot; el servicio no se inició, detuvo ni reinició. OpenCode 2.6.7 expone
`metadata` de sesión suministrado por el host (JSON arbitrario, heredado por
hijos/forks) además de `agent`, `projectID`, `parentID` o `location`, pero no
un campo de tarea estándar; DI solo usa `agent` validado como `observedRole`
propio de la fila (sin añadir lecturas, también para el padre enlazado con
`model`/`usage` nulos) y no usa ni infiere tarea desde `metadata`,
`projectID`, `location` ni mensajes; `title` solo se muestra saneado como
título de esa sesión cuando el operador lo activa, nunca como tarea, proyecto o
rol; puede contener fragmentos o resúmenes de mensajes y no se presenta como
texto neutro ni atribuido al operador. De `parentID` solo deriva la relación opaca
`parentSessionId` (inmutable una vez observada; se conserva si una lectura
posterior lo omite y un valor distinto se rechaza como `parent-conflict`, con
el aislamiento por sesión y fallo cerrado total descritos arriba); no se
hereda tarea, rol, binding ni estado del padre. Un uso futuro de `metadata` exigiría un namespace cerrado
y decisión explícita del operador sobre quién lo escribe y qué IDs opacos son
publicables; nunca se publicaría contenido libre.

### Relación de sesión padre en la consola (#246)

Cada fila del registro puede incluir `parentSessionId`, un `SESSION-` opaco
derivado del `parentID` real de OpenCode en el mismo espacio de sesiones de la
fuente (explícito o automático). El registro lo valida, rechaza que una sesión
sea su propio padre y conserva el valor inmutable una vez observado. En modo
automático solo se intenta resolver el padre inmediato de sesiones activas con
una lectura dirigida por hijo, aunque no tenga turno activo; nunca se sigue la
cadena a ancestros adicionales. En modo explícito solo aparecen las sesiones
seleccionadas y un padre no seleccionado queda solo como `parentSessionId` sin
fila observada. Un padre ausente o ilegible no se inventa ni se completa con
datos aproximados. No se expone el ID crudo `ses_` ni se atribuyen tareas o
roles por la relación; `parentID` también puede corresponder a un fork, no
solo a un subagente, por lo que la UI no afirma que una sesión haya sido
creada por otra.

El Centro de control muestra en cada fila un resumen de relación neutral
(`Sesión padre: AGENT-…`, `Sesión padre no observada`, `N sesiones hijas
observadas`) y, en el detalle, la sección «Relación de sesiones»: sesión padre
observada con su tarea, rol y estado declarados propios, aviso explícito si el
padre no está observado, y lista de sesiones hijas observadas con la tarea y
rol propios de cada una. El rol mostrado prioriza el `binding.roleId`
explícito de esa fila; si no existe usa su `observedRole` propio; si tampoco
existe indica explícitamente «Rol no observado». El filtro de búsqueda incluye
el rol observado y el hijo nunca hereda tarea ni rol del padre. Las ausencias
se indican como «Sin sesión padre observada» y «Sin sesiones hijas
observadas»; la sesión hija sin binding sigue mostrando «Sin atribución
explícita» y nunca hereda la tarea del padre. Si una
fuente informa `parentCoverage`, la vista indica padres enlazados observados,
no disponibles u omitidos por el límite de 64, aclarando que no son sesiones
activas ausentes. Los recuentos de sesiones hijas y relaciones reflejan el
snapshot completo del registro, también cuando el filtro de filas oculta al
padre o a algún hijo; el filtro de búsqueda sigue aplicando campos propios de
cada fila y el detalle abierto conserva la relación real del snapshot. Los
identificadores opacos se conservan en `<details>` de identificadores. La
prueba E2E cubre relación neutral, tarea distinta en hija, ausencia de padre,
cobertura de padres, no herencia, filtros, axe y peticiones sin cambios.

### Título observado y proyecto en la consola (#254)

La consola muestra en cada fila y en el detalle «Proyecto de ejecución» con
`binding.projectId` cuando existe un binding explícito. «Proyecto» corresponde
al espacio de trabajo observado. El `projectID` crudo del proveedor no se
publica como nombre. El título
observado (`observedTitle`) se rotula «Título de sesión» en la fila y «Título
observado en OpenCode» en el detalle, con «Título no observado» cuando falta. El
título puede contener fragmentos o resúmenes de mensajes y no es un texto neutro
ni de autoría confirmada; «propio» solo significa que pertenece a esa sesión.
La interfaz avisa de ello y de que se guarda en el snapshot local privado `0600`
aunque la API remota omita el campo. Se actualiza en cada snapshot (la
normalización NFC final hace el saneado idempotente), puede cambiar sin alterar
tarea, rol, binding ni proyecto, y una sesión hija nunca hereda el título del
padre. Todo el texto se renderiza por interpolación como dato no confiable, sin
HTML; el contrato estricto de snapshots, el cupo de 64 sesiones, el presupuesto
de 256 KiB y el aislamiento remoto se conservan. Las pruebas usan fixtures
ficticias y cubren sanitización e idempotencia API/web, ausencia, mutabilidad,
no herencia, single-user local frente a HTTPS remoto, etiquetas visibles,
proyecto no inferido, texto con HTML inerte, navegador, axe y ausencia de
títulos en MCP y relay.

Con `DI_AGENT_REGISTRY_DIR` apuntando a ese directorio tanto para la API de DI
como para el observador, compilar y ejecutar desde la raíz:

```bash
pnpm build
node apps/api/dist/opencode-observer-cli.js --execute --port 4096 --watch
```

Sustituir `4096` por el puerto elegido. Sin `--watch`, publica una sola
observación. En el Centro de control, ambas sesiones indican su adaptador.
La etiqueta de modelo es la **selección actual de OpenCode**; no certifica
qué modelo ejecutó cada turno. El stream `opencode-input-output` muestra
la suma de entrada y salida que expone OpenCode para toda la sesión: no
añade razonamiento ni caché, ni la presenta como gasto de la tarea o factura.
Los importes quedan desconocidos. Reservar una sesión por tarea si se quiere
que ese subtotal sea útil para compararlas.

Consulta identidad, turnos activos, comandos en ejecución vinculados a una
sesión y metadatos de los IDs elegidos. Por defecto descarta títulos; con el
opt-in explícito `includeTitle` conserva solo el título visible saneado descrito
arriba, y en ambos casos descarta comandos, PIDs y rutas; no consulta mensajes,
prompts ni logs. «Inactivo» indica que no se
observó un turno ni un comando activo. «Activo sin actividad reciente»
indica 90 s sin actualización desde la última actividad o inicio de la
ejecución; puede ser una espera normal. La señal de conexión es independiente.
La vista abre directamente la consola con la tipografía y los temas del
dashboard. Las filas alinean tarea, rol, modelo seleccionado, consumo y
estado para poder compararlos sin abrir cada sesión. El color solo
distingue estados y la acción de parada. «En curso» solo agrupa ejecuciones
activas; las sesiones inactivas y las pausadas tienen secciones propias. Un solo subtotal es
visible cuando hay una fuente; múltiples fuentes quedan desglosadas en el
detalle. El panel de detalle conserva la última señal y prioriza cambios
sobre los heartbeats repetidos. En pantallas anchas queda al lado de la
lista; en móvil se apila sin ocultar campos.
La publicación es atómica y conserva la última observación ante errores
globales (autenticación, versión, respuesta de actividad o shells inválida,
redirecciones, límites de respuesta o transporte); el registro la marca
caducada tras 120 s. Una sesión seleccionada puede desaparecer (404) o dar
datos de sesión malformados sin impedir que avancen las demás. El snapshot
incluye cobertura de selección parcial: la fila conocida se conserva con
su revisión, heartbeat e historial originales y se presenta como
`stale`, nunca parada ni fresca. Una sesión aún no observada solo cuenta
como ausente. Si ninguna se observa, el registro queda `unavailable`,
las filas anteriores `unknown` y la CLI indica indisponibilidad. Al
recuperarse, las revisiones continúan desde la última evidencia, incluso
tras reiniciar el lector. No se publica texto ni cuerpo de errores.
Actualiza el observador y la API juntos para interpretar este nuevo campo
opcional; una API anterior rechazará la cobertura de forma conservadora. Detener con Ctrl+C. Si una interrupción durante la
consulta deja el directorio de bloqueo `INSTANCE-OPENCODE.lock`, retirarlo
solo tras comprobar que no queda un observador para esa fuente. Mantener el
vínculo de la sesión fijo; para una nueva asignación, usar una nueva sesión.

### Interrumpir una ejecución

Solo en una instancia OpenCode dedicada al piloto: configurar DI en modo
`single-user` local, pasar a la API de DI el puerto fijo mediante
`DI_OPENCODE_INTERRUPT_PORT` y la credencial privada mediante
`OPENCODE_SERVER_PASSWORD`. Añadir `"allowInterrupt": true` únicamente a
las sesiones elegidas en `opencode-observer.json`. No configurar el puerto
si solo se quiere observar. Desde #179, el operador debe inicializar una vez
el diario privado **antes de iniciar la API** (desde la raíz del proyecto ya
compilado, con `DI_AGENT_REGISTRY_DIR` apuntando al registro privado):

```bash
node apps/api/dist/opencode-observer-cli.js --initialize-interrupt-journal --execute
```

La inicialización solo crea almacenamiento local, no habilita ejecución ni
contacta OpenCode. Reiniciar la API después del setup. En una actualización
desde el antiguo control en memoria, reconciliar primero los intentos previos:
no volver a autorizar una ejecución de resultado desconocido. El diario no
puede recuperar intentos anteriores a su creación.

El botón aparece solo con ejecución identificada, observación reciente y
reserva disponible. La confirmación nombra la sesión y la tarea y vincula su
revisión exacta: queda deshabilitada si cambia esa revisión, la ejecución o
la autorización mientras el diálogo está abierto. Requiere autenticar al
operador.

Se vuelve a comprobar la ejecución viva y después la selección, su vínculo y
revisión exacta del registro; solo se inicia la mutación HTTP tras persistir la
reserva. La UI informa de la interrupción confirmada de forma acotada solo con
ACK y ausencia de la ejecución en la consulta posterior, además del resultado
persistido. No confirma el fin del proceso ni de sus descendientes.
Si se pierde la respuesta, no se reenvía automáticamente ni se interpreta
como parada. La interrupción de turno actúa sobre la sesión exacta; OpenCode
no ofrece compare-and-set por turno. El historial de sesión se conserva.
No se envían señales de sistema ni se controla el proceso compartido de
OpenCode. Comunicación y modelo por turno siguen pendientes en #114.

Verificación local: dos sesiones sintéticas creadas en un servidor OpenCode
2.6.6 aislado, sin turnos de inferencia. El observador compilado confirmó
el modelo seleccionado; el panel compilado, abierto en Chromium contra la
API real de DI, mostró ambas sesiones y el detalle de la tarea y su rol.
En un segundo recorrido, un comando de una sesión apareció activo; su
interrupción autenticada se verificó contra OpenCode real mientras otro
comando siguió activo. La interrupción de turnos se probó con un servidor
HTTP sintético.
Los tokens y los fallos de transporte se verifican con respuestas sintéticas
por HTTP en `apps/api/src/delivery-opencode-observer.test.ts`.

## Registro local v1 (#110)

La API GET `/api/agents` usa el guard existente y no devuelve rutas ni
credenciales. Sin `DI_AGENT_REGISTRY_DIR` devuelve `not-configured`.
El operador crea un directorio dedicado absoluto, canónico, 0700,
propiedad de su UID, fuera del repositorio. Dentro, `registry.json`
(0600) enumera explícitamente hasta 16 instancias. Ejemplo sintético:

```json
{"schemaVersion":1,"sources":[{"instanceId":"INSTANCE-DEMO","adapter":"fixture","version":"1","mode":"fixture"}]}
```

Cada productor autorizado del mismo UID escribe únicamente su archivo
`INSTANCE-DEMO.json` (0600, JSON estricto, máximo 256 KiB),
mediante reemplazo atómico. La autenticación de productores es la
frontera del UID local, no una identidad criptográfica por proceso:
no protege contra otro proceso que ya controla el mismo usuario.
No se inspeccionan otras carpetas ni procesos. La configuración se
carga al iniciar la API, por lo que cambiar el registro exige reinicio.
La primera observación debe ser un snapshot completo. Después se
aceptan deltas consecutivos y snapshots completos de revisión mayor;
duplicados exactos son idempotentes, un hueco requiere snapshot. El campo
opcional de snapshot `coverage` contiene `selected`, `unavailable` y
`omittedSessionIds` (IDs de filas retenidas, no observaciones nuevas).
Debe ser coherente con la selección y no admite deltas hasta otro snapshot
completo. Se exponen solamente los dos recuentos en la fuente. Una
resurrección de filas omitidas exige avanzar su revisión; la evidencia
anterior y sus eventos solapados permanecen inmutables. Los productores v1
que no informan cobertura siguen siendo válidos.
Las revisiones y bindings no retroceden dentro del proceso API.
No persistimos un ledger de recepción: tras reiniciar, solo un snapshot
válido puede volver a poblarlo; los snapshots con cobertura conservan
explícitamente la evidencia histórica de las filas omitidas. La fuente y el heartbeat
caducan en 120 s; fallo de lectura => unknown, no stopped.
Una observación sintética se etiqueta fixture, nunca un agente real.
Las capacidades declaradas no habilitan control, únicamente se admite
observation probada por el productor. El campo usage es opcional, por
stream, con cobertura y estimación/list price/cargo/allowance separados,
siguiendo la semántica de #80: no se agregan streams ni se atribuyen
por coincidencia temporal. El adaptador debe enlazar explícitamente
proyecto/tarea/run/attempt/rol o usar binding null. Un adaptador real
OpenCode/ACP se verifica por separado en #114. No se conectan motores,
no se inspecciona el buzón relay como señal de agente activo y no se
envían comandos ni prompts.

Para construir un ejemplo de evento/snapshot, ver
`apps/api/src/delivery-agent-registry.test.ts`; los tests no usan
procesos ni modelos externos.

## Panel de agentes (#111)

Desde la navegación lateral, «Centro de control de agentes» muestra
la lista agrupada por estado, filtros por agente/tarea/proyecto y
detalle del binding, duración observada, timeline y consumo por
stream con cobertura. Las simulaciones se distinguen de sesiones
locales. No se muestran controles de ejecución ni mensajes privados.
La vista consulta un snapshot completo del GET privado cada 15 s
solo mientras está abierta, con backoff de 30/60 s tras error,
timeout y actualización manual; no inicia conexiones con IDEs.
Se degrada la última vista a unknown al fallar, sin inventar
confirmaciones de parada, y se reconcilia con el siguiente snapshot.
No se infiere actividad por la duración ni se muestra un coste cero
si faltan observaciones.

Los productores pueden reutilizar `projectAgentUsage` de
`delivery/agent-registry.ts` para proyectar el historial validado de
#80 (#82 usa el mismo modelo de evidencia). Requiere sourceKey, actorId
y binding exactos de proyecto/tarea/run/attempt/rol. Descarta streams
stale/conflict, no reetiqueta un agregado de tarea o intento como
consumo de agente ni suma streams. No abre archivos por su cuenta.
Hasta que un adaptador real aporte observaciones explícitas, el
consumo queda desconocido. Las referencias de timeline son IDs
opacos autorizados por el productor, no enlaces arbitrarios.

## Bandeja de preguntas (#112)

El registro v1 acepta opcionalmente `questions` en una sesión que declaró
`questions` y tiene binding explícito. Cada pregunta usa ID, revisión,
tipo ordinary/permission, contexto mínimo (sin prompts completos),
opciones, texto permitido, creación, expiración y estado. Un cambio de
contenido requiere una revisión nueva. No se asignan preguntas por
nombre, carpeta ni timestamp. Una pregunta externa se muestra **solo
lectura**: la capacidad de responder de un adaptador real aún no está
demostrada. El backend no interpreta texto de agente como instrucciones.

La fixture de interacción está desactivada por defecto. Para probarla
en tu instalación local, configura autenticación monousuario con la
contraseña privada de [seguridad](security.md) y arranca la API con
`DI_AGENT_INTERACTION_FIXTURE=1`. No pongas la contraseña en Git ni chat.
Sin autenticación o con proxy HTTPS, la fixture sigue solo lectura.
El centro de control muestra una pregunta ordinaria, una solicitud de
permiso que solo admite **denegación**, y una segunda pregunta de ejemplo
tras responder la primera. No hay motor, modelo, inferencia ni gasto.
Cada fila está marcada simulación. Reiniciar crea una identidad nueva,
no recupera ni reenvía acciones.

La ruta GET /api/agents/questions agrega únicamente preguntas registradas
y la fixture opt-in. POST /api/agents/questions/respond solo se permite
en esa fixture, loopback, single-user, mismo origen, cabecera explícita de
acción, JSON acotado y sin forwarding/chunking. La respuesta se liga a
instancia, sesión, tarea, run, intento, revisión de sesión/pregunta,
requestId y confirmación de operador; la retransmisión exacta devuelve
el mismo recibo sin gasto o segunda respuesta. Un ID reutilizado con
otro contenido, una revisión obsoleta, expiración o pérdida de conexión
se rechazan. No se guarda texto de respuesta ni se emiten comandos.
El ACK simulado es distinto del estado del agente; perderlo produce
unknown y no se reenvía automáticamente.

Las decisiones de permisos no se mezclan con respuestas ordinarias.
En esta fase no hay ninguna ruta de aprobación de acceso, ejecución,
publicación o gasto; solo denegación explícita de la solicitud simulada.
La revisión de permisos real necesita política, auditoría y capacidad
demostradas en un adaptador autorizado.

Pruebas: contrato y HTTP local, identidad/idempotencia, expiración,
pregunta siguiente, denegación, conexión perdida y ACK desconocido;
Playwright mock, teclado/accesibilidad y sin peticiones externas.

## Pausa, reanudación y cancelación supervisadas (#113)

La segunda fixture es independiente del registro de sesiones reales y de
la bandeja de preguntas. Por defecto está deshabilitada. Únicamente para
probar el comportamiento, configurar autenticación single-user local y
`DI_AGENT_CONTROL_FIXTURE=1` al arrancar la API. Su panel muestra capacidades
probadas **solo en un adaptador simulado en memoria**, identidad de sesión,
tarea, run, intento, plan, revisión y estado observado. En ausencia de
autenticación la fixture es informativa. Los agentes externos siguen solo
lectura; el estado paused de una observación externa no concede capacidad
de reanudarla.

La ruta GET /api/agents/control consulta la fixture. La única nueva ruta
POST /api/agents/control/request exige autenticación local, cabecera de
acción, mismo origen, JSON acotado y flag explícito; no acepta comandos,
señales, PID, actor, modelo ni parámetros de ejecución. El operador elige
la acción y confirma (también cancelación) con binding y CAS exactos.
El requestId hace idempotente el recibo exacto. No se repite una acción
con otro ID/revisión después de ACK perdido.

El adaptador simulado confirma la recepción por separado y publica su
observación. En pausa/reanudación se conserva el único intento y la reserva
del ledger #74; nunca re-reservar, despachar o autocorregir (#81) desde el
control. El ledger debe seguir en la fase de implementación activa y el
plan y reserva vigentes. En cancelación se registra request-cancel,
manteniendo reserva, aunque el adaptador haya enviado ACK. Solo el
supervisor **fixture** registra confirm-stop y liquidación cuando su
observación sintética confirma raíz y descendientes. En desconexión,
ACK perdido, timeout, expiración o terminación parcial, se registra unknown
y se conserva la reserva. No hay fallback a matar un proceso, ni
reconciliación automática. La fixture usa valores cero de modelo y coste;
la duración y la reserva se etiquetan como simuladas. El reinicio genera
otra instancia, no recupera ni relanza intentos.

Ejercitar esta fixture prueba el contrato, no demuestra que OpenCode u otro
motor soporte realmente estas acciones. Antes del piloto real (#114) se
requiere el adaptador específico, capacidad y autoridad verificadas y
aislamiento/cancelación #83–84, más autorización y presupuesto si hay
inferencia. No se desbloquea ejecución real por activar la fixture.

Validación: tests de ledger, pausa/reanudación sin nueva reserva, CAS,
idempotencia, rechazo de permisos, cancelación ACK sin stop, confirmación
sintética de ambos niveles, pérdida de conexión/timeout/desconocido y HTTP
exacto; Playwright mock de confirmación y estado/ACK separado, accesibilidad.

## Inicio y comunicación (#160–161)

La pantalla inicial es el centro de agentes; Resumen, Job Intelligence, Radar, habilidades y CV se conservan en navegación secundaria. El histórico usa solo GET local de lectura, distingue fixtures de observaciones, permite filtrar dirección/tipo y se deja de consultar al salir. El supervisor puede recibir `--agent-registry-dir` y `--history-dir` explícitos; solo para API, sin credenciales ni control. Ver [contrato y activación](relay-conversation-history.md).

## Comprobar la conexión del centro de agentes (#165)

La API local ofrece un resumen diagnóstico sin identificadores, modelos, texto
de comunicaciones ni rutas. Comprueba también el proxy de desarrollo usando:

```bash
curl -fsS http://127.0.0.1:4200/api/agents/health
```

En modo single-user local, autenticarse con la credencial privada sin copiarla
en el comando o en logs (por ejemplo `curl --user operator` solicita la clave).
El GET mantiene el guard existente y no-store; en una instalación con origen
HTTPS configurado responde `remote-disabled` sin leer los observadores. No se
habilita ningún permiso ni se contacta OpenCode o GitHub.

`registry.status` distingue no configurado, parcial y no disponible. Los
recuentos por estado efectivo y modo `external` / `fixture` están separados;
`stale` y `unknown` no cuentan como agentes activos. Un total cero en un
registro no configurado no prueba ausencia de agentes. `history.status`
distingue fresh/stale/stopped/not-recorded/not-configured/unavailable;
`messageCount:null` significa que no hay snapshot visible, no cero mensajes.
El origen sintético no acredita comunicación real. La consulta del resumen
no demuestra recepción, ejecución, control, ni sustituye la observación
independiente de salud del supervisor.

### Diario durable de interrupciones (#179)

El módulo privado `OpenCodeInterruptJournal` conserva las reservas del control
opt-in existente. El almacenamiento por sí mismo no envía peticiones HTTP,
señales, acciones de motor o autorizaciones. Su inicializador
explícito `initializeOpenCodeInterruptJournal(registryDirectory)` exige el
registro privado existente (`0700`) y crea únicamente el directorio nuevo
`opencode-interrupt-journal` (`0700`) con `journal.json` (`0600`). Nunca se
inicializa al abrir ni ante pérdida/corrupción. Un directorio previo, incluso
vacío, impide reinicializar. No ejecutar el inicializador para “arreglar” un
diario perdido; conservar evidencias y reconciliar de forma explícita.

Cada reserva vincula instancia y sesión opacas, referencia de ejecución,
revisión exacta, inicio observado, ámbito (`turn`/`shell`), identificador de
reserva y fecha. Antes de que el controlador envíe una mutación, la reserva
debe quedar persistida: bloqueo exclusivo entre procesos, fichero
temporal privado, sincronización de datos, reemplazo atómico y sincronización
del directorio. Un bloqueo huérfano no caduca ni se borra automáticamente.
Se valida el contenido acotado y su digest; una ruta insegura, un enlace, un
cambio de permisos, una entrada contradictoria o un diario ausente bloquean
nuevas reservas. No es una defensa contra un proceso hostil con el mismo UID o
root, ni una copia de seguridad contra la pérdida de todo el directorio.

Solo la instancia que reservó puede completar esa reserva exacta una vez con
`interrupted`, `not-interrupted` o `unconfirmed`. Tras perder la respuesta o
reiniciar, una reserva sin resultado sigue `reserved` (resultado desconocido),
no se reenvía ni convierte en éxito. Ninguna referencia ya reservada puede
reutilizarse, aunque el resultado sea negativo; para la misma sesión, una nueva
referencia requiere revisión e instante de inicio estrictamente posteriores.
El límite es de 128 registros persistentes, sin rotación ni expulsión automática;
el diario lleno deniega nuevas reservas pero permite completar las existentes.

Los estados representan el resultado del intento de interrupción, no prueba
de terminación de procesos ni cambio de estado del agente. El controlador
valida de nuevo la selección, registro y ejecución viva antes de reservar.
Una respuesta perdida se registra `unconfirmed` cuando se puede persistir;
si falla persistir el resultado, la reserva sigue impidiendo el reenvío. El
endpoint nativo de sesión no ofrece CAS por turno, así que las comprobaciones
locales no eliminan la carrera dentro de OpenCode. No se conservan comandos,
prompts, credenciales, rutas de proyecto ni IDs crudos del proveedor. El diario
no se publica en el feed de agentes ni se reinicia al recargar la UI.

### Bandeja de atención (#180)

`projectAgentAttention` genera una bandeja de solo lectura a partir de las
observaciones validadas del registro. El GET existente `/api/agents` incluye
`attention` sobre el mismo snapshot, bajo el guard y no-store actuales; no hay
peticiones adicionales, endpoint de mutación ni permisos. El panel muestra
alertas externas y de simulación por separado, con prioridad y cobertura. Los
identificadores de alerta son opacos y deterministas
por modo, fuente, sesión y pregunta (cuando corresponde): no cambian con un
heartbeat, la versión de una pregunta, su caducidad o el paso de stale a unknown.

La prioridad muestra primero fuentes externas, después fixtures/simulaciones;
en cada grupo, las solicitudes de permiso, preguntas vencidas/desconocidas,
observaciones sin cobertura y fallos reportados preceden a las demás preguntas
y esperas. Cada lista limita la salida a 64 filas e indica cuántas externas y
cuántas fixture se omitieron. La falta de cobertura de una fuente no genera
un aviso duplicado por cada sesión; si una sesión concreta pierde observación
mientras la fuente sigue conectada, tiene una alerta propia. No se interpreta
stale/unknown como fallo, parada o resolución de pregunta.

La caducidad procede del plazo explícito de cada pregunta, no de la antigüedad
de un heartbeat. Una espera sin pregunta no tiene plazo inventado. Un fallo
terminal exige estado y evidencia de evento terminal coincidentes y se presenta
como último hecho reportado, incluso si luego se pierde conexión. Las respuestas
observadas `answered`/`denied` tienen el mismo ID que la alerta correspondiente;
si reaparece una pregunta, conserva su ID. La mera ausencia no se registra como
resolución. La proyección es una foto acotada, no un historial ni un sistema de
notificaciones. No almacena ni incluye texto de preguntas, opciones, rutas,
modelos, credenciales, comandos ni permisos. La proyección servidor tampoco ofrece acciones ni estima presupuesto o tokens;
las alertas locales de sesión usan observaciones validadas y preferencias
del navegador en el apartado siguiente.

La UI valida el contrato y su instante contra el feed; una proyección ausente,
inválida o una conexión perdida deja la bandeja no disponible, sin presentar
alertas o resoluciones antiguas como actuales. La ausencia de registro o la
cobertura incompleta no equivale a cero trabajo. El detalle de respuestas
observadas solo presenta IDs opacos y estados explícitos; no almacena un
historial adicional. Las pruebas HTTP usan el registro privado real de una
fixture y las de navegador usan la proyección real sobre datos sintéticos,
sin motor, mensajería ni acciones de control.

#### Alertas locales de presupuesto de sesión (#180, fase C)

La bandeja incorpora un grupo separado de **presupuestos locales de sesión
externa**, reutilizando la preferencia exacta de #185 (`di.session-budgets.v1`)
y sus umbrales de 70/90/100 %. No se modifica la proyección servidor ni se
transmiten límites, no se hace otra consulta HTTP ni se atribuye consumo de una
tarea a un agente. El inspector y la bandeja comparten un lector/escritor local
reactivo: guardar, quitar o borrar actualiza la misma pestaña; al reabrir se
lee la preferencia persistida. Un almacenamiento inválido o inaccesible deja
la evaluación no disponible; no se sobreescribe una configuración corrupta al
guardar, solo se permite borrado explícito.

Cada aviso corresponde a la instancia/sesión/adaptador/versión, stream y
dimensión exactos de una preferencia validada; no suma streams ni dimensiones.
Una observación parcial puede acreditar que su cota inferior llegó a un umbral,
pero por debajo del 70 % sigue indeterminada. Un subtotal sin faltantes
declarados no garantiza margen. Sesión ausente, simulación, stream diferente,
cobertura caducada/desconocida o pérdida del feed mantienen configurado el
presupuesto con resultado indeterminado y sin mostrar un subtotal anterior
como actual. No se registra una resolución por desaparición o desconexión. Los límites
preexistentes del subtotal `opencode-input-output` sin total normalizado
verificado (#214) quedan indeterminados: no se muestra ese subtotal como
consumo de presupuesto ni se genera un aviso de umbral.

Máximo de 32 preferencias y 16 avisos visibles (100/90/70 % antes de los
indeterminados; desempate por identidad exacta), con número omitido y recuento
de subtotales actuales por debajo del umbral. No hay acciones ni ejecución,
bloqueo, saldo disponible, gasto estimado ni control automático. Los presupuestos
**de tarea** importada siguen en su panel independiente y se agregan en un
grupo separado de la bandeja (fase D), sin duplicar la consulta de tareas.


#### Alertas locales de presupuesto de tareas importadas (#180, fase D)

La bandeja muestra las preferencias `di.task-budgets.v1` en un grupo separado
de las alertas de registro, sesión externa y simulación. El panel existente
**Consumo por tarea importada** sigue siendo el único lector del GET
`/api/agents/task-usage` (consulta inicial, actualización manual y cada 60 s);
comparte esa observación y las preferencias mediante estado local de la vista.
La bandeja no emite peticiones adicionales ni transmite límites. Guardar, quitar,
borrar, recargar o perder la lectura se refleja en la misma vista. Un
almacenamiento inválido exige borrado explícito, no se sobreescribe al guardar.

La identidad exacta es adaptador/versión, digest de tarea de origen, stream y
dimensión; no se enlaza ni se atribuye a agente, sesión, fixture o ejecución DI.
El panel muestra además el estado de la declaración persistida (#186): posible
declaración explícita por digest de observación (no prueba exacta de vínculo),
expirada, revocada, ambigua por coincidencias/conflicto/histórico mixto,
ambigua por intento conflictivo sin declaración persistida, ausente, sin
configurar o ilegible. El estado del inventario (`linkDeclarations`) se muestra
separado del estado de consumo (`feed.status`) y fuera del snapshot: un
consumo `not-configured`/`unavailable` con inventario `ok` no se etiqueta como
`DI_TASK_USAGE_LINK_DIR` sin configurar ni como ausencia; `not-configured`,
`unavailable` y `remote-disabled` tienen mensaje propio. La UI usa
`declarationPersisted`/`conflictAttempt` para no asumir que
`match: observation-digest-only` implica una declaración persistida. La
coincidencia no verifica la instancia de origen, no cambia el binding
`unlinked-task` ni atribuye consumo a un agente; las fuentes pueden haber
cambiado desde la confirmación. [Detalle](task-usage-link.md).
Se reutiliza `taskThreshold` para los umbrales de 70/90/100 %. Los subtotales son
importados, de colección parcial y **frescura de ejecución no observada**. Una
lectura en caché válida (<60 s desde `readAt` a `checkedAt`) se etiqueta como
tal; una lectura con fechas inconsistentes o regresivas, caché caducada, tarea/stream no
observado, fuente/capacidad perdida o acceso remoto no acredita datos actuales
y el presupuesto sigue indeterminado sin subtotal anterior. El estado del
registro de agentes no afecta a la lectura independiente de tareas.

Como en sesión, una cota inferior importada puede haber alcanzado un umbral;
por debajo no implica margen ni resolución. Máximo 32 preferencias y 16 avisos
visibles, prioridad 100/90/70 % antes de indeterminados, con omisiones
explícitas. No se estiman valores ausentes, no se suman fuentes/dimensiones y
no se verifica saldo ni se ejecutan acciones, permisos o enforcement.

### Contrato de timeline estructurada (#181, fases A+B)

`AgentLifecycleProjection` es una proyección en memoria sin transporte ni
controlador. Cada instancia se vincula explícitamente a un modo (`external` o
`fixture`), familia de adaptador (`opencode`, `codex`, `acp`, `fixture`), versión
numérica exacta, instancia, sesión y ejecución opacas. El conjunto cerrado de
capacidades de observación se declara en esa configuración; no demuestra que
la capacidad esté disponible o verificada en un motor real. El futuro adaptador
deberá verificar versiones y capacidades antes de usarlo. No atribuye tareas
ni convierte una simulación en observación externa.

El sobre v1 exige cursor secuencial positivo, instante UTC y un evento tipado:
inicio/finalización/fallo/interrupción de **esa ejecución**, resultado de paso o
herramienta, retry, compacción o uso acumulado reportado. Los resultados son
enumeraciones, no texto libre. No existen campos de comandos, rutas, contenido,
razonamiento, mensajes, resultados de herramienta ni ACK de control. Una
muestra de uso conserva valores enteros no negativos reportados por dimensión
(input/output/razonamiento/cache/coste en micro USD), sin sumarlos, estimarlos ni
rellenar datos ausentes con cero. Se conserva cursor e instante de cada última
muestra conocida; un descenso no se interpreta ni corrige automáticamente.

Se conservan 64 eventos validados y sus huellas de deduplicación, más contadores
de eventos efectivamente observados (no totales del motor). El replay idéntico
retenido no cuenta dos veces; un replay incompatible/evicto, hueco de cursor,
mensaje malformado, versión/identidad incorrecta, pérdida de conexión,
fragmento incompleto u overflow deja la vista actual `unknown` y cobertura
histórica `partial`. No se infiere parada/fallo por ausencia, ACK o desconexión.
Se conserva el último estado reportado como evidencia histórica, no actual.

La recuperación requiere un snapshot explícito v1 con la misma identidad,
cursor no inferior al máximo visto y evidencia temporal no regresiva; una copia
vieja no acredita reconexión. Un snapshot terminal explícito puede recuperar la
vista actual, pero no rellena eventos ni contadores perdidos ni convierte la
cobertura parcial histórica en completa. No se permite reutilizar una ejecución
terminal como ejecución nueva. Esta fase no abre conexiones HTTP/SSE ni se
atribuye a un motor real. La fixture siguiente ejercita el contrato normalizado,
no el protocolo de un IDE.


#### Framing sintético de metadatos (#181, fase B)

`LifecycleMetadataFixture` acepta únicamente frames JSON normalizados v1
separados por LF (CRLF admitido), en modo `fixture`, adaptador `fixture` y
versión `1`. El primer frame `hello` vincula exactamente instancia, sesión,
ejecución y capacidades declaradas; los frames `event` y `snapshot` usan los
contratos ya validados. No es el parser SSE/HTTP de OpenCode 2.6.6 (ni de ACP,
Codex u otro IDE) y no verifica compatibilidad, capacidad ni autenticidad de
un motor real. La lista `fixtureProvenCapabilities` solo recoge capacidades
cuyo evento/snapshot sintético fue aplicado, aparte de las declaradas (prueba
histórica solo de fixture, `proofScope:fixture-history-only`); no se
promueve a autoridad de ejecución (`engineVerified:false`).

Máximo de 4 KiB por frame, 64 KiB por chunk y 16 frames completos por chunk.
Los límites de bytes y cantidad se comprueban antes de aplicar el chunk.
Fragmentos válidos se acumulan solo hasta el delimitador, sin exponer bytes ni
conservar payloads; el único fragmento incompleto acotado se descarta al fallar
o desconectar. El decoder estricto rechaza UTF-8 inválido, claves duplicadas,
campos desconocidos, versiones/identidades distintas, ausencia de `hello` y
mensajes malformados. No admite prompts, comandos, rutas, argumentos ni
resultados de herramientas. No interpreta ACK como parada, no infiere pausa
ni calcula totales de tokens o coste a partir de subtotal OpenCode legado
(#214), ausencia, campos faltantes o dimensiones no observadas.

Un fallo de framing/overflow o desconexión deja estado `unknown`, cobertura
histórica `partial` y requiere reconectar con un nuevo `hello`; este por sí solo
no recupera observación, sino que requiere snapshot explícito fresco del cursor.
Un hueco o replay incompatible de eventos válidos requiere reconciliación por
el proyector; los duplicados idénticos retenidos no vuelven a contar. No se
rellena historia ni se declara un terminal por ausencia. Todas las pruebas son
fragmentos y frames sintéticos offline, sin red/SDK/proveedor/modelo, señales de
SO, UI o controles. El adaptador real futuro necesita evidencia fijada de su
versión y protocolo antes de implementar captura SSE u observación viva.

## Observación MCP local (#241, primera etapa)

El CLI stdio opcional puede mostrar el registro de agentes mediante la concesión privada y explícita `DI_MCP_AGENT_REGISTRY_DIR` y `DI_MCP_ENABLED=true`; véase [MCP local](mcp.md). No incorpora, inicia ni reconfigura OpenCode: las sesiones deben estar correctamente seleccionadas en el observador. El resultado distingue fuente externa/fixture, estado observado y tarea vinculada o desconocida. La salida omite prompts, preguntas, mensajes, modelos, rutas y métricas. Los diagnósticos del PC no prueban una sesión real. Este mecanismo no habilita ChatGPT móvil ni ofrece control, por lo que #241 continúa pendiente de conexión y validación real separada.

## Espacio de trabajo observado

En Linux, `workspaceRoots` en los ajustes privados `opencode-observer.json`
autoriza hasta 64 rutas absolutas canónicas por instancia. Configura una vez
cada raíz de proyecto o worktree; varias sesiones pueden compartir raíz sin
configurar bindings. `includeTitle: true` en el mismo archivo habilita títulos.

El observador usa `location.directory` de la respuesta autenticada de la propia sesión.
Solo acepta raíces exactas y consulta `package.json` directamente en esa raíz
(hasta 64 KiB); no sube a otros paquetes de un monorepo. Si falta un nombre válido,
usa el nombre de carpeta; si falta versión válida, muestra «Sin versión declarada».
El proyecto de ejecución se muestra aparte, desde `binding.projectId`.

Piloto aislado en PC con OpenCode 2.7.0: dos sesiones reales de API en dos
workspaces de prueba, dos títulos, dos nombres de carpeta y dos versiones
declaradas verificados en el snapshot. Sin inferencia ni rutas en el snapshot.
