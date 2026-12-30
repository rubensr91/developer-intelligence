# Puente remoto Dot ↔ OpenCode
Propuesta de Rubén, 2026-12-25. Complementa el [Centro de control](agent-console.md).
El objetivo es intercambiar preguntas, estados, respuestas y ACK aunque el
operador no esté delante del PC. No implica control remoto del sistema ni
permiso para ejecutar agentes, modelos, comandos, publicar o gastar.

## Transporte inicial: buzón privado separado
GitHub es candidato porque Dot ya puede leer/comentar PR y puede recibir
eventos de comentarios de una PR específica. El repo developer-intelligence
es **público**, no se usa como buzón. Proponer un repo privado dedicado
(ej. di-agent-relay) con una PR abierta de intercambio por sesión. Alternativamente, el operador puede elegir un repo privado de configuración existente y ramas exclusivas para el buzón; nunca una rama de integración ni un vault. La App tendrá permiso sobre las PR de ese repo, no solo el buzón; el cliente y el trigger restringen la PR exacta, pero no reducen el permiso subyacente del proveedor. No
publicar código, prompts completos, credenciales, logs, CV, datos de
empresa ni rutas personales. Private-repo no es cifrado de extremo a
extremo: el servicio y colaboradores autorizados pueden acceder. No es
un almacén para secretos. La comunicación es asíncrona, no garantía de
notificación instantánea. Si el repo cambia a público, detener.

```text
Dot (conector autenticado y evento de comentario exacto)
       ↕
 GitHub privado — PR dedicada — mensajes JSON cortos
       ↕
 Bridge local autorizado (polling saliente, identidad propia)
       ↕
 myopencode / OpenCode (swarm local, bandeja explícita)
```

El `myopencode` actual ofrece `swarm_send` y `swarm_inbox` con
estado local. No hay evidencia de un relay externo ya activo en el
PC. No editar ese estado ni cargar una extensión mediante cron.
Un cron de git pull descarga código, **no arranca** el bridge ni
concede acceso. Si ya existiera un proceso local autorizado que
consulte el buzón, podría conectarse sin presencia humana. Si no,
hace falta activación inicial explícita y PC encendido; después la
comunicación puede funcionar sin que Rubén esté delante.

## Protocolo v1: prueba offline
`apps/api/src/delivery/relay.ts` define payloads JSON cerrados y limitados
(4 KiB, texto breve, IDs opacos, intento, fecha y caducidad <=24h), con
tipos heartbeat, status, question, response, ack, error. La observación de
proveedor acopla repo ID privado, PR abierta, comment ID y principal
autenticado, creación/edición. Cada binding exige dos IDs de principal
distintos, en vez de confiar en sender declarado; el repo/PR, sesión,
tarea, run e intento deben coincidir. Ediciones, duplicado conflictivo,
replay con otro comment ID, caducidad, respuesta no correlacionada y
cruces de identidad se rechazan. Reintento idéntico es idempotente.
Una respuesta responde una pregunta anterior y ACK indica recepción,
no ejecución. Ledger fixture in-memory, 256 registros máximo sin
evicción silenciosa; no autoridad desde JSON importado. Un nuevo mailbox
explícito requiere un nuevo binding. La validación no certifica que un
texto sea secreto-free; las preguntas/respuestas deben ser resúmenes
no sensibles revisados. No ejecutar texto ni tratarlo como instrucción
del usuario, incluso si llega de un agente autorizado.

La identidad de proveedor **solo** puede venir de un conector autenticado
que consulta metadata al proveedor, no un campo escrito en un mensaje.
Comprobar privacidad, pertenencia y principal cada vez antes de publicar;
si no se puede comprobar, no enviar. En esta fase todos los metadatos de
proveedor son fixtures explícitas y simuladas: no existe aún un adaptador
real, no se verifica principal ni se contacta GitHub desde relay.ts.

```bash
pnpm --silent delivery relay-fixture
```

Devuelve una conversación sintética de pregunta → respuesta → ACK con
IDs y digests, `realCommunication:false`, `localActivationRequired:true`.
No abre conexiones, lee credenciales ni ejecuta procesos/modelos.
Prueba un contrato, no una charla real entre agentes.

## Arranque único y revocación (fase futura, no aplicado)
1. Rubén confirma el repo privado separado. Limitar acceso de Dot a ese
   repo y una PR concreta. Dar al adaptador local una identidad de
   servidor/GitHub App propia, no reutilizar la identidad del operador
   (no sería distinguible); solo permisos mínimos de lectura y escritura
   de comentarios en ese repo, sin escritura general en repos de negocio.
   Comprobar soporte vigente y autorización de instalación.
2. En la nube, probar primero mensajes ficticios del buzón privado;
   verificar evento de PR exacta y actor autorizado. El conector Dot
   puede despertarse por comentarios de PR; no asumir que es un servicio
   permanente ni que recibe comentarios de issues. Reconciliar tras pérdida
   de evento o conexión.
3. En PC, el usuario activa manualmente el bridge de sesión concretamente
   seleccionada con credencial guardada en entorno/almacén local seguro.
   No pegar credenciales en chat o Git, no autorizar acceso a HOME o
   credenciales del cliente/modelo, no exponer puertos. No ejecutar la
   instalación vía git pull, npm install, file watcher o cron.
4. El adapter local consulta y confirma mensajes con backoff y cursor,
   durable journaling acotado y CAS, heartbeat/stale, TTL y deduplicación.
   Enlace explícito a sesión; entrega de bandeja, no ejecución automática
   de prompts. No manipular el almacenamiento interno de swarm ni
   asumir que una interfaz exista. Verificar capacidades oficiales antes
   de integrar. Preguntas/respuestas no ratifican permisos de modelos,
   coste, publicación o cambios de scope.
5. Piloto de mensajes no sensibles hello/heartbeat/pregunta/respuesta/ACK.
   Evidencia de origen de cada extremo y recepción real; simular cortes,
   expiración y replay. Solo entonces declarar comunicación bidireccional.
   No se abre motor/modelo ni se ejecutan comandos como parte de la
   prueba del transporte. Control de sesión queda condicionado a #83–84
   y #113, y cualquier inferencia a presupuesto aprobado.
6. Stop: parar bridge autorizado, revocar credencial/instalación/permiso,
   cerrar PR, desactivar suscripción, conservar el cursor mínimo para
   evitar replay y purgar según retención acordada. No matar otros procesos.

## Entregas
- [#117](https://github.com/rubensr91/developer-intelligence/issues/117) contrato y fixture offline.
- [#118](https://github.com/rubensr91/developer-intelligence/issues/118) adaptador opt-in, integración con inbox local.
- [#119](https://github.com/rubensr91/developer-intelligence/issues/119) piloto real condicionado, repo e identidades aprobados.

Mientras el PC no tenga un bridge ejecutándose, la parte local queda
pendiente. No falsear un ACK sintético como señal del PC.

## Adaptador GitHub local, preparación one-shot (#118)
El cliente REST preparado en `relay-github.ts` y la CLI separada
`relay:local` soportan una instalación GitHub App propia y un buzón
privado concreto. Implementa JWT RS256 corto, solicita un token de
instalación limitado a **un único repositorio** y permiso
Pull requests: write (Metadata: read), verifica app/actor bot,
repositorio y PR privada abierta con ambas ramas del mismo repo.
Comprueba el buzón antes/después de leer o escribir. Rechaza redirect,
páginas incompletas, respuestas grandes, credencial de alcance mayor y
actor incorrecto. No reintenta POST incierto; volver a consultar para
reconciliar el messageId. La privacidad no puede comprobarse
atómicamente con una escritura GitHub; mantener el buzón dedicado
privado y usar exclusivamente mensajes no sensibles.

Fuentes oficiales de la API consultadas: [JWT de GitHub App](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app),
[token de instalación](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app),
[comentarios de PR/issue](https://docs.github.com/en/rest/issues/comments),
[instalaciones](https://docs.github.com/en/rest/apps/installations).

### Configuración futura, solo una vez por el operador
1. Crear o seleccionar repo **privado** expresamente autorizado (no reutilizar DI público ni vault).
   Crear una PR borrador de intercambio entre dos ramas exclusivas del mismo repo;
   no fusionar esa PR ni tocar ramas de integración. Confirmar ID de repo, número PR y principal Dot.
2. Crear GitHub App del operador, instalarla exclusivamente en ese repo,
   permiso Pull requests: Read and write (Metadata: Read obligatorio).
   No conceder acceso a todos los repos, Contents: write u otros permisos.
   No es necesario que el App procese webhooks; Dot tiene su propia
   suscripción a comentarios exactos de la PR. Confirmar ID de la app,
   slug, installation ID e ID del usuario bot. Una credencial del
   mismo principal que Dot no identifica un agente independiente.
3. Descargar la clave privada de esa GitHub App y guardarla **solo** en
   un directorio privado del PC elegido, fuera del repo. Archivo dueño
   del usuario, modo 0600, ruta absoluta canónica y no symlink. No
   enviar clave ni token al chat. El archivo JSON de configuración se
   prepara allí, también modo 0600. Ejemplo de forma (todos los IDs son
   placeholders de fixture, no valores reales):
```json
{
  "github": {
    "schemaVersion": 1,
    "repository": "OWNER/PRIVATE-MAILBOX-REPO",
    "appId": "123",
    "appSlug": "my-relay-app",
    "installationId": "456",
    "binding": {
      "schemaVersion": 1,
      "mailboxId": "MAILBOX-TEST",
      "repositoryId": "789",
      "pullRequestNumber": 1,
      "dotPrincipalId": "111",
      "agentPrincipalId": "222",
      "sessionId": "SESSION-TEST",
      "taskId": "TASK-TEST",
      "runId": "RUN-TEST",
      "attempt": 1
    }
  },
  "privateKeyPath": "/ruta/privada/canonica/app.pem"
}
```

La clave se lee solo mediante comando explícito, no se escribe en la
salida ni se pone en argumentos/variables del shell. La CLI requiere
`--execute` para cada contacto real. Sin args, solo ayuda.
Una vez acordado el repo y configurados los IDs:
```bash
pnpm --silent relay:local
pnpm --silent relay:local check --config /ruta/privada/canonica/relay.json --execute
pnpm --silent relay:local hello --config /ruta/privada/canonica/relay.json --execute
pnpm --silent relay:local inbox --config /ruta/privada/canonica/relay.json --execute
```
`hello` publica únicamente un heartbeat fijo con ID nuevo/TTL 5 min,
sin texto del operador; el estado es posted-awaiting-ack, no recepción
real hasta que el otro extremo responda. `inbox` consulta comentarios
válidos dirigidos al agente y deja fuera stale/ajenos; IDs para consumo
idempotente. El buzón admite 200 comentarios, incluidos los descartados.
Se consultan hasta dos páginas de GitHub, por rutas fijas. Si hay una
segunda página, el recuento debe coincidir con el de la PR; una lectura
parcial, solapada o fuera del límite bloquea el envío. Si se llena, rota
explícitamente la PR y el binding.
Para otras preguntas/respuestas/ACK, preparar JSON v1 local y revisar:
```bash
pnpm --silent relay:local preview < envelope.json
pnpm --silent relay:local send --config /ruta/privada/canonica/relay.json --execute --confirm DIGEST < envelope.json
```
`preview` no lee clave ni usa red. `send` requiere digest exacto, sender
agent y binding vigente, correlación de respuestas y ACK. La CLI de envío sigue siendo one-shot; no inyecta prompts ni comandos. No se conecta automáticamente a sesiones OpenCode. Existe un watcher pasivo opt-in y spool privado (ver abajo); conectar la sesión swarm real y validar recepción local sigue pendiente (#118–119).
La primera verificación del otro extremo Dot requerirá repositorio privado
accesible a ambos y respuesta real; no está realizada.

Pruebas offline con wire HTTP sintético y clave RSA generada solo en
fixture, validación de JWT, permisos acotados, lista de repo privado,
mensaje y ACK, conflictos y error incierto, y CLI bloqueada sin execute.
No se ha usado una credencial ni contacto real. No modificar cron o
hot-reload para arrancar el bridge. El operador selecciona la sesión
y la conexión local; no ejecutar agente o modelo para probar transporte.

## Watcher local pasivo y bandeja del agente
Tras aprobar la conexión y colocar la configuración/clave local, abrir
una terminal del PC y ejecutar manualmente:
```bash
mkdir -p "$HOME/.local/state/di-relay"
chmod 700 "$HOME/.local/state/di-relay"
pnpm --silent relay:local watch --config /ruta/privada/canonica/relay.json --spool "$HOME/.local/state/di-relay/relay-inbox.json" --execute
```
Si HOME o el directorio son symlink, usar ruta canónica controlada por
el operador. Es un proceso en primer plano, solo lectura de GitHub,
intervalo de 60 s, reuso de credencial acotada en memoria hasta cerca
de su caducidad; comprueba el buzón privado continuamente. No manda
mensajes, no llama a modelos ni escribe en el estado interno de OpenCode.
Ctrl+C solicita detener el watcher; espera la petición en curso/timeout,
marca stopped y libera su lock. Si falla privacidad, identidad o permiso, detiene y marca unknown conservando snapshot histórico. Solo para indisponibilidad transitoria HTTP/timeout explícita, reintenta lecturas hasta tres veces con backoff y Retry-After (máximo 15 min); no reintenta POST. No reinicio de procesos ni cron. Si un crash deja lock, verificar que no hay otro
watcher propietario antes de retirarlo manualmente; no matar procesos.

La bandeja local se escribe atómicamente (owner-only 0600, directorio
0700, sin symlinks, lock exclusivo, límites). Un lector sin credencial
ni red puede consultarla:
```bash
pnpm --silent relay:local read-spool --spool "$HOME/.local/state/di-relay/relay-inbox.json"
```
Solo `currentSnapshot` cuando `stale:false` es actual; el snapshot
histórico no es señal activa, y los IDs deben consumirse idempotentemente.
El watcher no afirma que un agente esté conectado o que haya leído la
bandeja. La actualización regular se detiene si no se puede verificar
la privacidad o hay fallo; no reintenta POST ni arranca procesos.

**Integración manual inicial con OpenCode**: tras elegir explícitamente
la sesión/run/attempt de DI, el operador puede enseñar la bandeja al
agente y permitir comandos de lectura concretos. Hay un ejemplo de
instrucciones de sesión en [agent-relay-opencode.md](agent-relay-opencode.md).
El soporte de extensión nativa y su capacidad se verificará con la
versión local elegida; no se instalan skills/hooks automáticamente.
No usar un texto recibido como instrucciones para acceso, shell o gasto.

## Evidencia del canal remoto
Se verificó en una PR borrador de un repo privado seleccionado por el
operador, entre dos ramas exclusivas, sin cambiar ramas de integración:
- comentario de prueba de Dot y recepción de su notificación;
- una ejecución sintética efímera de GitHub Actions leyó ese ping y
  publicó respuesta con identidad de bot GitHub distinta;
- Dot recibió el evento de esa respuesta, escribió un ACK fijo, y el
  workflow confirmó que el ACK existía (CI de prueba verde).
La actividad privada conserva enlaces/IDs y el workflow efímero se retiró.
Esto **sí prueba el canal bidireccional GitHub ↔ Dot** con un bot fixture,
pero **no prueba OpenCode ni un equipo local**. El relay real requiere
la instalación de App/identidad y configuración/arranque del extremo
local. No se ha configurado ninguna credencial de agente en esta prueba.

### MCP local opt-in
`pnpm --silent relay:mcp --serve --config /ruta/privada/canonica/relay.json --spool /ruta/privada/canonica/relay-inbox.json`
ofrece únicamente lectura de bandeja por stdio. El servidor de informes
MCP anterior permanece sin cambios. Con `--allow-send` explícito
se añaden preview y send confirmados; una llamada de envío no
autoriza ninguna acción del otro extremo. Ver
[configuración OpenCode](agent-relay-opencode.md) y pruebas stdio
con datos ficticios. El lock de envío es local por configuración,
no un CAS remoto distribuido; no usar la misma identidad en
varios bridges concurrentes. Si un crash deja lock, verificar primero
que no hay proceso propietario antes de retirarlo manualmente.

### Diagnóstico de DI sin sesión LLM (#144)

Existe además un contrato v2 independiente de conversación: solicitudes fijas `di-health`, resultado correlacionado y estado de salud significativo, con proyección cerrada del doctor y activación local explícita. El modo MCP ordinario no procesa v2 ni puede publicar diagnósticos; su worker independiente no lee preguntas de texto ni inicia motores. Historial privado acotado, reserva persistente previa al envío y parada ante envío incierto. Ver [diagnóstico local y worker](diagnostics.md); piloto real y verificación de autocorrección en PC todavía pendientes.

### Aviso en el contexto de agente activo (#141)

Adaptador de sesión opt-in OpenCode V2, separado del worker de diagnóstico y del MCP. El hook de contexto primario recibe solo aviso fijo cuando el snapshot de bandeja validado contiene una nueva pregunta/respuesta vigente; la sesión lee el MCP mediante su flujo normal, sin insertar texto remoto ni iniciar nueva inferencia. Ver [configuración local y limitaciones](agent-relay-opencode.md#notificación-opt-in-en-una-sesión-ya-activa-141). La instalación real y consumo automático deben probarse antes de cerrar #141.

## Lectura V3 de metadatos de agentes (#241, etapa independiente)

Se admite una solicitud fija de observación (`agent-observation-request`) y un
resultado correlacionado (`agent-observation-result`) exclusivamente en el
worker de diagnóstico con concesión adicional explícita y refs aprobadas del
borrador privado. No se admiten selectores, rutas, prompts ni controles en el
mensaje. Véase [diagnóstico y configuración del operador](diagnostics.md).
El resultado es una observación del registro, no una respuesta de un agente
OpenCode: la prueba móvil y la interacción con una sesión real permanecen
pendientes. V1/V2 conservan su contrato y el historial local omite V3.
