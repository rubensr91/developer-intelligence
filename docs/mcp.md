# MCP local y opcional (#14)

Servidor estándar MCP sobre **stdio**, independiente del IDE. Usa el SDK oficial TypeScript (línea 1.x, fijada en el lockfile para mantener compatibilidad con el build CommonJS). No se inicia con la API o el dashboard, no escucha puertos ni ofrece HTTP/SSE, y no necesita que la API, PostgreSQL, OpenCode, un modelo o el scheduler estén ejecutándose para contestar.

## Consentimiento y permisos

Desactivado por defecto. El operador de una instalación dedicada debe lanzar el proceso local con `--serve`, `DI_MCP_ENABLED=true` **y** al menos un directorio autorizado explícitamente:

- `DI_MCP_REPORT_DIR`: raíz privada de estado del scheduler #10 (misma raíz que `REPORT_STATE_DIR`), con subdirectorio existente `di-scheduler-v1`. Solo concede `radar_report`.
- `DI_MCP_PLAN_DIR`: directorio privado dedicado que contiene, si se preparó, `learning-plan.json`. Solo concede `learning_plan`.
- `DI_MCP_AGENT_REGISTRY_DIR`: directorio privado del registro de sesiones ya preparado por el operador (misma raíz que `DI_AGENT_REGISTRY_DIR`, pero **no se hereda**). Solo concede `agent_observations`.
- `DI_MCP_PIN_NODE_ORIGIN` y `DI_MCP_PIN_NODE_CREDENTIAL_FILE`: concesión opt-in para `pin_node_status`. La primera es un origen literal loopback (`127.0.0.1` o `::1`) con puerto explícito; la segunda es la ruta absoluta privada fuera del repositorio a una credencial `reader` creada por la CLI del nodo (`enroll --role reader` o, preferiblemente, un grant `grant-reader` sobre una instalación writer). Ambas son obligatorias y no se heredan de otros componentes. Solo conceden `pin_node_status`.

No se toma ninguna de estas rutas automáticamente de otros componentes. El cliente no puede enviar rutas, URLs, comandos, credenciales u otros selectores de almacenamiento. Cada concesión registra solo su herramienta; omitirla no concede acceso por defecto. La autorización se realiza por el propietario del proceso y el usuario POSIX que puede leer los directorios, no por una API key ficticia o por anotaciones MCP; el servidor no implementa autenticación remota ni multiusuario. Exige rutas absolutas canónicas, existentes, fuera del repositorio, directorios de propietario actual sin permisos de grupo/otros (p. ej. 700), y ficheros regulares privados (600) con un único enlace, sin symlinks. Solo soporta un host POSIX confiable; no protege frente a un atacante del mismo usuario que pueda manipular concurrentemente el filesystem o ejecutar sus propios programas. Nunca conectar mediante un proxy remoto ni habilitar en un cliente no confiable. **El IDE/cliente puede enviar el resultado a un proveedor de IA o almacenarlo**: activar cada herramienta solo si se acepta ese tratamiento, en especial las recomendaciones de aprendizaje derivadas del perfil. Desactivar la configuración del cliente para revocar acceso futuro.

## Atribución de modelo en commits (#296)

Los clientes de programación que crean commits añaden únicamente un trailer Git
por nombre efectivo conocido del modelo que contribuyó. Ejemplo con un nombre
ficticio (no una atribución real):

```text
feat: añadir validación

AI-Model: Example-Model
```

Puede repetirse `AI-Model:` para modelos distintos cuando su contribución consta.
No se registra proveedor, sesión, prompts, uso, coste ni razonamiento. Si el
modelo efectivo no se conoce o el autor es humano, se omite; la selección actual
o el modelo por defecto no demuestran qué modelo trabajó en ese commit. No
modificar commits anteriores, autores Git ni hooks globales. La declaración del
cliente **no constituye atestación del modelo**.

MCP anuncia esta convención en `initialize.instructions`; el cliente realiza su
commit por el flujo habitual, sin una llamada MCP adicional por commit. Los
agentes que no leen esas instrucciones pueden seguir AGENTS.md. Como ayuda
opcional, el CLI offline de MCP formatea nombres explícitamente declarados con
un esquema cerrado (máximo ocho nombres, deduplicación exacta, ASCII de nombre
simple y longitud acotada; sin salto de línea, rutas ni URLs):

```bash
printf '%s' '{"models":["Example-Model"]}' | node apps/api/dist/mcp-cli.js --prepare-commit-model
# AI-Model: Example-Model
```

Una lista vacía produce salida vacía y una entrada inválida falla sin eco. El
formatter no obtiene información sobre la sesión que llama, no verifica que sea
un modelo real, no ejecuta Git ni escribe archivos. Nunca usar valores que no
sean nombres de modelo conocidos y autorizados para publicar. Para inspeccionar
los trailers de un commit, Git ofrece `git show -s --format='%(trailers:key=AI-Model)'`. No se activa un nuevo tool MCP ni
se recopilan datos privados. La automatización de atribución con evidencia del
modelo efectivo de un adaptador real queda pendiente de verificación separada.

## Preparar el plan local (opcional)

El plan es una proyección del resultado de Skill Gap Analyzer #6, no un acceso al perfil, a la base de datos o a las ofertas. Si el operador ya dispone del JSON obtenido de forma autorizada en `/api/skills`, puede generar el archivo mínimo offline:

```bash
# Ejecutar desde el checkout; escoger un directorio existente privado fuera de Git.
pnpm --filter @di/api build
umask 077
mkdir -p "$HOME/.local/share/developer-intelligence/mcp-plan"
chmod 700 "$HOME/.local/share/developer-intelligence/mcp-plan"
# Entrada JSON privada ya obtenida por el operador; nunca versionarla.
next=$(mktemp "$HOME/.local/share/developer-intelligence/mcp-plan/.learning-plan.XXXXXX")
if node apps/api/dist/mcp-cli.js --prepare-learning-plan < "$HOME/.local/share/developer-intelligence/skills-response.json" > "$next"; then
  mv "$next" "$HOME/.local/share/developer-intelligence/mcp-plan/learning-plan.json"
else
  rm -f "$next"
fi
```

La preparación lee solo stdin (límite real 256 KiB, UTF-8 estricto), proyecta IDs de taxonomía y recuentos/recomendaciones, valida versión, coherencia, fechas y límites. No necesita autorización MCP porque no sirve los resultados a un cliente y no escribe por sí misma. No conserva evidencias, títulos de ofertas, URLs, campos desconocidos, texto del perfil ni secretos. La salida representa el snapshot de la fecha de consulta original, no un plan vivo. La ausencia no simula un plan: `missing` si no existe archivo, `not-configured` si no se configuró el análisis, `unavailable` si no hubo datos, o `partial` si la consulta fue parcial. Los pasos de práctica son sugerencias deterministas; no son cursos verificados ni una ejecución automática. Volver a preparar manualmente cuando el operador quiera actualizarlo.

## Conectar desde cualquier cliente MCP stdio

Usar el ejecutable `node` (Node.js en el rango del manifiesto raíz: 22.22.3+, 24.15.0+ o 26.x correspondientes) y la **ruta absoluta real** a `apps/api/dist/mcp-cli.js` después del build. No envolver con pnpm/npm porque sus logs en stdout pueden corromper el protocolo. Ejemplo genérico de configuración de servidor local; sustituir rutas ficticias por las propias, instalar/revisar localmente y no subir estos archivos a Git:

```json
{
  "mcpServers": {
    "developer-intelligence": {
      "command": "node",
      "args": ["/example/developer-intelligence/apps/api/dist/mcp-cli.js", "--serve"],
      "env": {
        "DI_MCP_ENABLED": "true",
        "DI_MCP_REPORT_DIR": "/example/private/report-state",
        "DI_MCP_PLAN_DIR": "/example/private/mcp-plan"
      }
    }
  }
}
```

En OpenCode **v2**, la configuración local usa `mcp.servers` (`type`, `command` como array, `environment`, `protocol: "legacy"` para este SDK v1), no el bloque `mcpServers` anterior. Consultar la [documentación oficial de OpenCode](https://opencode.ai/docs/mcp-servers/) de la versión instalada. Ejemplo equivalente:

```json
{
  "mcp": {
    "servers": {
      "developer-intelligence": {
        "type": "local",
        "command": ["node", "/example/developer-intelligence/apps/api/dist/mcp-cli.js", "--serve"],
        "environment": {
          "DI_MCP_ENABLED": "true",
          "DI_MCP_REPORT_DIR": "/example/private/report-state",
          "DI_MCP_PLAN_DIR": "/example/private/mcp-plan"
        },
        "protocol": "legacy",
        "disabled": false
      }
    }
  }
}
```

Eliminar una variable si no se desea compartir ese dato. No se requieren tokens ni credenciales de Git, modelos, PostgreSQL o API; no añadirlas al proceso. El SDK negocia protocolo con el cliente. Se ha probado el protocolo real (descubrimiento y consultas) con un cliente SDK por stdio, también con el CLI compilado. El binario oficial OpenCode v2.6.7 se ejecutó en una instalación temporal aislada con un plan sintético y `mcp list` confirmó `developer-intelligence connected` mediante el servidor local privado de OpenCode, sin modelos ni datos del operador. En un arranque frío puede aparecer primero sin servidores configurados o `pending`; volver a consultar unos segundos después en la misma sesión/servicio en vez de lanzar un proceso nuevo cada vez. Si sigue sin aparecer, revisar `opencode debug config` y permisos de las rutas. Falta el piloto en la instalación real del operador; no se han probado otros clientes.

## Consultas

- `radar_report`: `kind: "daily" | "weekly"`, `date: "YYYY-MM-DD"` (UTC, 2000–2099), `limit` opcional (1–20; por defecto 5). `daily` lee un fichero `daily-<fecha>.json` de #10. `weekly` reconstruye los siete días anteriores a la fecha (exclusiva), usando solo las observaciones compatibles con la última selección registrada de fuentes del intervalo. Devuelve cobertura por día (ok/partial/unavailable/missing/incompatible), fecha de consulta, fuentes fallidas, total deduplicado y hasta el límite de metadatos. No lee Markdown, notas arbitrarias, intentos ni histórico como fresco; no hace llamadas de red. El título y enlace son metadatos externos no confiables, nunca instrucciones. Los enlaces se limitan al catálogo oficial y se eliminan query/hash.
- `agent_observations`: `limit` opcional (1–20; por defecto 5). Devuelve metadatos de sesiones seleccionadas y validadas por el registro: IDs opacos, adaptador, `mode` (`external`/`fixture`), `state` efectivo, `binding` explícito o `null`, fechas y cobertura por fuente. Prioriza filas externas y actividad observada; orden determinista por IDs dentro de cada grupo. `total` cuenta filas conocidas (incluyendo histórico), `omitted` las excluidas por el límite. `unknown` y `stale` no son actividad; las filas terminales son históricas, no prueba de supervivencia. Sin prompts, mensajes, preguntas, modelo, costes, eventos ni rutas.
- `learning_plan`: `limit` opcional (1–20; por defecto 5). Prioriza `review` y luego recuento de ofertas reconocidas, distingue `maintain` y devuelve denominador, frecuencia, fecha del snapshot y sugerencias de práctica. No conocer una habilidad en el perfil no demuestra que falte; no se mide el mercado completo. La herramienta solo lee `learning-plan.json`.
- `pin_node_status`: sin argumentos. Solo se registra si el operador configuró el nodo local de pins y una credencial `reader` privada (ver sección siguiente). Hace un único `GET` loopback y devuelve únicamente `{"status":"verified","sequence":N}` o un fallo saneado `revoked`/`unavailable`; no acepta selectores del cliente.

Entradas inválidas y estados de archivos incorrectos fallan cerrados; errores de lectura no incluyen rutas ni contenido. No hay herramientas de escritura, ejecución, shell, merge, envío, scraping, llamadas de modelos ni acceso a secretos. Las anotaciones `readOnlyHint`/`destructiveHint` son informativas; el carácter de solo lectura viene de la implementación y las concesiones locales. Las lecturas de radar/plan se acotan a siete archivos de 256 KiB como máximo por consulta. El registro MCP valida el manifiesto privado al iniciar (hasta 16 fuentes); cada consulta lee hasta 16 snapshots de 256 KiB, devuelve como máximo 20 filas y 16 resúmenes de fuente; el transporte stdio está destinado exclusivamente a un cliente local confiable, no constituye una frontera contra flooding de mensajes hostiles. Referencias: [MCP stdio](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports), [SDK TypeScript v1](https://ts.sdk.modelcontextprotocol.io/), [autorización MCP](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization).

### Compatibilidad de taxonomía (#140)

Las nuevas consultas generan `taxonomyVersion: 2` al incluir el catálogo AI Engineering. Los snapshots históricos de taxonomía 1 siguen legibles con su versión original y solo IDs de esa taxonomía; no se reetiquetan ni se añaden competencias nuevas retroactivamente. El contrato de snapshot permanece `version: 1`; clientes antiguos que validen exactamente la taxonomía deben actualizar antes de leer planes v2. La preparación continúa ofreciendo datos locales acotados, sin exportar CV ni contactar modelos.

## Observación local de agentes (#241, primera etapa)

Después de compilar el CLI, un cliente MCP stdio confiable puede lanzarlo con `DI_MCP_ENABLED=true` y `DI_MCP_AGENT_REGISTRY_DIR` apuntando a la ruta privada canónica del registro dedicado. Enviar `{"limit":5}` a `agent_observations`; no hay selector de ruta, instancia o sesión proporcionado por el cliente. Un registro vacío no demuestra que no existan otros agentes. La selección de fuentes/IDs pertenece al observador local y un cambio de manifiesto requiere reiniciar explícitamente el cliente MCP para renovar la concesión. Revisar la selección y la política del cliente antes de compartir IDs/tareas, incluso con un modelo. Si el operador configuró el descubrimiento automático de sesiones activas de OpenCode compartido (#246), la misma consulta devuelve las filas activas actuales con ID opaco y `binding: null`, sin títulos, prompts, mensajes ni selector cliente; el observador solo publica el estado vigente y no acumula historial.

Esto es solo la etapa de lectura local. No implica que el cliente ChatGPT móvil pueda invocar el proceso, ni prueba que una sesión real esté seleccionada. No hay transporte remoto, autenticación de operador remoto, envío/control, ejecución, ni camino de red añadido. La aceptación de #241 requiere una consulta desde la conversación móvil prevista que identifique la sesión local real y su tarea (o `binding: null`), y posteriormente una respuesta inocua correlacionada de esa misma sesión bajo una autorización separada. No exponer este stdio mediante un proxy abierto.

## Evidencia local de uso MCP (#276, primera entrega)

Función opcional, solo local y desactivada por defecto. No habilitar en un host real en esta entrega. Para una prueba aislada con datos sintéticos, el operador puede habilitar ambas puntas apuntando a un directorio privado canónico fuera del checkout (`0700`, propietario actual) y a un archivo de configuración privado `usage-config.json` (`0600`, sin enlaces):

```json
{"schemaVersion":1,"client":"opencode","instanceId":"INSTANCE-OPENCODE"}
```

El servidor MCP la activa al arrancar con `DI_MCP_USAGE_EVIDENCE_DIR` apuntando a ese directorio y con `DI_MCP_AGENT_REGISTRY_DIR` apuntando al registro privado que declara la misma fuente `opencode` externa con retención viva y descubrimiento activo. La API local usa las mismas variables `DI_MCP_USAGE_EVIDENCE_DIR` y `DI_AGENT_REGISTRY_DIR` (sin combinar con un origen HTTPS remoto). Si faltan permisos, configuración, selección activa o la ruta no es privada, la función queda desactivada o sin evidencia; nunca bloquea las herramientas MCP ni crea herramientas, endpoints, salud, relay ni metadatos nuevos. La configuración y la selección se revalidan en vivo en cada intento de escritura y en cada `GET /api/agents`: si se invalidan o revocan, las escrituras se descartan y la API omite el campo sin reiniciar; si la configuración no era válida al arrancar el proceso MCP, hay que reiniciarlo tras corregirla.

En OpenCode 2.6.6 y 2.6.7 el cliente puede declarar `params._meta["ai.opencode/sessionID"]` en `tools/call`; el SDK lo expone como `extra._meta`. DI lo lee únicamente dentro de los handlers reales de sus herramientas existentes (`radar_report`, `learning_plan`, `agent_observations`, `pin_node_status`, `context_selection`) si la opción está habilitada. No usa `clientInfo` como autenticación, no acepta `instanceId` desde el payload ni consulta prompts, títulos o argumentos. Solo acepta un ID con forma `ses_[A-Za-z0-9]{1,96}` y lo transforma junto al `instanceId` local autorizado en la misma clave opaca determinista que `autoSessionKey` del observador OpenCode (`di-opencode-auto-session-v1`). La metadata es declarada por el cliente: prueba que DI recibió una llamada MCP con esa sesión, no autentica a OpenCode ni demuestra conexión, trabajo, permisos o cobertura multi-CLI.

Cada llamada válida solo encola en memoria la clave opaca de sesión y `observedAt` en una cola acotada (16 elementos) que un proceso worker local en segundo plano vacía; el event loop del servidor MCP no hace E/S de ficheros ni `fsync`, y si la cola está llena o el overlay falla se descarta sin bloquear la herramienta. Cada trabajo tiene un deadline acotado; timeout, error/cierre de stdin/stdout o protocolo inválido retiran solo el worker propio de ese ciclo y el siguiente intento crea uno nuevo, sin contaminar el reemplazo. El worker valida el timestamp del mensaje y, tras adquirir el lock, usa su reloj actual para rechazar entradas caducadas o futuras (TTL 120 s), purgar marcas caducadas/futuras y no reescribir una marca válida más reciente de la misma sesión con un trabajo demorado. El worker abre el directorio en Linux con descriptor fijado y opera crear/renombrar/limpiar mediante `/proc/self/fd/<fd>`, comprobando identidad, permisos y enlaces; si `/proc/self/fd` no está disponible la función no se habilita. Serializa admisión, purga y sustitución entre procesos con el bloqueo kernel de directorio del repo (`flock` ligado al descriptor, liberado por el kernel al morir el titular; sin archivo de lock propio y sin borrar locks ajenos por TTL; falla cerrado si `flock` no está disponible). Mantiene como máximo físico 64 marcadores `SESSION-<40 hex>.json` (`0600`) de 512 bytes, purga caducados, inválidos y temporales huérfanos, sustituye el marcador de la misma sesión y expulsa el más antiguo si hace falta; la enumeración está acotada (128 entradas) sin materializar listados ilimitados. La validación de manifiesto y selección del registro se realiza con un único descriptor seguro abierto mediante el mismo anclaje, sin cerrarlo entre ambas lecturas. No se guardan IDs crudos, títulos ni argumentos, no se emiten logs y no hay latido ni renovación salvo otra llamada real. La API lee los marcadores con la misma cota, los caduca a los 120 s, ignora marcas futuras o inválidas y aísla sesiones distintas del mismo transporte stdio. `GET /api/agents` local proyecta `mcpUsageObserved` booleano solo para filas de la fuente OpenCode externa configurada: `true` con evidencia fresca correlacionada, `false` si falta, caducó o está indisponible con configuración válida; se omite por completo cuando la función no está configurada, su configuración/selección no es válida o hay `DI_HTTPS_ORIGIN` remoto. El guard de autenticación existente no cambia. La UI refresca el feed, caduca la marca y degrada positivos a «No verificado» al fallar; ver [consola local](agent-console.md#uso-de-di-observado-en-la-consola-local).


## Estado del nodo local de pins (#169)

`pin_node_status` es la única superficie MCP del nodo SQLite de pins descrito en
[pin-node.md](pin-node.md). Está desactivada por defecto y solo se registra si
el operador define **ambas** variables nuevas; omitirlas no cambia el resto de
herramientas y una configuración parcial o inválida impide arrancar el MCP.

- `DI_MCP_PIN_NODE_ORIGIN`: origen literal `http://127.0.0.1:<puerto>` o
  `http://[::1]:<puerto>`, con puerto explícito 1–65535. Se rechazan
  `localhost`, nombres DNS, comodines, `0.0.0.0`, interfaces públicas, TLS,
  userinfo, ruta, query, fragmento y puerto vacío o 0. El cliente acotado usa
  esa IP literal con `node:http`, sin proxy, sin resolución de nombres, sin
  redirecciones (cualquier `3xx` falla cerrado) y sin fallback IPv4/IPv6.
  Loopback **no autentica ni atestigua el proceso que escucha**: el operador
  debe garantizar que ese puerto, el proceso del nodo y cualquier túnel local
  (por ejemplo reenvío SSH propio si el nodo está en otro PC) quedan bajo su
  control exclusivo, sin puertos públicos, egress general, proxy ni
  reutilización por otro proceso. En la documentación de este cliente,
  `verified` significa únicamente que el endpoint loopback previamente
  confiado respondió con una proyección válida de pin a una petición
  autenticada con la credencial `reader` privada; no es identidad
  criptográfica del servidor, no añade TLS, no prueba antirrollback ni
  autoriza activación.
- `DI_MCP_PIN_NODE_CREDENTIAL_FILE`: ruta absoluta canónica y privada fuera
  del repositorio a la credencial JSON creada por la CLI del nodo. El
  directorio padre debe existir con modo exacto `0700` del operador actual y
  el fichero ser regular `0600` exacto, con un único enlace y sin symlinks. La
  cadena de ancestros debe ser confiable: sin symlinks ni directorios
  escribibles por grupo/otros (se admiten directorios sticky de root como
  `/tmp`); esta validación estricta se aplica solo a esta credencial de pin y
  no endurece incidentalmente las demás concesiones MCP. Debe tener
  `"role":"reader"`; una credencial `writer`, ausente, pública, enlazada,
  con ancestros no confiables o alterada se rechaza fail-closed, sin enviar
  petición. El valor de la credencial nunca va inline en la configuración,
  argumentos, logs ni salida. Usar una credencial `reader` dedicada a esta
  herramienta, nunca la del `writer` ni una credencial compartida con otro uso.

Alta y revocación siguen siendo exclusivamente de la CLI del operador (no hay
alta, revocación, CAS, shell ni API de administración en MCP). Para observar el
pin de una instalación que realmente escribe, el operador debe crear una
credencial `writer` para la instalación y un grant `reader` delegado sobre ella
con la CLI; ambas credenciales apuntan al mismo pin y la instalación conserva su
identidad. El grant `reader` se crea en un archivo privado exclusivo y nunca se
imprime en la salida. Ejemplo genérico con `HOME`/`XDG_STATE_HOME`:

```bash
umask 077
STATE="${XDG_STATE_HOME:-$HOME/.local/state}/di-pin-node"
CREDS="$HOME/.local/state/di-pin-operator-credentials"
mkdir -p -m 700 "$CREDS" "${XDG_STATE_HOME:-$HOME/.local/state}"
pnpm --silent pin:node enroll \
  --id INST-FICTICIA-WRITER --role writer \
  --selection-digest aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  --credential-file "$CREDS/inst-ficticia-writer.json"
pnpm --silent pin:node grant-reader \
  --id INST-FICTICIA-WRITER \
  --credential-file "$CREDS/inst-ficticia-reader.json"
pnpm --silent pin:node serve

# Revocar solo el acceso reader del MCP; el writer sigue operativo.
pnpm --silent pin:node revoke-reader \
  --id INST-FICTICIA-WRITER \
  --credential-file "$CREDS/inst-ficticia-reader.json"

# Revocar la instalación invalida tanto el writer como todos sus grants reader.
pnpm --silent pin:node revoke --id INST-FICTICIA-WRITER
```

La credencial `writer` nunca se entrega a MCP: solo se usa en la CLI y en el
CAS HTTP del nodo bajo control del operador. El cliente MCP solo acepta
credenciales con rol efectivo `reader` (incluidos los grants) y rechaza
`writer`.

Configuración MCP resultante (rutas ficticias; usar las propias, no versionar
credenciales ni archivos de cliente):

```json
{
  "env": {
    "DI_MCP_ENABLED": "true",
    "DI_MCP_PIN_NODE_ORIGIN": "http://127.0.0.1:8787",
    "DI_MCP_PIN_NODE_CREDENTIAL_FILE": "/example/private/pin-credentials/inst-ficticia-reader.json"
  }
}
```

Si el nodo está en otro PC, el operador debe interponer un túnel privado
administrado por él (por ejemplo reenvío local SSH) y seguir usando un origen
loopback literal; nunca exponer el puerto en una interfaz pública, egress
general, proxy remoto o reenvío no controlado. `pin_node_status` no lleva
argumentos: el esquema estricto vacío rechaza cualquier ruta, ID, token o
selector que envíe el modelo. En cada llamada relee y revalida la credencial
privada, hace un solo `GET /v1/installations/<id>/pin` al nodo configurado y
proyecta solo `{"status":"verified","sequence":N}` si la respuesta valida
forma, instalación y rol efectivo `reader`. `verified` describe la respuesta
validada de ese endpoint confiado por el operador, no una prueba criptográfica
de identidad del servidor ni de frescura/antirrollback. El GET del nodo devuelve el rol
efectivo (`writer` para la credencial de instalación; `reader` para el grant
delegado) y el pin compartido de la instalación. Nunca devuelve el cuerpo
crudo, bearer, URL, rutas, IDs, digests, `head` ni ningún otro campo; errores de
credencial, revocación del grant o de la instalación (`status: revoked`), nodo
caído, timeout, redirección, estado no 200 o respuesta sobredimensionada fallan
cerrados (`isError` con `status: unavailable` o `revoked`) y no conservan
snapshot cacheado. Límites de tiempo y tamaño de credencial/respuesta están
acotados en el cliente. La base SQLite de #286 sin tabla de grants se abre y
migra de forma aditiva al arrancar el nodo; los grants existentes sobreviven
reapertura y nunca permiten leer otro pin ni ejecutar CAS.

Esta lectura no escribe SQLite (no hay CAS, alta, revocación ni shell), no
modifica la autoridad del nodo y no debe interpretarse como prueba
antirrollback ni como autorización de activación de épocas, #241 o #250. El
límite de confianza sigue siendo el UID/operador local y su disco; si la base y
el cliente se revierten conjuntamente, el nodo no lo detecta. Otras
herramientas MCP mantienen sus concesiones independientes y su comportamiento.

## DI Context Gateway opt-in (#270, transporte inicial)

`context_gateway` es **una sola herramienta local stdio**, deshabilitada por
defecto. No sustituye las herramientas nativas del cliente. El operador prepara
un directorio dedicado privado fuera del checkout (0700) con
`context-gateway.json` privado (0600, máximo 256 KiB) y concede conjuntamente:

- `DI_MCP_ENABLED=true`;
- `DI_MCP_GATEWAY_DIR=/example/private/gateway` (ruta canónica real);
- `DI_MCP_GATEWAY_SHA256=<sha256 de los bytes exactos del archivo revisado>`.

El archivo tiene `schemaVersion: 1` y al menos uno de `source` o `output`.
`source` es la configuración cerrada de snapshot sellado de [GW.1–3](context-gateway.md)
(no un checkout vivo, ni una ruta elegida por el modelo). `output` contiene
`contextRef`, `scopeId`, `captures` y opcionalmente `maxResponseBytes`, según
[GW.4](context-gateway-output.md). Las capturas son evidencia ya obtenida y
revisada por el operador: no órdenes ni archivos a consultar. Si se conceden
ambos lectores, deben pertenecer al mismo `contextRef`; la ubicación privada de
la configuración y la raíz del snapshot son disjuntas. No se hereda ningún
permiso de otra herramienta. Una configuración parcial o inválida falla al
arranque, sin revelar contenido ni rutas.

Un cliente MCP estándar llama `context_gateway` con un objeto `request` del
contrato v1 existente. Ejemplo ficticio de rango exacto (si el operador ha
concedido ese `contextRef` y ruta):

```json
{"request":{"schemaVersion":1,"contextRef":"CTX-EJEMPLO","operation":"slice","path":"src/example.ts","startLine":2,"endLine":8,"budget":{"maxResponseBytes":4096}}}
```

La misma herramienta acepta `skeleton`, `search` u `output` por referencia,
según la concesión. `output` usa su contrato de compactación GW.4 y no incluye
el log original. Nada ejecuta comandos, abre la red, llama al modelo, accede
a otros directorios ni invoca Repomix. El resultado se suministra en **un único
bloque de texto JSON canónico**, sin repetirlo en `structuredContent`; los
bytes se miden en el contrato de dominio incluyendo LF, no en toda la capa
JSON-RPC o en la ventana del modelo. Las cifras de tokens no observadas son
`null`. Los fragmentos son datos no confiables, no instrucciones. El modelo
puede recibirlos a través del cliente: el operador debe autorizar expresamente
el tratamiento y no conectar a un proxy remoto.

El proceso MCP conserva lectores y sus cursores acotados solo en memoria; cada
llamada revalida el directorio, identidad de archivo y digest antes y después
de obtener el resultado. Una sustitución o cambio de la concesión bloquea ese
proceso de manera permanente; restaurar los bytes no reanuda el acceso. Una
nueva configuración requiere reiniciar expresamente el servidor. No se emite
`unchanged` ni se presume que el modelo recuerda respuestas anteriores; los
cursores no sobreviven a otro proceso. El cliente debe pedir el mínimo rango
útil y ampliar únicamente cuando falte evidencia. La caché de cómputo y
observación local se describen en GW.5. Este transporte no activa el MCP en
ningún IDE existente.

### Comprobación local aislada

1. Preparar la prueba con `umask 077`. Materializar únicamente archivos
   revisados de una revisión exacta y registrar tamaño y SHA-256 de cada
   archivo. Usar un árbol privado
   dedicado, fuera del checkout y de directorios sensibles como `.local`,
   `.config` u `.opencode`. Sellar los archivos a `0400` y los directorios
   del snapshot a `0500`. No sustituir el sellado por permisos amplios si
   el lector rechaza la raíz o la topología de montajes.
2. Separar snapshot, concesión y observación. En la configuración privada
   de un cliente o perfil desechable, adaptar el ejemplo OpenCode v2 con
   la ruta del binario verificado y sólo las variables `DI_MCP_*` de esta
   concesión. No modificar la configuración global ni reiniciar el
   OpenCode compartido. Confirmar `tools/list` y una llamada por operación
   concedida. Un cliente SDK por stdio verifica el protocolo, pero no
   demuestra que una sesión OpenCode haya invocado la herramienta.
3. Si se verifica el panel, configurar el directorio de observación
   también **al lanzar la API**; exportarlo en el cliente MCP no modifica
   el entorno de una API ya iniciada. Para la instalación habitual, usar
   la opción de `di-up` descrita abajo. Comparar
   inmediatamente operación, estado, selección, omisiones y bytes con la
   respuesta real, y verificar que no se presentan como tokens observados.
4. Probar un archivo sensible no concedido y una respuesta limitada.
   Revocar retirando `context-gateway.json`, comprobar el rechazo en el
   mismo proceso MCP y cerrar el cliente dedicado. No restaurar la
   concesión para dejarla activa después de la prueba.

### Activación con `di-up` y renovación por tarea

Crear un directorio dedicado `0700`. Añadir sólo la clave no secreta
`"gatewayObservationDir": "/example/private/gateway-observation"` al
`di-up/settings.json` privado ya existente, conservando el resto de ajustes.
Debe ser una ruta absoluta canónica, del UID, sin enlaces ni solapamiento
con checkouts, releases, registro, historial, métricas, cuota u otros estados
de DI/OpenCode. `di-up` omite una concesión cuyo directorio no esté disponible
o no sea seguro; el supervisor rechaza una ruta explícita insegura.
El supervisor sólo pasa `DI_MCP_GATEWAY_OBSERVATION_DIR` a su API gestionada,
no a web ni a OpenCode. El cliente MCP se configura aparte con la misma
ruta. No se concede código al API ni se activa ningún modelo.

Como el supervisor fija su entorno al iniciar, añadir, cambiar o retirar
esta opción requiere relevar **sólo DI** con su controlador actualizado
(`di-up.sh stop`, confirmar parada, y `di-up.sh start`). Hacerlo en una
ventana coordinada: la parada drena el worker de diagnósticos propio.
Con `observerSource: "shared"` no se reinicia OpenCode. Usar un checkout
verificado y modo `attested`; `update` en un controlador que sigue en
memoria no sustituye sus opciones de arranque. Si no se puede confirmar la
parada o la identidad de los puertos, no iniciar procesos alternativos.
Comprobar el SHA efectivo, el estado del API/UI y una observación fresca
real en el panel, no sólo que la opción figure en el archivo.

Para cada tarea, crear directorios nuevos y revisar qué archivos exactos
necesita. Ejemplo para un archivo conocido, desde un checkout autenticado:

```bash
umask 077
rev=$(git rev-parse --verify HEAD)
task_dir=$(mktemp -d "$HOME/di-task-gateway.XXXXXXXX")
file=apps/api/src/delivery/context-gateway-observation.ts
mkdir -p "$task_dir/snapshot/${file%/*}" "$task_dir/grant"
git show "$rev:$file" > "$task_dir/snapshot/$file"
wc -c < "$task_dir/snapshot/$file"
sha256sum "$task_dir/snapshot/$file"
```

Revisar el contenido materializado. Construir `source` según
[el contrato v1](context-gateway.md#configuración-local-opt-in-operador) con
`snapshot.root` canónica, el SHA de `rev`, tamaño y digest de cada archivo
revisado, y el prefijo mínimo. Usar un `contextRef` nuevo por tarea. Sellar
archivos a `0400` y directorios de `snapshot/` a `0500`. Guardar el manifiesto
en `grant/context-gateway.json` (`0600`) y fijar `DI_MCP_GATEWAY_SHA256` con
`sha256sum` sobre esos bytes. Conceder `output` sólo si hace falta una captura
ya revisada; no añadir repositorios vivos, historial o credenciales por
comodidad. Si cambia la revisión, revocar la concesión anterior, cerrar
sólo su proceso MCP y generar un snapshot y manifiesto nuevos. No editar el
árbol sellado ni reutilizar cursores.

### Observación local opt-in de GW.5

Para ver la última respuesta registrada en el centro de control de agentes,
el operador puede seleccionar un nuevo directorio dedicado, canónico, 0700,
Linux, fuera del repositorio y disjunto de la concesión y snapshot. Configurar
**la misma ruta** en `DI_MCP_GATEWAY_OBSERVATION_DIR` en los procesos MCP y API.
No se crea automáticamente, ni se concede acceso a código, logs u otros
directorios. No configurar esta variable equivale a no registrar/leer nada.
La API con origen HTTPS remoto no lee ni expone este registro.

Sólo tras serializar la respuesta exacta y revalidar la concesión, el MCP
intenta reemplazar atómicamente `gateway-observation.json` (0600, máximo 1 KiB)
con una proyección cerrada: operación, estado, instante, número de elementos
devueltos y omisiones declaradas, bytes, estimaciones GW.4 y tokens observados
`null`. No contiene texto, rutas, referencias, hashes, cursores, sesión,
prompts ni logs. La escritura usa un directorio dedicado verificado; nunca
se sobreescribe un archivo inválido. Si falla la identidad del directorio, la observación queda deshabilitada
en ese proceso hasta reinicio; si hay contención o un registro inválido, se
descarta esa medición sin reintentar. La respuesta de la herramienta no cambia.
Los archivos temporales accidentales no se reusan ni se eliminan por la API.
No es un diario ni una prueba contra otro proceso con el mismo UID.

El panel aprovecha el GET local existente de agentes, sin sondeo adicional.
La evidencia es la última escritura válida de cualquier proceso que comparta
la ruta, **no un total, una clasificación de sesiones ni una cobertura garantizada**.
Se oculta la muestra después de 120 segundos, un fallo de lectura o una
desconexión. Los bytes de respuesta son del texto JSON (incluye LF), no toda
la petición MCP. Las estimaciones sólo existen para salida GW.4 (heurística
UTF-8 / 4 sobre las magnitudes de su propio contrato); no son tokens reales
ni ahorro certificado. Para fuente GW.1–3 no se inventa una estimación.
La prueba de impacto medido por tarea sigue siendo #271.

## Cuotas locales compactas por MCP (#301 A.5)

Con una caché privada autorizada de `delivery quota-status`, el operador puede
habilitar sólo `DI_MCP_ENABLED=true` y `DI_MCP_QUOTA_CACHE_DIR=/ruta/canónica/privada`
en la configuración stdio de DI. El directorio debe existir, estar fuera del
checkout y tener modo 0700 y propietario local (POSIX). No se crea desde MCP.
La concesión se vuelve a verificar en cada lectura y queda rechazada si cambia
la identidad del directorio. La base ausente devuelve `not-configured`.

La herramienta `quota_overview` acepta sólo `provider` opcional (`opencode-go`
o `openai-codex`) y `limit` de 1 a 8 (por defecto 4). Devuelve una sola proyección
compacta de texto JSON, sin repetirla en `structuredContent`: estado, aviso,
peor ventana fresca, próxima espera, cobertura y referencia pseudónima del pool.
No se copian aliases privados, IDs reales, credenciales, créditos ni rutas. Los
pools bloqueados/agotados se priorizan; no se suman cuotas ni se interpreta un
snapshot obsoleto como disponible. El MCP no refresca el proveedor, no inicia
OpenCode/Codex y no autoriza despacho, gasto ni inferencia. Usar antes de iniciar
trabajo cuando aporte valor, no consultar por cada petición al modelo; `quota-status`
conserva los detalles locales cuando se necesitan.

Dogfood local de DI (31-12-2026, datos sintéticos, n=1): el CLI completo con
cuatro pools y doce ventanas devolvió 4.676 bytes de JSON; el MCP stdio con
los mismos cuatro pools, sólo su peor ventana fresca, devolvió 1.690 bytes de
texto JSON y cero pools omitidos (una llamada 19,78 ms, sin red ni modelos,
sin duplicación estructurada). Son bytes de salida y distinta granularidad,
no una medición de tokens, coste, calidad ni ahorro causal en tareas reales.

#### Catálogo reducido de Context Gateway

El catálogo de `context_gateway` refleja la concesión que se verificó al
arrancar ese servidor stdio: source-only (slice, skeleton, search),
output-only (output) o ambas. Las solicitudes permitidas conservan el
mismo contrato v1, presupuesto y procedencia sellada; se rechazan las
operaciones no concedidas. El esquema anunciado no es un cambio de
autoridad, y una concesión revocada no se renueva por consultar el catálogo.
Para cargas que sólo compactan logs, no anunciar las otras operaciones
reduce el tamaño de la definición MCP sin consumir un modelo. Ver el
benchmark GW.6; las cifras allí son bytes, no tokens facturados.

### Observación nativa TAP junto al Gateway

Para verla en el centro de agentes, el operador puede añadir
`"nativeTapObservationDir": "/example/private/native-tap-observation"` en el
mismo settings.json privado y crear previamente ese directorio dedicado
0700. No usar el directorio de Gateway ni otro estado. Se valida y pasa
`DI_NATIVE_TAP_OBSERVATION_DIR` únicamente a la API gestionada; el CLI
requiere la misma variable más `--observe` explícito, como se describe en
[Context Gateway Output](context-gateway-output.md). Las dos fuentes son
independientes y no reemplazan archivos de la otra. Una configuración
ausente/insegura se omite; el panel distingue ausencia, obsolescencia y
evidencia no disponible. El supervisor rechaza solapamientos directos.
Los clientes Gateway previos conservan su propio directorio, sin cambios
en su esquema. Relevar sólo DI en una ventana coordinada para activar
la nueva opción; no reiniciar OpenCode ni cambiar permisos o históricos.
