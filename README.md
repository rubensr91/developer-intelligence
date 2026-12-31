# Developer Intelligence

Plataforma modular de inteligencia profesional para desarrolladores. MVP: radar tecnológico, análisis de ofertas y brechas de habilidades.

La versión de producto se declara en el [`package.json` raíz](package.json).
Consulta la [política de versionado y publicación](docs/reconcile.md#versionado-del-producto).

## Centro de control y eficiencia de IA

[Guía rápida en español](docs/efficiency-quickstart.md): presupuesto y atención observados, caché, métricas privadas por tarea y prueba sintética completa de contexto compacto con evidencia obligatoria, checkpoint y MCP de metadatos. Sin inferencia, ahorro de tokens demostrado ni control automático.

## Requisitos

Node.js **22.22.3+ de la rama 22, 24.15.0+ de la rama 24 o 26.x**, según [compatibilidad oficial de Angular 22](https://angular.dev/reference/versions) y `engines.node` del manifiesto raíz. Se usa la instalación de Node existente si cumple uno de estos rangos; no se exige cambiar a una versión exacta ni se instala Node automáticamente. En caso de versión no soportada, usa una versión mantenida de la lista con el gestor de versiones que prefieras. pnpm 10.28.0 se fija en `packageManager`; el CI valida Node 22.22.3, 24.24.0 y 26.15.1 con instalación frozen, build y smoke. En PR ordinarias, Node 26 ejecuta la suite completa; 22/24 aplican perfiles de compatibilidad (incluida la suite específica de contexto cuando procede). Los cambios críticos, no reconocidos y los push a develop conservan la matriz completa. Consulta [perfiles CI y evidencia](docs/dogfood.md#perfiles-de-validación-ci-303). PostgreSQL 17 es opcional y se levanta con Compose.

## Arranque local de DI (Linux)

Desde el repositorio, después de la configuración inicial:

```bash
bash .github/scripts/di-up.sh
```

Es el preflight que deben ejecutar también los agentes locales antes de trabajar
en DI. Arranca o reutiliza el supervisor; `update` solicita una comprobación
inmediata adicional. `status` consulta el estado, `logs` muestra eventos
redactados y `stop` detiene API, UI y observadores propios. `stop` conserva el
servidor OpenCode dedicado: su API no ofrece una operación para impedir de
forma atómica que una sesión inicie trabajo justo antes de apagarlo. El
servidor conserva su base privada y se reconoce por boot, PID, inicio,
ejecutable y propietario del listener en el siguiente arranque de DI.

El supervisor trae `origin/develop` al clon privado del release, exige CI de
push verde para el SHA exacto y verifica que avanza por fast-forward desde el
último release. Usa `pnpm install --frozen-lockfile` con scripts de instalación
deshabilitados al preparar un release nuevo o reparar dependencias obsoletas de
uno detenido. No actualiza ramas ni archivos del checkout de trabajo, limpio
o sucio. Conserva el release servido durante el staging y revierte como
máximo una vez si una activación falla y la parada es comprobable. No instala
servicios de sistema, cron ni versiones de Node/pnpm.

Para desarrollo local, el operador puede optar en `$STATE/di-up/settings.json`
por `{"releaseMode":"local-head"}` y reiniciar solo DI con `stop`/`start`:
prepara el HEAD commiteado del checkout local en `di-releases-local` con
journal, controles de árbol/lockfile/build, salud y rollback propios, sin
consultar GitHub ni mezclar la cadena atestada de `develop`/CI. Procedencia
`local-head`, límites y pasos en
[modo local](docs/reconcile.md#modo-local-explícito-local-head-separado-del-flujo-atestado).

### Configuración inicial

Los nombres siguientes son relativos a `${XDG_STATE_HOME:-$HOME/.local/state}`.
Mantén los directorios dedicados canónicos, fuera de Git y con modo `0700`;
archivos de configuración y credenciales con modo `0600`, de tu UID y sin
enlaces. Arranque requiere `node`, `pnpm` y `/usr/bin/flock`.

1. **Ancla de arranque:** crea una sola vez el ancla privada 0600 fuera del
   layout sustituible y con el controlador detenido:

   ```bash
   STATE="${XDG_STATE_HOME:-$HOME/.local/state}"
   node .github/scripts/di-rotation-startup-bootstrap.mjs --provision-anchor "$STATE/di-rotation-anchor" --execute
   ```

   La guardia no crea ni borra el ancla: si falta, `start`/`update` bloquean con `rotation-startup-guard`. No reprovisiones ni borres un ancla existente. Tras una activación B.4 completa, el operador puede escribir el puntero privado de época `$STATE/di-up/diagnostic-epoch.json` (ver [rotación diagnóstica](docs/diagnostic-rotation.md)); sin un puntero verificado los markers siguen bloqueando y el watcher diagnóstico nunca se autoarranca.
2. **Release:** reutiliza `di-release-control/release.json`. Si no existe,
   crea el directorio privado y prepara el manifiesto con repositorio público,
   `origin`, IDs reales de repositorio y workflow y rama `develop`, como
   indica la [configuración de releases](docs/reconcile.md#evidencia-github-verificable-151-primer-corte).
3. **OpenCode:** instala una versión soportada **2.6.6** o **2.6.7** y conserva su credencial local
   en `di-opencode-observer/password`. Para una instalación nueva, crea el
   directorio `0700` y genera la credencial con `(umask 077; set -C; openssl rand -hex 32 > "$STATE/di-opencode-observer/password")`,
   después de asignar `STATE="${XDG_STATE_HOME:-$HOME/.local/state}"`. El
   servidor escucha en `127.0.0.1:49166`; guarda datos y configuración en
   `di-opencode-observer/server/`, separados del servicio compartido.
   Para abrir el cliente en tu proyecto, usa:

   ```bash
   STATE="${XDG_STATE_HOME:-$HOME/.local/state}"
   OPENCODE_SERVER_PASSWORD="$(< "$STATE/di-opencode-observer/password")" \
     opencode --server http://127.0.0.1:49166
   ```

   Selecciona después el ID exacto de la sesión de **ese** servidor en
   `di-agent-registry/opencode-observer.json` y registra su fuente en
   `di-agent-registry/registry.json` siguiendo el
   [piloto OpenCode](docs/agent-console.md#piloto-114-observar-sesiones-reales-de-opencode).
   Una sesión dedicada sin seleccionar no se importa automáticamente. Para
   incorporar el registro tras crearlo por primera vez, usa `stop` y luego
   el comando habitual. Cero agentes activos es compatible con sesiones
   observadas en reposo. El observador no envía prompts ni concede
   capacidades de interrupción.
   Para observar una sesión existente del servicio compartido de OpenCode,
   selecciona su ID exacto en el registro y añade `"observerSource": "shared"`
   a `di-up/settings.json`, archivo privado del operador. El valor predeterminado
   es `"dedicated"`. Para descubrir **todas las sesiones activas** del servicio
   compartido sin selección manual de IDs, usa en el manifiesto privado la
   fuente con `"retention": "live"` y en `opencode-observer.json`
   `{"schemaVersion":2,"instanceId":"INSTANCE-OPENCODE","discovery":"active"}`
   (detalles y límites en [descubrimiento automático](docs/agent-console.md#descubrimiento-automático-de-sesiones-activas-246)).
   El descubrimiento automático no usa la lista histórica paginada, descarta
   títulos/mensajes/rutas, publica solo filas vigentes con `binding: null` y
   permanece en solo lectura sin interrupción. Una instancia dedicada no ve las
   sesiones del servicio compartido. El descriptor `opencode/service.json` debe
   estar en un directorio local sin escritura de grupo/otros (`0700`); si el
   estado de OpenCode tiene otro modo, corregirlo sin detener el servicio. Si el
   controlador activo se inició con una
   versión anterior a esta opción, primero actualiza el checkout y detén
   únicamente DI con `bash .github/scripts/di-up.sh stop` antes de cambiar la
   configuración; comprueba que la parada se confirma y vuelve a arrancar con
   `bash .github/scripts/di-up.sh`. Esto conserva OpenCode. No detengas un
   proceso ajeno si la parada no puede verificarse. En un controlador que ya
   soporta la opción, `bash .github/scripts/di-up.sh update` vuelve a leerla.
   DI verifica identidad, autenticación y versión del servicio
   compartido y no lo inicia, reinicia ni detiene. Esto no habilita acceso
   remoto ni control de agentes. El estado `registry-observation-stale`
   distingue un snapshot válido pero antiguo (más de 120 s) de uno vacío
   y fresco (`registry-observed`, incluso con cero sesiones). En modo
   compartido el supervisor comprueba dos muestras antiguas iguales separadas
   por al menos 15 s, después del margen de arranque de 120 s. Solo con
   identidad/configuración verificadas, release sano y sin lock ni actualización
   puede parar su watcher propio, confirmar su cierre y relanzarlo mediante
   las guardas habituales, una vez por controlador. `observer.watchdog` muestra
   el estado y número de intentos; no se reinicia OpenCode, no se borran
   locks/snapshots y el histórico/relay no se usan como autoridad. Si no puede
   recuperarse, sigue degradado o bloqueado y requiere diagnóstico del operador.
4. **Relay:** reutiliza `di-relay/relay.json` y su PEM según la
   [configuración del buzón privado](docs/agent-relay.md#configuración-futura-solo-una-vez-por-el-operador).
   Para el histórico, añade `historyBaseRef` y `historyHeadRef` con las dos
   refs exactas aprobadas del borrador privado en `di-up/settings.json`.
   Para métricas privadas, añade `taskMetricsDir` con la ruta absoluta de la
   [fuente autorizada](docs/metrics-import.md). Los tres campos son opcionales.
   Para responder a solicitudes remotas de **observación de agentes** mediante
   el mismo buzón privado, sigue la
   [concesión persistente explícita](docs/diagnostics.md#concesión-persistente-en-di-up).
   No se activa al configurar el histórico ni al seleccionar una sesión.
   `allowJournalRotation: false` desactiva el archivado automático de
   registros terminales no protegidos. Aplica cambios de configuración con
   `stop` y el comando habitual.

### Estado y recuperación

| Estado | Significado |
| --- | --- |
| `healthy` | Comprobación real superada. El relay completo requiere una respuesta o ACK correlacionados y aún vigentes. |
| `degraded` | Arranque pendiente, versión anterior conservada, proceso caído, snapshot viejo o falta de evidencia actual. |
| `not-configured` | Falta una configuración concreta, indicada en `reason`. |
| `blocked` | Error de identidad, permisos, capacidad, puerto ajeno u otro estado que impide avanzar con seguridad. |

Salida `0` si todos los componentes requeridos son saludables, `2` para
degradación o configuración pendiente, `1` si se detecta un bloqueo. La
configuración opcional de métricas y observación remota no afecta la salida si se omite. La salud
de UI/API incluye el proxy y `/api/agents/health`; el total de tareas del
endpoint de métricas solo atestigua una lectura del snapshot, no su vigencia
ni una atribución de gasto.

- `foreign-or-unknown-port`: identifica quién usa 3000, 4200 o 49166.
  Detén por su método original solo los servicios que reconoces como propios.
  No ejecutes `pnpm dev:*` en paralelo con DI supervisado.
- `ci-not-found`, `ci-pending` o `ci-not-successful`: revisa el workflow de
  push de `develop` para el candidato exacto. `github-rate-limited` muestra
  `retryAt`; el supervisor conserva el release sano y no consulta antes de
  esa fecha. Véase [diagnóstico de la verificación](docs/reconcile.md#verificación-de-ci-y-cuota-de-github).
- `journal-capacity` o `candidate-blocked`: revisa [capacidad del stage](docs/reconcile.md#recuperación-de-capacidad-de-staging-167).
  Se conservan el SHA activo, el candidato de rollback y los registros
  históricos, incluidos candidatos fallidos que ya no pueden reservarse. El archivo
  de stages admite hasta 1024 históricos (512 KiB); los cuatro stages activos y
  el diario del supervisor conservan sus límites. No volver a un controlador
  anterior a #330 si el archivo supera 32 registros.
  Tras reinicio solo se archivan locks privados con evidencia anterior al
  arranque Linux; si un stage quedó reservado se marca cancelado y conserva
  su registro. Un lock del mismo boot o una activación ambigua se bloquean
  para reconciliación manual, sin matar procesos ni descartar diarios.
- `history-stale-or-unavailable` o `inbox-unverified`: comprueba repositorio
  privado, identidad de GitHub App, refs y conectividad. Los watchers
  respetan sus propios backoffs; el lanzador hace un reinicio adicional de
  los watchers de lectura cuando salen con fallo. `no-current-round-trip`
  pide evidencia del interlocutor real; el arranque no envía un prompt ni
  fabrica un ACK.
- `mailbox-capacity` o diagnóstico detenido: revisa cuota, binding y
  [renovación del relay](docs/diagnostic-rotation.md). No borres el diario
  ni reenvíes un POST incierto. `logs` solo muestra eventos operativos
  rotados, sin salida bruta de subprocesos.
- `agent-observation-grant-authenticated`: configuración de lectura fijada y
  buzón privado comprobado; **no** confirma una respuesta correlacionada desde
  el móvil ni la actividad de una sesión. Si el release no soporta el pin o
  este se revoca, no se activa V3; el diagnóstico V2 continúa cuando es seguro.
- `diagnostic-mailbox-near-capacity`: quedan 20 plazas o menos verificadas.
  El worker deja de publicar estados espontáneos y conserva respuestas
  validadas mientras quede capacidad. No es una reserva exclusiva frente a
  otros escritores ni una renovación automática del buzón.

### Comprobaciones de desarrollo

```bash
pnpm install --frozen-lockfile
pnpm check:secrets
pnpm lint
pnpm test
pnpm build
pnpm smoke
```

`pnpm dev:api` escucha en `127.0.0.1:3000` y `pnpm dev:web` en `127.0.0.1:4200`. `pnpm dev:api` no necesita base de datos; si se define `DATABASE_URL` la API persiste en PostgreSQL (ver la sección siguiente). `pnpm smoke` arranca API y web con datos sintéticos, comprueba `/api/health`, `/api/jobs`, `/api/skills` y el proxy `/api` sin llamadas externas; usa el puerto 3000 para la API y un puerto efímero para la web, por lo que no necesita el 4200 libre.

Si no arranca, `node .github/scripts/di-doctor.mjs check --execute` verifica la instalación y la salud local incluso sin dependencias. Para capturar errores propios de DI en proyección privada, usa el supervisor opt-in descrito en [diagnóstico local](docs/diagnostics.md). No arranca agentes ni usa modelos.

### Radar de fuentes

El radar consulta fuentes públicas oficiales sin credenciales. El catálogo es cerrado y se configura en el servidor; el cliente no puede aportar URLs arbitrarias:

| ID de catálogo | Tipo | Fuente (`item.source`) | URL |
| --- | --- | --- | --- |
| `angular-releases` | GitHub releases | `angular/angular` | `https://api.github.com/repos/angular/angular/releases?per_page=5` |
| `typescript-releases` | GitHub releases | `microsoft/TypeScript` | `https://api.github.com/repos/microsoft/TypeScript/releases?per_page=5` |
| `mcp-releases` | GitHub releases | `modelcontextprotocol/modelcontextprotocol` | `https://api.github.com/repos/modelcontextprotocol/modelcontextprotocol/releases?per_page=5` |
| `openai-releases` | GitHub releases | `openai/openai-node` | `https://api.github.com/repos/openai/openai-node/releases?per_page=5` |
| `python-blog` | RSS | `blog.python.org` | `https://blog.python.org/rss.xml` |
| `cloudflare-blog` | RSS | `blog.cloudflare.com` | `https://blog.cloudflare.com/rss/` |

`RADAR_SOURCES` es una variable opcional del servidor con una lista separada por comas de IDs del catálogo. Sin definir (o vacía) se usan todas las fuentes; `RADAR_SOURCES=none` desactiva todas y no realiza peticiones externas; un ID desconocido o una entrada vacía hace fallar la configuración al arrancar. Las fuentes se conservan en el orden del catálogo. No hay URLs configurables por el cliente ni credenciales para estas fuentes.

El adaptador RSS usa el parser XML mantenido `sax` en modo estricto, rechaza `DOCTYPE` y `ENTITY` (sin entidades externas), aplica timeout de 8 s, límite de 1 MiB por lectura real del cuerpo y máximo de entradas por fuente, exige HTTPS y hosts de publicación permitidos por fuente, y sanea las URLs. Solo conserva `title`, `url`, `publishedAt`, `source` y `categories`; ignora y no persiste ni muestra cuerpos, HTML ni autores. El HTML incrustado en títulos/categorías se elimina. La deduplicación es determinista por URL en la respuesta entre fuentes y por identidad de fuente + URL en la base de datos para conservar procedencia. GitHub releases mantiene `title`, `url`, `publishedAt`, `source` y `categories` vacío.

`GET /api/radar` acepta filtros deterministas sobre los metadatos frescos de la consulta: `source` (ID de catálogo o valor de `source` del ítem), `q` (término, máximo 100 caracteres, busca sin distinguir mayúsculas en título, fuente y categorías), `category` (máximo 64 caracteres, coincidencia exacta sin distinguir mayúsculas) y `limit` (entero de 1 a 100). Cualquier otro parámetro, valor vacío o fuera de rango responde HTTP 400. Los filtros no se cachean por consulta: se derivan de la colección base en caché temporal. La respuesta conserva `items`, `status` (`ok`/`partial`/`unavailable`), `failedSources` y `checkedAt`; sin base de datos no añade campos de persistencia. Si fallan todas las fuentes el estado es `unavailable` y no se inventan ítems; si se desactivan todas, `unavailable` con lista vacía. El precio de disponibilidad pública no implica licencia: no se infiere ninguna licencia de las fuentes.

### Ofertas (Lever Postings API)

`GET /api/jobs` está deshabilitado por defecto: sin `JOBS_LEVER_SOURCES` ni `JOBS_PUBLIC_SOURCES` (o vacías) responde `{ "items": [], "status": "not-configured" }` sin red externa ni consultas a PostgreSQL. Solo un operador puede habilitar sitios mediante `JOBS_LEVER_SOURCES`, una lista separada por comas de entradas `site@global` o `site@eu` (máximo 5, sin duplicados; `none` desactiva todas). El `site` es el identificador del tablero en Lever (minúsculas, `[a-z0-9-]`, 1-64 caracteres) y la región solo puede ser `global` (`api.lever.co` / `jobs.lever.co`) o `eu` (`api.eu.lever.co` / `jobs.eu.lever.co`); no se aceptan URLs, hosts ni parámetros arbitrarios. Una entrada inválida o duplicada hace fallar la configuración al arrancar.

Antes de añadir un sitio, la instalación debe comprobar y aprobar que su uso está autorizado (`docs/integrations.md`). El repositorio no incluye empleadores reales ni tableros reales de ejemplo; las pruebas usan datos sintéticos y nunca tráfico externo. La integración solo hace `GET` sin credenciales a `/v0/postings/{site}?mode=json&limit=100&skip=N`, con `redirect: 'error'`, timeout de 8 s, máximo 3 páginas y 300 ofertas por fuente, 1 MiB por respuesta y 3 MiB por fuente. No envía `POST`, no se postula ni se scrapea HTML.

Cada oferta devuelta conserva solo `id`, `title`, `url` (enlace oficial `hostedUrl` HTTPS validado contra el host y el path `/{site}/` del sitio), `source` (`lever:site@region`) y, solo si están publicados y son válidos, `country` (ISO 3166-1 alfa-2), `workplaceType` (`on-site`, `remote` o `hybrid`; `unspecified` se omite), `salary` (`currency`, `interval` y `min`/`max` numéricos si existen; si `min > max` se descarta el salario sin invertir ni inferir rango) y `requirements` (texto plano seguro, máximo 10 elementos de 300 caracteres, solo de listas cuyo título sea `Requirements`, `Qualifications` o `Requisitos`). Se descartan HTML crudo, descripciones completas, apertura, autores, contacto, `applyUrl`, secciones no autorizadas y campos desconocidos. Las ausencias se omiten; no se infieren país, modalidad ni salario. Las pruebas de fuentes son autorizadas solo con datos sintéticos, sin tableros reales.

`GET /api/jobs` acepta filtros validados sobre la colección fresca en caché base: `source` (ID configurado `site@region` o procedencia `lever:site@region`), `q` (hasta 100 caracteres sobre título y requisitos autorizados), `country` (código ISO de dos letras; coincide solo con `country` publicado), `region=EU` (coincide solo con `country` publicado en los 27 códigos de la UE documentados en `docs/architecture.md`), `workplaceType` (`on-site`, `remote` o `hybrid`; `remote` excluye híbrido y ausencias) y `limit` (1-100). `country` y `region` son excluyentes; parámetros desconocidos, repetidos, vacíos o inválidos responden HTTP 400. La región del host EU no demuestra ubicación: el filtro se basa únicamente en el código de país publicado. La caché temporal es solo de la colección base (15 min en `ok`, 1 min en parcial/no disponible), nunca por consulta arbitraria.

Con fuentes configuradas, la respuesta devuelve `items`, `status` (`ok`/`partial`/`unavailable`), `failedSources` y `checkedAt`. Con PostgreSQL opcional definido, persiste fuentes, estado y ofertas con la migración `003_job_metadata` y añade `sourceStatus`, `persisted`, `storage` y `sources`; solo devuelve lo fresco de las fuentes con éxito en esa consulta (nunca histórico como reciente). Si falla la lectura/escritura de la base, responde `status: 'unavailable'`, `persisted: false`, `storage: 'error'`, `items: []` y sin fingir éxito. La UI del dashboard para #8 se describe a continuación.

### Dashboard Angular (#8)

La web Angular 22 consume `GET /api/jobs` mediante `httpResource` (cancela la petición anterior al cambiar de filtros y expone estados de carga/error). El módulo `Job Intelligence` conserva el panel oscuro y el acento de enlace existentes, sin animaciones ornamentales, fuentes externas ni assets nuevos, y comparte el dashboard con health, AI Radar y Skill Gap Analyzer.

- Filtros nativos con submit `Aplicar filtros`: `Ubicación` (`Todas`, `España`, `Unión Europea`) y `Solo remoto`. Los valores enviados a la API son exactamente los validados por el servidor: `España` envía `country=ES`, `Unión Europea` envía `region=EU` y `Solo remoto` añade `workplaceType=remote`. Nunca se envían `country` y `region` juntos. Al aplicar se solicita de nuevo `/api/jobs`; el formulario parte sin filtros.
- Estados visibles con región live (`role="status"`): `Cargando ofertas`, `Sin fuentes configuradas` (`not-configured`), `Sin resultados` (colección vacía), `Resultados parciales: algunas fuentes no respondieron` (con `Fuentes con error: ...` si hay fuentes fallidas y resultados si existen), `Ofertas no disponibles` (`unavailable`) y `No se pudieron cargar las ofertas` (error HTTP/red). `Reintentar` repite la última consulta con los filtros aplicados en los estados de error, no disponible y parcial; no aparece en `not-configured` ni en resultados correctos.
- Cada oferta muestra el título como enlace HTTPS original (`target="_blank"`, `rel="noopener noreferrer"`) sin `innerHTML`, y solo los datos publicados por la API: procedencia, país, modalidad, salario y requisitos. Los campos ausentes se omiten por completo; no se infiere ni se rellena ningún valor (tampoco `0`). El salario conserva moneda, intervalo y extremos publicados tal cual.
- Accesibilidad: controles nativos con etiquetas asociadas, foco visible, contraste AA, región live para cambios de estado y diseño sin desbordamiento horizontal desde 320 px.
- Desarrollo local sin bloquear: con `pnpm dev:api` y `pnpm dev:web`, la UI abre en `http://127.0.0.1:4200`; sin `JOBS_LEVER_SOURCES` ni `JOBS_PUBLIC_SOURCES`, `/api/jobs` no contacta Lever ni PostgreSQL y la UI muestra `Sin fuentes configuradas` (el radar mantiene sus consultas a las fuentes configuradas). Para ver ofertas hay que configurar en el servidor solo sitios autorizados (ver arriba); el repo no incluye tableros reales ni credenciales y el [piloto autorizado #20](docs/lever-pilot.md) se completó después con la demo oficial EU, no con tableros de producción. La UI no envía credenciales ni datos personales.
- Pruebas e2e locales (Chromium, APIs mockeadas en el navegador, sin backend ni egress):
  ```bash
  pnpm --filter @di/web exec playwright install chromium
  pnpm --filter @di/web test:e2e
  ```

Validación local observada del primer corte (orquestador): `pnpm install --frozen-lockfile` con lock regenerado con pnpm 10.28, `pnpm check:secrets`, `pnpm lint`, `pnpm test` (31 pruebas API + typecheck TS web), `pnpm build` (API y web), `pnpm smoke`, y Playwright con Chromium 13/13 (1366 px y 320 px, filtros aplicados, sin errores de consola); axe no reportó hallazgos automatizados en los estados con resultados y vacío, y las pruebas cubren teclado, ancho de 320 px y fixtures de todas las APIs sin red a terceros. La comprobación con axe es automatizada y no constituye una certificación WCAG completa. CI ejecuta Playwright; los checks remotos se registrarán en el issue. Esta validación corresponde al primer corte de #8; la entrega completa se describe a continuación. El piloto de la demo oficial #20 se completó después; véase [informe](docs/lever-pilot.md). El alcance de datos y autorización del backend no cambia en este corte.

#### Navegación, AI Radar y Skill Gap Analyzer

- La navegación nativa `#ofertas`, `#radar` y `#habilidades` permite enlaces profundos y teclado, sin añadir dependencias de routing. Los tres módulos conservan el diseño oscuro, contraste, foco visible y disposición adaptable desde 320 px.
- `AI Radar` consume `/api/radar` mediante `httpResource`: fuente del catálogo, término (`q`), categoría exacta (`category`), límite (`limit`) con envío explícito y limpieza. Muestra título, fuente, fecha y categorías cuando están publicadas, enlaces HTTPS sin credenciales, carga, vacío, fallo parcial/total y error HTTP con reintento.
- `Skill Gap Analyzer` consume `/api/skills` mediante `httpResource`: filtros independientes España/UE y solo remoto, cobertura de la muestra (total, con requisitos, habilidades reconocidas), número y frecuencia de ofertas con la habilidad, revisión/mantenimiento, y hasta tres referencias de evidencia. Selector local para todas, por revisar o en perfil sin nueva petición. Distingue configuración ausente, datos parciales/no disponibles, errores y muestra vacía/sin requisitos/sin coincidencias; no presenta resultados históricos ni inventa carencias. Solo muestra datos derivados; el perfil sigue fuera de Git y se configura en el servidor. No despliegue público sin #11.
- El status accesible de cada módulo indica carga y resultado. Los enlaces se validan como HTTPS sin usuario/contraseña; se interpolan textos sin HTML de terceros y se abren con `noopener noreferrer`. Las pruebas Playwright mockean las cuatro APIs, bloquean egress, cubren navegación, filtros, reintento, cobertura, evidencias, carga/vacío, teclado, ancho 320 px y axe. Axe es comprobación automatizada, no certificación WCAG completa.

### Skill Gap Analyzer (#6, backend)

Desactivado por defecto: `GET /api/skills` devuelve `{"items":[],"status":"not-configured"}` si no hay perfil local o fuentes de empleo configuradas. No llama a fuentes externas cuando no hay perfil. Para activarlo, crear un archivo **privado fuera de Git**, por ejemplo `$HOME/.config/developer-intelligence/profile.local.json` (permisos `600`), solo con habilidades declaradas por su propietario:

```json
{"skills": ["TypeScript", "Angular", "Docker"]}
```

```bash
export SKILLS_PROFILE_PATH="$HOME/.config/developer-intelligence/profile.local.json"
pnpm dev:api
```

El archivo, de máximo 16 KiB, debe estar fuera de este checkout en su ruta absoluta real (sin symlinks), propiedad del usuario del proceso y con permisos privados en POSIX (por ejemplo `chmod 600`). Se lee al iniciar la API; cambios requieren reinicio. Se aceptan un máximo de 100 entradas de la taxonomía y sus alias, deduplicadas; `[]` es un perfil explícitamente vacío, no una ausencia de configuración. No se admiten campos adicionales, nombres ni otros datos personales. Un perfil inválido o ilegible impide el arranque con un error genérico, sin mostrar contenido ni ruta. El cliente no puede enviar o cambiar el perfil. No incluirlo en Git; `profile.local.*` también está en `.gitignore`.

La taxonomía versionada vive en `apps/api/src/skill-taxonomy.ts` (consultar IDs, etiquetas y alias admitidos). La detección es determinista, insensible a mayúsculas y con límites de palabras Unicode: Java no coincide con JavaScript, AngularJS no implica Angular. Solo cuenta las menciones en requisitos publicados, no títulos, ni ausencias, ni el histórico en PostgreSQL. La taxonomía v2 añade orquestación multiagente, ingeniería de prompts, evaluación de modelos y optimización de tokens/coste de IA, con una exclusión limitada de negaciones explícitas para estas capacidades. No interpreta contexto, negaciones generales, seniority ni dominio de una habilidad; es un indicador heurístico para priorizar revisión, no una puntuación de adecuación ni una garantía de que se exige la habilidad. No usa IA ni envía perfil a Lever, PostgreSQL o terceros.

Con perfil y fuentes autorizadas, `/api/skills` admite los mismos filtros validados de `/api/jobs`. El denominador de `frequency` (0–1) es `jobsWithRequirements`, el número de ofertas únicas con texto de requisitos del conjunto filtrado; `totalJobs` y `jobsWithRecognizedSkills` muestran la cobertura. Cada habilidad se cuenta una sola vez por oferta, se ordena por frecuencia descendente (desempate ID) y aporta hasta tres referencias de evidencia (`source`, `id`, `title`, `url`). `inProfile` indica si está declarada; `recommendation` es `review` si no está declarada, `maintain` si sí. No se devuelve el perfil completo. Sin requisitos o coincidencias devuelve `items: []`, no brechas inventadas. `partial` conserva solo datos frescos de fuentes con éxito y `failedSources`; `unavailable` devuelve sin ítems ni frecuencias. Se conservan `checkedAt` y `taxonomyVersion` para trazabilidad. `limit` reduce la muestra; la frecuencia no representa todo el mercado.

El endpoint responde `Cache-Control: no-store`; solo para la instalación local monousuario. El resultado permite inferir habilidades del perfil, por lo que **no debe exponerse públicamente** sin aislamiento multiusuario y revisión de despliegue (véase #11). La presentación en el dashboard se incluye en #8, manteniendo el perfil en el servidor.

### Integración IA opcional (#7)

El radar puede generar un informe de relevancia tecnológica estructurado mediante OpenAI Responses o Anthropic Messages. Es **opt-in, local y de una sola ejecución**: no hay endpoint HTTP de generación, llamada automática desde el dashboard ni scheduler. Por defecto `AI_PROVIDER=none` y no se consulta ninguna fuente ni proveedor. `pnpm ai:radar` muestra estado/preview sin red; solo `pnpm ai:radar --execute` solicita datos a las fuentes autorizadas y al proveedor, con un máximo de una generación por ejecución y sin reintentos. Las claves de ChatGPT/OpenCode no se reutilizan automáticamente; se requiere una clave API del proveedor elegido, bajo sus condiciones y facturación. No activar accesos compartidos hasta #11.

Configurar en el entorno local del servidor, siguiendo los ejemplos de `.env.example` (no subir secretos y no incluir claves en el comando o historial):

- `AI_PROVIDER=openai` o `anthropic`, `AI_MODEL` con ID de modelo que soporte las salidas estructuradas y el conteo de tokens, `OPENAI_API_KEY` o `ANTHROPIC_API_KEY` correspondiente, desde un gestor de secretos o entorno del proceso. Sin modelo por defecto.
- `AI_RADAR_SOURCES`: IDs explícitamente autorizados del catálogo, separados por comas. No se hereda el catálogo completo ni se admiten URLs. Confirmar autorización para procesar esos metadatos con el proveedor antes de ejecutar.
- `AI_MAX_INPUT_TOKENS` (256–100000), `AI_MAX_OUTPUT_TOKENS` (128–8192), `AI_MAX_COST_USD` (positivo, hasta 10 USD por ejecución) y `AI_INPUT_USD_PER_MILLION` / `AI_OUTPUT_USD_PER_MILLION`: tarifas estándar positivas vigentes del modelo proporcionadas por el operador en USD por millón de tokens. No hay precios codificados ni inferidos. Usar presupuestos del proveedor como límite adicional para todas las ejecuciones.

```bash
# Sin red: desconfigurado o preview de modelo.
pnpm ai:radar
# Solo después de validar modelo, fuentes, permisos, tarifas y presupuesto:
pnpm ai:radar --execute
```

La llamada usa únicamente título, ID efímero, fuente y categorías de hasta cinco noticias frescas autorizadas, nunca CV, perfil, ofertas, URLs, secretos o histórico. El prompt fijo trata contenido externo como datos, no instrucciones; el modelo no recibe herramientas ni puede ejecutar acciones. Las referencias de resultado se resuelven localmente a títulos y enlaces originales, no URLs inventadas. La salida requiere JSON estructurado con IDs válidos, no repetidos y valores acotados, y se valida otra vez en el dominio. La prioridad/siguiente paso son sugerencias orientativas, no hechos verificados.

Antes de la generación se llama al endpoint de conteo con el mismo contexto/esquema; se reserva el conteo más margen (10% o 128 tokens, el mayor) y el máximo de salida. Se rechaza si supera tokens o coste configurados. Se devuelve `inputCount`, `reservedInputTokens`, `maxOutputTokens`, `estimatedMaxCostUsd`, `usage` y `estimatedCostUsd` cuando se conocen. Los costes son estimaciones al precio configurado, redondeadas hacia arriba a microdólares, no cargos de factura: los tokens de caché leídos se valoran al precio completo, los de razonamiento ya incluidos en la salida no se suman otra vez y una escritura de caché inesperada o falta de uso deja el coste en `null`. El margen y la reserva no garantizan la factura (tarifas, conteo, tier u otros cargos pueden diferir), y la comprobación posterior no puede deshacer una petición ya cobrada. El límite es por ejecución, no diario ni compartido; el conteo no se valora como generación. Nunca se reintenta automáticamente.

Estados: `ok`, `not-configured`, `preview`, `no-evidence`, `budget-exceeded`, `provider-error`, `usage-unknown`, `invalid-output`, `refused`, `incomplete`. Salvo `ok`, no se emite informe ni referencias. Sin datos frescos o sin fuentes aprobadas no se llama al modelo. Las pruebas/evaluaciones de contrato usan datos y respuestas sintéticos: `pnpm --filter @di/api exec tsx --test src/ai.test.ts`; verifican casos válidos, referencias inventadas/duplicadas, restricciones, presupuesto, fallos y privacidad sin llamadas reales ni medición de calidad semántica. Activación real pendiente del operador; no guardar respuestas o claves en Git. Véase [integraciones](docs/integrations.md).

### Exportación local a Obsidian (#9)

Opcional e independiente del proveedor. Copia `templates/vault` a una ubicación privada fuera de este repositorio (o selecciona un vault existente). Abre ese directorio en Obsidian. Configura su **ruta absoluta real**, sin enlaces simbólicos:

```bash
export OBSIDIAN_VAULT_PATH="$(realpath "$HOME/Documents/Developer Intelligence")"
pnpm obsidian:export     # preview, sin leer informes ni escribir
# Informe JSON generado previamente por la CLI #7 (no se llama al modelo al exportar):
pnpm obsidian:export --execute < "$HOME/.config/developer-intelligence/radar-report.json"
```

Para generar ese JSON, después de configurar y autorizar explícitamente el proveedor y el presupuesto según #7, usa `pnpm --silent --filter @di/api ai:radar --execute` y guarda su salida en un archivo privado fuera de Git (permisos 600, por ejemplo con `umask 077`). No uses el comando de generación solo para repetir una exportación. La exportación acepta únicamente un informe de radar IA con estado `ok` y referencias válidas, de hasta 64 KiB; no procesa resultados fallidos, perfiles, currículos u ofertas. Presenta resumen, prioridad y siguiente paso orientativos, fecha UTC, fuente enlazada, tokens y coste estimado. Si el radar fue parcial, se indica; los enlaces salen del catálogo permitido, sin parámetros de consulta ni fragmentos.

En `AI Radar/` escribe una nota fechada con hash SHA-256 del contenido; misma entrada → misma nota sin reescritura. Una versión diferente genera otra nota; un conflicto con una nota existente se rechaza, incluso si lleva el marcador de exportación. Nunca actualiza `Index.md`. El comando devuelve `created`, `unchanged`, `preview` o `not-configured`, con ruta relativa cuando procede; errores genéricos con código de salida 1, sin rutas privadas ni datos del informe. No hay red, MCP, scheduler, persistencia de perfil ni sincronización Git/Obsidian desde la exportación.

Revisar el contenido y los ajustes de sincronización/compartición del vault antes de exportar datos reales. El destino debe ser un directorio local existente y confiable, sin cambios concurrentes de sus rutas por otros programas; el filesystem debe admitir enlaces duros (probado en Linux). El exportador no reemplaza ficheros, valida ruta y enlaces simbólicos, pero no es un aislamiento contra procesos locales maliciosos que puedan renombrar o montar directorios durante la escritura.

### Informes programados diarios y semanales (#10)

El scheduler es un proceso local de **una ejecución por tick**, activado por el operador mediante cron/systemd; el backend web no lo inicia. No instala tareas del sistema, no usa modelos de pago, perfiles, ofertas, PostgreSQL, Obsidian ni envía informes. Sin habilitarlo, no consulta nada ni escribe. Genera Markdown determinista de metadatos AI Radar y un registro local JSON por día; la semana se obtiene de las observaciones diarias existentes, no de una nueva petición. Los informes IA de #7 y la exportación #9 siguen siendo acciones manuales independientes, con presupuesto y consentimiento propio.

Preparación local (ejemplo genérico en Linux; crea un directorio dedicado privado, no dentro de este checkout ni en un vault sincronizado):

```bash
mkdir -p -m 700 "$HOME/.local/state/developer-intelligence-reports"
export REPORT_STATE_DIR="$(realpath "$HOME/.local/state/developer-intelligence-reports")"
export REPORT_SCHEDULER_ENABLED=true
export REPORT_RADAR_SOURCES=angular-releases  # solo IDs autorizados de catálogo
export REPORT_DAILY_UTC=07:00
export REPORT_WEEKLY_UTC=1@08:00    # 1 lunes … 7 domingo, siempre UTC
export REPORT_RETRY_MINUTES=15
export REPORT_MAX_ATTEMPTS=3        # total de intentos, incluido el primero (1–5)
pnpm reports:tick                  # preview, sin red/archivos
pnpm --silent --filter @di/api reports:tick --execute
```

Después de verificar autorización para consultar esas fuentes periódicamente, el operador puede guardar las variables anteriores (sin credenciales) en un archivo de entorno privado y configurar un wrapper local que haga `cd` al checkout, cargue ese archivo y ejecute `pnpm --silent --filter @di/api reports:tick --execute`. Ejemplo de entrada de cron que el operador instalaría, sustituyendo la ruta por la suya y asegurando PATH de Node/pnpm:

```cron
*/5 * * * * /ruta/local/de/report-tick.sh >> /ruta/local/de/reports.log 2>&1
```

No es necesario duplicar tareas cron para diario y semanal. El tick usa hora UTC, no la zona del daemon: genera la consulta diaria solo a partir de la hora elegida, como máximo un resultado final por fecha; si el equipo estuvo apagado, no fabrica las consultas de días anteriores. Publica el último intervalo semanal vencido de siete fechas UTC **anteriores** al día configurado, con cobertura explícita (válidas/parciales/no disponibles/sin observación). El primer tick puede publicar una semana con huecos; no ofrece cobertura histórica anterior a los registros locales. Los elementos son metadatos observados, no necesariamente publicados en el intervalo. Deduplica por URL canónica y muestra hasta 50 artículos en el semanal.

Estado durable bajo `REPORT_STATE_DIR/di-scheduler-v1/`: `daily-AAAA-MM-DD.md` y su snapshot JSON, `weekly-before-AAAA-MM-DD.md`, y reservas de intentos `attempt-AAAA-MM-DD-N.json`. Si todas las fuentes fallan, se reintenta solo en un tick posterior al plazo de 5–1440 minutos; una respuesta parcial se conserva y no se reintenta automáticamente. Se reserva cada intento antes de consultar, por lo que un fallo de proceso no reinicia el presupuesto de reintentos; nunca hay reintentos de modelos. El último fallo genera `unavailable` explícito, sin datos inventados; si acaba el día antes del próximo intento, queda un día sin informe. Cada ejecución emite una línea JSON con fecha, periodo, estado, número de intentos y próxima fecha de reintento, contadores y estado del informe cuando proceda; código 1 ante fallo local o agotamiento nuevo, sin detalles privados. `busy` indica una instancia en curso. El proceso requiere un filesystem local privado con enlaces duros; las publicaciones son inmutables y se rechazan conflictos y symlinks. No compartir el estado entre hosts ni permitir mutadores locales hostiles; un proceso matado puede dejar `.lock`: primero detener cron/verificar que ningún proceso esté activo, luego retirar **solo** ese directorio vacío y reanudar. Las reservas existentes se conservan. Si cambia el catálogo, las semanas no mezclan snapshots de configuraciones distintas; usar otro directorio para iniciar historial independiente. Revisar periódicamente el espacio y rotar registros locales/cron; no hay borrado automático ni subida a Git.

### PostgreSQL con Compose (opcional)

Estado: implementado y verificado contra un PostgreSQL efímero local.

La API arranca también sin base de datos: sin `DATABASE_URL` no consulta ni escribe en PostgreSQL y el resto de endpoints siguen respondiendo. Para persistir hay que levantar PostgreSQL.

Copiar `.env.example` a `.env` local y sustituir el valor ficticio de `POSTGRES_PASSWORD`. El archivo `.env` está ignorado por Git y nunca debe publicarse.

```bash
cp .env.example .env
docker compose config -q
docker compose up -d --wait db
docker compose exec -T db psql -U di -d intelligence -tAc 'SELECT 1'
```

Generar la contraseña local sin publicarla: el valor solo aparece en la terminal y en `.env`, nunca en Git, en la documentación ni en el navegador. Se genera en hexadecimal para poder usarla tal cual dentro de una URL.

```bash
openssl rand -hex 24
```

`POSTGRES_PASSWORD`, `DATABASE_URL` y `TEST_DATABASE_URL` son secretos de servidor: se inyectan como variables de entorno del proceso API o como secretos del gestor de secretos. No se exponen al frontend, no se incrustan en bundles y no se escriben en repositorios ni en issues.

Con la base de datos levantada, migrar antes de iniciar la API:

```bash
set -a && . ./.env && set +a
export DATABASE_URL="postgres://di:${POSTGRES_PASSWORD}@127.0.0.1:5432/intelligence"
pnpm --filter @di/api db:migrate
pnpm dev:api
```

`db:migrate` aplica la lista versionada de migraciones antes de que la API use el esquema. Es repetible: la segunda ejecución responde que no hay migraciones pendientes.

Variables de entorno: `DATABASE_URL` es opcional para la API y obligatoria para `db:migrate`; `TEST_DATABASE_URL` solo se usa en `test:postgres` y la API la ignora; `DB_POOL_MAX` es opcional (entero de 1 a 10, por defecto 5); `RADAR_SOURCES` es opcional (IDs del catálogo del radar separados por comas, o `none` para desactivar todas; por defecto todas); `JOBS_LEVER_SOURCES` es opcional (sitios Lever autorizados en formato `site@global`/`site@eu`, separados por comas, máximo 5, o `none`; vacío por defecto desactiva `/api/jobs`). No hay soporte de `DATABASE_SSL` ni alternativa `PGDATABASE`.

El pool aplica tiempos de espera (conexión 5 s, consulta y sentencia 15 s, bloqueo 10 s, transacción inactiva 30 s) para que una base bloqueada no deje la API colgada. `AppModule` comparte un único pool entre radar y ofertas mediante el owner `AppDatabasePool`: el pool creado desde `DATABASE_URL` se cierra una sola vez en el lifecycle del módulo y un pool externo inyectado no se cierra allí.

Para detener y borrar los datos locales:

```bash
docker compose down -v
```

### Pruebas contra PostgreSQL

Las pruebas de persistencia usan una base de datos real y una URL propia:

```bash
set -a && . ./.env && set +a
export TEST_DATABASE_URL="postgres://di:${POSTGRES_PASSWORD}@127.0.0.1:5432/intelligence"
pnpm --filter @di/api test:postgres
```

`TEST_DATABASE_URL` es obligatoria: sin ella la suite falla en lugar de saltarse. La suite no usa red externa (simula el fetcher), trabaja en un esquema temporal aislado con su propio `search_path`, comprueba rollback transaccional, migraciones repetidas y concurrentes, la migración `002_radar_metadata` sobre filas antiguas, deduplicado, persistencia con un pool nuevo, aislamiento de una fuente fallida, persistencia de fuentes RSS con categorías, retención de filas legacy sin exponerlas como recientes, deduplicado de ofertas y habilidades, y la persistencia de ofertas Lever sintéticas con la migración `003_job_metadata` (sin histórico como fresco), y elimina su esquema al terminar. No apuntar `TEST_DATABASE_URL` a una base de datos de producción: la suite borra su esquema de trabajo.

## Estado y limitaciones

El radar consulta releases públicas de GitHub y dos blogs oficiales por RSS (Python y Cloudflare); la fuente MCP usa el repositorio vigente `modelcontextprotocol/modelcontextprotocol` (issue #15 corregida). Las ofertas Lever están deshabilitadas por defecto y solo se activan para sitios autorizados con `JOBS_LEVER_SOURCES`; los modelos son opcionales y solo se invocan mediante CLI explícita con presupuesto. El análisis de habilidades tiene backend opcional con perfil local y taxonomía determinista, y está integrado en el dashboard #8. El escáner de secretos es una comprobación heurística por expresiones regulares sobre el árbol de trabajo: no inspecciona historial de Git, binarios ni archivos grandes, y solo informa archivo, línea y regla sin imprimir el valor detectado.

Con PostgreSQL opcional, la API persiste el radar (artículos, categorías y estado por fuente) y, con `JOBS_LEVER_SOURCES` configurado, las ofertas Lever autorizadas (estado por fuente, país/modalidad/salario/requisitos publicados) mediante la migración `003_job_metadata`; `/api/skills` analiza la colección fresca de ofertas con un perfil local opcional y no persiste el perfil ni el resultado. La migración `002_radar_metadata` añade `categories` a `radar_articles` y `003_job_metadata` añade metadatos a `jobs` sin modificar `001_initial`; las filas antiguas se conservan y no se presentan como recientes. No se ha verificado una licencia de redistribución de los contenidos de las fuentes: la disponibilidad pública no implica permiso de licencia; los sitios Lever solo se habilitan si la instalación confirma que su uso está autorizado.

Validación local observada por el orquestador: `pnpm install --frozen-lockfile` con lock regenerado con pnpm 10.28, `pnpm check:secrets`, `pnpm lint`, `pnpm test` (31 pruebas API + typecheck TS web), `pnpm build`, `pnpm smoke`, `pnpm --filter @di/web test:e2e` (Playwright Chromium 13/13) y `pnpm --filter @di/api test:postgres` (6/6 con PostgreSQL real efímero) en verde; migraciones `001_initial`–`003_job_metadata` aplicadas y repetición sin pendientes; `/api/radar` real con 6 fuentes y base de datos devolvió `status: ok`, `persisted: true` y 34 ítems (14 GitHub, 20 RSS). El ajuste de pool compartido (un solo owner en `AppModule`, sin cerrar pools externos) y descarte de salario con `min > max` añade pruebas sintéticas sin conexiones reales; los conteos vigentes son 31 pruebas API, 6 de PostgreSQL y 13 E2E. #4/#15 cerradas con PR #18 fusionado en `develop` (cdfe494) y CI 51584274876 en verde. El dashboard #8 incorpora los tres módulos; el [piloto autorizado #20](docs/lever-pilot.md) se completó con la demo oficial EU.

Ver [estado del MVP](docs/STATUS.md), [arquitectura](docs/architecture.md) y [diseño de integraciones](docs/integrations.md).

## Configuración portable y onboarding (#12)

Copiar las plantillas genéricas de `templates/config/` a una ubicación privada fuera de Git (permisos 600). `DI_CONFIG_PATH` apunta al archivo JSON versionado con objetivos profesionales, tecnologías, regiones, idiomas, fuentes y opciones no secretas de proveedor. `SKILLS_PROFILE_PATH` mantiene las habilidades personales separadas. Con plantilla nueva, fuentes y modelos están desactivados; las variables de entorno existentes siguen funcionando y prevalecen. `pnpm setup:check` diagnostica configuración y componentes opcionales sin red ni escrituras. La UI adapta filtros y sugerencias, sin inventar idioma de ofertas. No requiere OpenCode ni IDE concreto; se integrará primero como adaptador opcional (#13). Ver [guía paso a paso](docs/onboarding.md).

## Seguridad y acceso local (#11)

API y web de desarrollo solo en loopback. Sin configuración, modo local de confianza; para proteger los datos de instalación, `DI_AUTH_MODE=single-user` y contraseña aleatoria de 64 hex en `DI_AUTH_PASSWORD` (solo servidor). El dashboard comprueba el acceso antes de montar los módulos y ofrece el diálogo de autenticación del navegador cuando la API devuelve 401. No guarda la contraseña en Angular ni en el navegador mediante código de la SPA. API protegida globalmente, origen/Host de acceso controlados, sin caché de respuestas ni logs de credenciales, y fuentes salientes cerradas por catálogo. `DI_AUTH_MODE=shared` no está soportado; no exponer públicamente ni reutilizar bases o perfiles de otros propietarios. Véase [guía de seguridad y privacidad](docs/security.md) para autenticación, configuración, límites de TLS/proxy y pruebas.

## Uso general y privacidad

Proyecto diseñado para cualquier desarrollador. Cada instalación tendrá su propio perfil, fuentes, tecnologías y proveedores configurables. No incluir credenciales ni datos personales en Git. Secretos únicamente en variables de entorno del servidor o gestores de secretos; los ejemplos usan valores ficticios. El código y la documentación originales del proyecto se distribuyen bajo la [licencia MIT](LICENSE), elegida por el titular. Las dependencias y demás materiales de terceros conservan sus propias licencias. MIT no concede derechos sobre ofertas, noticias, fuentes externas, marcas, credenciales, perfiles, datos personales ni contenidos generados o provistos por terceros. La autorización para consultar, conservar o redistribuir dichos datos se evalúa por separado. Los paquetes del workspace siguen siendo privados para evitar publicar accidentalmente en un registro; esto no modifica el permiso MIT sobre el código del proyecto.

## Integraciones IDE opcionales

El contrato común de métricas por tarea (#13) es independiente del IDE. El adaptador de myopencode importa su almacén v1 local de solo lectura (tokens, costes, modelo, duración y resultado observados, sin mezclar streams ni inventar valores). Tras compilar, `node apps/api/dist/metrics-cli.js` muestra la sintaxis sin leer archivos. [Guía de importación](docs/metrics-import.md). Otros adaptadores pueden implementarse sin modificar el núcleo.

El servidor MCP de consulta local (#14) funciona por stdio, con directorios de informes y planes concedidos explícitamente por el operador. No inicia ningún proceso al arrancar la API y no permite modificar archivos, ejecutar tareas ni hacer merges. [Guía MCP](docs/mcp.md).

## Estado del MVP

Las issues de implementación, licencia MIT y piloto de demo de Lever están cerradas. El [estado detallado](docs/STATUS.md) recoge las pruebas y decisiones; [piloto Lever](docs/lever-pilot.md) verifica la integración contra la demo EU oficial, sin fuentes de producción ni almacenamiento de ofertas y sin inventar campos ausentes. No equivale a validar todos los entornos ni a desplegar una instancia pública. La siguiente etapa aborda ingeniería multiagente y QA; el [ADR #24](docs/adr/0001-multiagent-architecture.md) define una capa de control independiente del IDE y la hoja de ruta de intercambio manual y adaptadores opcionales. El [ADR #25](docs/adr/0002-specification-traceability.md) define requisitos, criterios, contratos, aprobaciones versionadas y trazabilidad con evidencias independientes. El [ADR #26](docs/adr/0003-independent-quality-gates.md) define QA independiente, controles por stack y evidencias reproducibles que bloquean entregas incompletas. El [ADR #27](docs/adr/0004-bounded-self-correction.md) define estados, reservas acumuladas de presupuesto, límites de corrección, permisos, cancelación y escalado humano. El [ADR #28](docs/adr/0005-ux-visual-validation.md) define perfil UX/UI opcional, design tokens, estados, regresión visual, responsive y validación accesible con revisión humana. El [ADR #29](docs/adr/0006-independent-architecture-security-audit.md) define auditoría independiente por perfil y riesgo; el [ADR #30](docs/adr/0007-multiagent-evaluation-observability.md), métricas y benchmark reproducible; y el [ADR #31](docs/adr/0008-supervised-delivery-pilot.md), el protocolo de piloto sintético FE/BE, primero manual, luego adaptador opcional con autorización. Son decisiones de diseño; no hay un ejecutor de agentes, un módulo QA independiente ni un piloto multiagente real implementados o ejecutados. La verificación con datos/configuración propios sigue siendo voluntaria y requiere las autorizaciones y presupuestos correspondientes; consulta [onboarding](docs/onboarding.md), [importación de métricas](docs/metrics-import.md) y [MCP](docs/mcp.md).

### Fuentes de empleo adicionales

El catálogo local opt-in incluye los feeds RSS provinciales de Tecnoempleo y la API de Remotive para desarrollo remoto. No se habilitan automáticamente: revisar [condiciones, configuración, cobertura y piloto pendiente](docs/job-sources.md). `JOBS_PUBLIC_SOURCES` acepta únicamente IDs del catálogo; no URL ni CV. La elegibilidad remota no equivale al país de la vacante.

### Mi perfil / CV

Importación de PDF con texto y edición manual sin transferir archivos a modelos o portales. La proyección requiere confirmación explícita. [Uso y guardado privado opcional](docs/cv-profile.md).

Tras confirmar tu CV, «Mi perfil / CV» muestra compatibilidad explicable, ofertas filtrables y un plan de aprendizaje local con ejercicios y evidencia. Puedes desactivar personalización o borrar la sesión. Las fuentes reales mantienen su propia activación explícita.
