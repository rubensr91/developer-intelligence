# Estado del MVP — 2026-12-24

Fuente de tareas: GitHub Issues. PR #1 fusionado en `develop` (e50f66a) y issue #2 cerrada. La issue #3 (persistencia y migraciones) está implementada y verificada contra un PostgreSQL efímero local; su CI remota aún no está verificada.

## Implementado
- Monorepo pnpm 10.28 con `pnpm-lock.yaml` real, Angular 21, NestJS, dashboard y health endpoint.
- #2 configuración raíz y verificación reproducible: scripts `check:secrets`, `lint`, `test`, `build` y `smoke`; ESLint flat config con dependencias raíz; CI sin versión duplicada de pnpm (lee `packageManager`); Compose con cleanup garantizado y comprobación `SELECT 1`; smoke con puerto web efímero, datos sintéticos y sin red externa.
- Escáner de secretos propio por expresiones regulares: imprime archivo, línea y regla, nunca el valor detectado; limitado al árbol de trabajo (sin historial ni binarios).
- Compose PostgreSQL con `POSTGRES_PASSWORD` obligatorio, healthcheck y volumen; la conexión de la API es opcional.
- Radar: consulta en vivo de releases públicas de Angular, TypeScript, MCP y OpenAI SDK; deduplicación, timeout, caché temporal, estados de fallo y pruebas simuladas. Dashboard muestra enlaces.
- Plantilla Vault y contratos preliminares de integraciones opcionales.

## #3 persistencia y migraciones
- PostgreSQL es opcional: sin `DATABASE_URL` la API arranca y no toca la base. Variables: `DATABASE_URL` (opcional para la API, obligatoria para `db:migrate`), `DB_POOL_MAX` (opcional, entero 1-10, defecto 5) y `TEST_DATABASE_URL` (solo para `test:postgres`, que falla si falta). La API ignora `TEST_DATABASE_URL`. Sin `DATABASE_SSL` ni alternativa `PGDATABASE`; las URLs se redactan en los mensajes de error.
- Migraciones versionadas en código, aplicadas con `pnpm --filter @di/api db:migrate` en una transacción con bloqueo consultivo y tabla de versiones: repetibles y seguras ante ejecuciones concurrentes, sin seed. La migración inicial `001_initial` crea el esquema de fuentes, artículos del radar, ofertas, habilidades y su relación; los detalles de columnas están en el código, no aquí.
- El radar persiste artículos y estado por fuente. Con base de datos la respuesta añade `sourceStatus` (mapa fuente → `ok`/`failed`), `persisted: true`, `storage: 'postgres'` y el detalle de fuentes; `items` contiene solo lo fresco de las fuentes con éxito, nunca histórico de fuentes fallidas. Una fuente fallida conserva su estado, su último éxito y sus artículos ya guardados. Si la persistencia o la lectura fallan, la respuesta es `status: 'unavailable'`, `persisted: false`, `storage: 'error'` y sin ítems: no se finge éxito ni se borra nada. Sin base de datos la respuesta conserva su forma anterior.
- `/api/jobs` y `/api/skills` siguen devolviendo `not-configured`. Los repositorios de ofertas y habilidades quedan listos y reutilizables para #5/#6, sin fuentes ni datos añadidos.
- Pruebas: `pnpm test` no usa base de datos ni red y cubre dominio, radar, persistencia con dobles y una prueba HTTP offline que levanta la aplicación real en un puerto efímero con persistencia deshabilitada y comprueba que `/api/health` y `/api/radar` responden 200 sin 500. `pnpm --filter @di/api test:postgres` usa `TEST_DATABASE_URL`, no usa red externa, trabaja en un esquema temporal aislado que elimina al terminar y cubre rollback transaccional, migraciones repetidas y concurrentes, deduplicado, persistencia con pool nuevo y aislamiento de fuente fallida.
- El pool aplica tiempos de espera (conexión 5 s, consulta y sentencia 15 s, bloqueo 10 s, transacción inactiva 30 s) para que una base bloqueada no deje la API colgada.

## Validación local
- `pnpm install --frozen-lockfile`: OK con pnpm 10.28.0.
- `pnpm check:secrets`: OK; prueba sintética detectó un token ficticio en archivo y regla sin imprimir su valor.
- `pnpm lint`: OK.
- `pnpm test`: 11 pruebas OK (2 de dominio, 3 de radar, 5 de persistencia y 1 HTTP offline, sin base de datos ni red).
- `pnpm build`: API y web Angular compilan.
- `pnpm smoke`: API, web en puerto efímero y proxy `/api` verificados sin llamadas externas.
- Compose en entorno efímero: `config -q`, `up -d --wait db`, `SELECT 1` devolvió `1` y `down -v --remove-orphans` eliminó contenedor, volumen y red.
- Migraciones contra esa base: la primera ejecución aplicó `001_initial` y la segunda respondió que no había migraciones pendientes.
- `pnpm --filter @di/api test:postgres`: 3/3 pruebas Postgres OK, sin esquemas de prueba residuales. Verificado también con el esquema por defecto ya migrado.
- API con PostgreSQL real y fetch sintético: arrancada con `pnpm dev:api`, `/api/radar` respondió HTTP 200 con 4 ítems y la consulta SQL de conteo confirmó 4 artículos persistidos.
- Radar real parcial: 11 releases obtenidas; SDK MCP usa repositorio antiguo que responde 301 (issue #15). No se presenta como éxito total.
- CI run 51577774041 verde sobre el estado fusionado de PR #1 e issue #2.

## CI
- El job `verify` incorpora el paso `Validate Compose PostgreSQL and run database tests`: `docker compose config -q`, `docker compose up -d --wait db`, `SELECT 1`, `db:migrate` y `test:postgres` contra una base efímera, con cleanup garantizado al terminar.
- La base de CI solo se publica en `127.0.0.1` del runner y usa una contraseña ficticia declarada en el propio workflow.
- El paso `smoke` se ejecuta después en el mismo job, ya sin base de datos.
- La CI remota de #3 todavía no se ha ejecutado: hasta que el PR tenga una ejecución en verde, su verificación es local.

## Pendiente
- #3: abrir y revisar el PR y comprobar la CI remota en verde.
- #4 radar: fuentes configurables, más fuentes, persistencia, relevancia y verificación real; #15 corregir fuente MCP con repositorio antiguo.
- #5 ofertas reales; #6 perfil y análisis de brechas; #7 proveedores IA y costes; #8 dashboard completo; #9 exportación segura; #10 scheduler; #11 seguridad; #12 onboarding; #13 adaptador OpenCode; #14 MCP.
- Licencia por elegir. No desplegar públicamente sin controles de acceso.

## Decisiones
MVP autohospedable, sin credenciales en Git, fuentes iniciales fijas sin claves; no se presenta ausencia de datos como éxito si fallan todas las fuentes. Instalación reproducible fijada con lockfile. El escáner de secretos es heurístico y se documenta como limitación; valorar un escáner establecido si aporta cobertura sin credenciales. PostgreSQL es opcional y la API debe seguir arrancando sin él; las credenciales de base de datos viven solo en el entorno del servidor. Actualizar este documento con cada PR, incluyendo pruebas y limitaciones.
