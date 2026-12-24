# Estado del MVP — 2026-12-24

Fuente de tareas: GitHub Issues. PR #1 fusionado en `develop` (e50f66a) y issue #2 cerrada. La issue #3 (persistencia y migraciones) está fusionada en PR #17 (commit 0f89f00) y su CI en `develop` quedó en verde (run 51580964771).

## Implementado
- Monorepo pnpm 10.28 con `pnpm-lock.yaml` real, Angular 21, NestJS, dashboard y health endpoint.
- #2 configuración raíz y verificación reproducible: scripts `check:secrets`, `lint`, `test`, `build` y `smoke`; ESLint flat config con dependencias raíz; CI sin versión duplicada de pnpm (lee `packageManager`); Compose con cleanup garantizado y comprobación `SELECT 1`; smoke con puerto web efímero, datos sintéticos y sin red externa.
- Escáner de secretos propio por expresiones regulares: imprime archivo, línea y regla, nunca el valor detectado; limitado al árbol de trabajo (sin historial ni binarios).
- Compose PostgreSQL con `POSTGRES_PASSWORD` obligatorio, healthcheck y volumen; la conexión de la API es opcional.
- Radar: consulta en vivo de releases públicas de Angular, TypeScript, MCP y OpenAI SDK; deduplicación, timeout, caché temporal, estados de fallo y pruebas simuladas. Dashboard muestra enlaces.
- Plantilla Vault y contratos preliminares de integraciones opcionales.

## #4 y #15 radar: fuentes configurables, RSS y filtros
- El catálogo cerrado de fuentes vive en el servidor (`RADAR_SOURCE_CATALOG`). Conserva las releases de GitHub de Angular, TypeScript, OpenAI SDK y corrige MCP de `modelcontextprotocol/specification` (301) a `modelcontextprotocol/modelcontextprotocol` (200). Añade dos RSS oficiales: `https://blog.python.org/rss.xml` y `https://blog.cloudflare.com/rss/`. Todas las peticiones usan HTTPS, `redirect: 'error'` y timeout de 8 s; no se siguen redirecciones.
- `RADAR_SOURCES` es opcional: sin definir (o vacía) usa todo el catálogo; admite IDs del catálogo separados por comas; `none` desactiva todas las fuentes sin red; IDs desconocidos o entradas vacías fallan la configuración al arrancar. No se aceptan URLs arbitrarias de cliente ni credenciales. Las fuentes se consultan en orden de catálogo.
- Adaptador RSS con el parser XML mantenido `sax` en modo estricto. Rechaza `DOCTYPE`/`ENTITY` y no resuelve entidades externas; el cuerpo se lee por stream con límite real de 1 MiB (independiente de `Content-Length`), máximo de entradas por fuente (10 RSS, 5 releases) y URLs HTTPS saneadas contra hosts de publicación permitidos por fuente. Solo se conservan `title`, `url`, `publishedAt`, `source` y `categories`; se eliminan etiquetas HTML del texto y no se guardan ni muestran cuerpos, descripciones ni autores. Un RSS malformado o una URL fuera de host falla o descarta la entrada según corresponda. Un fallo de fuente se reporta como `failedSources` y no invalida las demás; si fallan todas, `status: unavailable`; sin fuentes configuradas, `unavailable` con listas vacías.
- Deduplicación determinista por URL en la respuesta (fecha descendente, URL y fuente como desempates) y por identidad de fuente + URL en PostgreSQL para conservar procedencia. La respuesta mantiene `items/status/failedSources/checkedAt` y, sin base de datos, no añade campos de persistencia.
- Filtros backend deterministas en `GET /api/radar`: `source` (ID de catálogo o `source` del ítem), `q` (término de hasta 100 caracteres sobre título, fuente y categorías), `category` (coincidencia exacta sin distinguir mayúsculas, hasta 64 caracteres) y `limit` (entero 1-100). Parámetros desconocidos, repetidos, vacíos o inválidos responden HTTP 400. Se aplican sobre los metadatos frescos de la colección base; la caché temporal es solo de esa base, nunca por consulta arbitraria.
- Migración nueva `002_radar_metadata`: añade `categories text[] NOT NULL DEFAULT '{}'` a `radar_articles` sin modificar `001_initial`. Las fuentes nuevas se persisten con su `kind` (`github`/`rss`) y URL real de feed; las filas y fuentes antiguas se conservan, pero la respuesta solo devuelve lo fresco de las fuentes configuradas en la consulta, nunca histórico como reciente. Los errores de lectura/escritura de PostgreSQL siguen distinguiéndose como `storage: 'error'`, `persisted: false` y `status: 'unavailable'` sin ítems.
- Pruebas offline sintéticas (sin base de datos ni red): configuración de fuentes, RSS válido/malformado/DTD/URL insegura, deduplicación entre fuentes, límite de lectura, error parcial/total, filtros y validación, caché base sin cachear consultas, y HTTP real en puerto efímero con `/api/radar` y 400 de filtros inválidos. Pruebas PostgreSQL reales ampliadas: migración 002 sobre filas legacy, conservación de filas antiguas, persistencia de fuentes RSS con categorías y fuente MCP corregida. `pnpm smoke` sigue sin llamar al radar (solo health/jobs/skills) y por tanto sin red; el script de smoke no se modificó.
- Verificación real directa de fuentes (sin copiar payload al repo): el 2026-12-24 las siete URLs respondieron sin redirección y HTTP 200, salvo `modelcontextprotocol/specification` que devolvió 301 (descartada). Recuento observado de entradas no-draft/no-prerelease en GitHub: Angular 3, TypeScript 3, MCP vigente 3, OpenAI SDK 5; RSS Python 50 entradas/24 294 bytes y Cloudflare 20 entradas/364 954 bytes; ambos RSS sin `DOCTYPE`. Es un hecho de disponibilidad actual, no una licencia: no se infiere licencia de redistribución por estar publicadas.
- Verificación del orquestador: `pnpm install --frozen-lockfile`, `pnpm check:secrets`, `pnpm lint`, `pnpm test` (18 pruebas), `pnpm build` y `pnpm smoke` en verde; `pnpm smoke` sin red. Migraciones `001_initial` + `002_radar_metadata` aplicadas con PostgreSQL 17 efímero y segunda ejecución sin pendientes; `pnpm --filter @di/api test:postgres` 5/5 en verde.
- Verificación real del endpoint con 6 fuentes y PostgreSQL: `/api/radar` respondió HTTP 200 con `status: ok`, `persisted: true`, sin fuentes fallidas y 34 ítems (14 de GitHub y 20 de RSS) confirmados por SQL; el filtro `source=python-blog&limit=1` también quedó verificado. Solo se comprobaron estados y conteos, sin copiar el payload al repositorio.
- Estado de CI: run 51580964771 en verde sobre `develop` (incluye #3); la CI del PR de #4/#15 está pendiente de ejecutarse.

## #3 persistencia y migraciones
- PostgreSQL es opcional: sin `DATABASE_URL` la API arranca y no toca la base. Variables: `DATABASE_URL` (opcional para la API, obligatoria para `db:migrate`), `DB_POOL_MAX` (opcional, entero 1-10, defecto 5) y `TEST_DATABASE_URL` (solo para `test:postgres`, que falla si falta). La API ignora `TEST_DATABASE_URL`. Sin `DATABASE_SSL` ni alternativa `PGDATABASE`; las URLs se redactan en los mensajes de error.
- Migraciones versionadas en código, aplicadas con `pnpm --filter @di/api db:migrate` en una transacción con bloqueo consultivo y tabla de versiones: repetibles y seguras ante ejecuciones concurrentes, sin seed. La migración inicial `001_initial` crea el esquema de fuentes, artículos del radar, ofertas, habilidades y su relación; los detalles de columnas están en el código, no aquí.
- El radar persiste artículos y estado por fuente. Con base de datos la respuesta añade `sourceStatus` (mapa fuente → `ok`/`failed`), `persisted: true`, `storage: 'postgres'` y el detalle de fuentes; `items` contiene solo lo fresco de las fuentes con éxito, nunca histórico de fuentes fallidas. Una fuente fallida conserva su estado, su último éxito y sus artículos ya guardados. Si la persistencia o la lectura fallan, la respuesta es `status: 'unavailable'`, `persisted: false`, `storage: 'error'` y sin ítems: no se finge éxito ni se borra nada. Sin base de datos la respuesta conserva su forma anterior.
- `/api/jobs` y `/api/skills` siguen devolviendo `not-configured`. Los repositorios de ofertas y habilidades quedan listos y reutilizables para #5/#6, sin fuentes ni datos añadidos.
- Pruebas: `pnpm test` no usa base de datos ni red y cubre dominio, radar, persistencia con dobles y una prueba HTTP offline que levanta la aplicación real en un puerto efímero con persistencia deshabilitada y comprueba que `/api/health` y `/api/radar` responden 200 sin 500. `pnpm --filter @di/api test:postgres` usa `TEST_DATABASE_URL`, no usa red externa, trabaja en un esquema temporal aislado que elimina al terminar y cubre rollback transaccional, migraciones repetidas y concurrentes, deduplicado, persistencia con pool nuevo y aislamiento de fuente fallida.
- El pool aplica tiempos de espera (conexión 5 s, consulta y sentencia 15 s, bloqueo 10 s, transacción inactiva 30 s) para que una base bloqueada no deje la API colgada.

## Validación local
- `pnpm install --frozen-lockfile`: OK con pnpm 10.28.0 (incluye `sax@2.0.0`).
- `pnpm check:secrets`: OK; el escáner no imprime valores detectados.
- `pnpm lint`: OK.
- `pnpm test`: 18 pruebas OK, sin base de datos ni red (dominio, radar/RSS/filtros, persistencia con dobles y HTTP offline).
- `pnpm build`: API y web Angular compilan.
- `pnpm smoke`: API, web en puerto efímero y proxy `/api` verificados sin llamadas externas.
- Compose PostgreSQL 17 efímero: `config -q`, `up -d --wait db`, `SELECT 1` y `down -v --remove-orphans` con cleanup.
- Migraciones: `001_initial` y `002_radar_metadata` aplicadas; segunda ejecución respondió que no había migraciones pendientes.
- `pnpm --filter @di/api test:postgres`: 5/5 pruebas Postgres OK contra PostgreSQL 17 efímero, sin esquemas residuales.
- API con PostgreSQL real y 6 fuentes reales: `/api/radar` respondió HTTP 200 con `status: ok`, `persisted: true`, `failedSources: []` y 34 ítems (14 GitHub, 20 RSS) verificados por SQL; `source=python-blog&limit=1` verificado.
- CI de `develop`: run 51580964771 en verde.

## CI
- El job `verify` incorpora el paso `Validate Compose PostgreSQL and run database tests`: `docker compose config -q`, `docker compose up -d --wait db`, `SELECT 1`, `db:migrate` y `test:postgres` contra una base efímera, con cleanup garantizado al terminar.
- La base de CI solo se publica en `127.0.0.1` del runner y usa una contraseña ficticia declarada en el propio workflow.
- El paso `smoke` se ejecuta después en el mismo job, ya sin base de datos.
- #3 fusionada en PR #17 (0f89f00); CI de `develop` run 51580964771 en verde. La CI del PR de #4/#15 está pendiente de ejecutarse.

## Pendiente
- #4/#15: comprobar la CI del PR cuando esté en verde y cerrar las issues.
- #5 ofertas reales; #6 perfil y análisis de brechas; #7 proveedores IA y costes; #8 dashboard completo; #9 exportación segura; #10 scheduler; #11 seguridad; #12 onboarding; #13 adaptador OpenCode; #14 MCP.
- Licencia por elegir (tampoco se infiere de la disponibilidad de las fuentes). No desplegar públicamente sin controles de acceso.

## Decisiones
MVP autohospedable, sin credenciales en Git, catálogo de fuentes cerrado y configurable solo desde el servidor; no se presenta ausencia de datos como éxito si fallan todas las fuentes. Instalación reproducible fijada con lockfile. El escáner de secretos es heurístico y se documenta como limitación; valorar un escáner establecido si aporta cobertura sin credenciales. PostgreSQL es opcional y la API debe seguir arrancando sin él; las credenciales de base de datos viven solo en el entorno del servidor. Las fuentes RSS usan parser mantenido (`sax`), sin DTD/entidades externas ni redirecciones; solo metadatos publicados sin licencia inferida. Los filtros se validan y no se cachean por consulta arbitraria. Actualizar este documento con cada PR, incluyendo pruebas y limitaciones.
