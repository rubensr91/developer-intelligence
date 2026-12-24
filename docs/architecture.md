# Arquitectura MVP
Monorepo pnpm, Angular y NestJS. Monolito modular: radar, jobs, skills. Separar adaptadores de fuentes, dominio y persistencia cuando se implemente cada módulo. Los endpoints vacíos indican explícitamente que no hay fuentes configuradas.

## Persistencia
PostgreSQL es un componente opcional: la API arranca sin base de datos y solo persiste cuando se define `DATABASE_URL` en el entorno del servidor. La URL completa es un secreto de servidor y nunca se expone al navegador ni se escribe en el repositorio; los mensajes de error la redactan. La API lee `DATABASE_URL` (opcional) y `DB_POOL_MAX` (opcional, entero 1-10, defecto 5), e ignora `TEST_DATABASE_URL`. No hay soporte de `DATABASE_SSL` ni alternativa `PGDATABASE`.

El esquema se aplica con migraciones versionadas en código, aplicadas con `pnpm --filter @di/api db:migrate` en una transacción con bloqueo consultivo y tabla de versiones: son repetibles y seguras ante ejecuciones concurrentes, y no hay seed. La migración inicial crea el esquema de fuentes, artículos del radar, ofertas, habilidades y su relación.

El modelo persistido cubre el radar y deja listos los repositorios de ofertas y habilidades para #5/#6: `/api/jobs` y `/api/skills` siguen devolviendo `not-configured` y no consultan las fuentes guardadas, de modo que no se debe asumir que toda la API lee de la base de datos.

Con base de datos, `/api/radar` añade a su respuesta `sourceStatus` (mapa fuente → `ok`/`failed`), `persisted: true`, `storage: 'postgres'` y el detalle de fuentes; `items` contiene solo lo fresco de las fuentes con éxito en esa consulta. Una fuente fallida conserva su estado, su último éxito y sus artículos ya guardados, y `status` es `partial` si algunas fuentes funcionan o `unavailable` si fallan todas. Si la persistencia o la lectura fallan, la respuesta es `status: 'unavailable'`, `persisted: false`, `storage: 'error'` y sin ítems: no se finge éxito ni se borra nada. Sin `DATABASE_URL`, la respuesta conserva su forma anterior, con consulta real a las fuentes y sin tocar la base.

Las pruebas de persistencia (`pnpm --filter @di/api test:postgres`) exigen `TEST_DATABASE_URL`, no usan red externa, trabajan en un esquema temporal aislado que eliminan al terminar y cubren rollback transaccional, migraciones repetidas y concurrentes, deduplicado, persistencia con pool nuevo, aislamiento de fuente fallida y deduplicado de ofertas y habilidades. Nunca deben apuntar a una base de datos de producción.

El pool aplica tiempos de espera para que una base bloqueada no deje la API colgada: conexión 5 s, consulta y sentencia 15 s, bloqueo 10 s y transacción inactiva 30 s. La capa de aplicación está separada del arranque para poder instanciarla con dobles; la prueba HTTP offline levanta la aplicación real en un puerto efímero con persistencia deshabilitada y comprueba que `/api/health` y `/api/radar` responden 200.

Estado: implementado y verificado contra un PostgreSQL efímero local. La CI remota de este cambio todavía no está verificada.

## Verificación y reproducible
Raíz con scripts `check:secrets`, `lint`, `test`, `build` y `smoke`. La versión de pnpm se declara una sola vez en `packageManager` (`pnpm@10.28.0`) y el lockfile se instala con `pnpm install --frozen-lockfile`; `pnpm/action-setup` la toma de `packageManager` sin duplicarla en el workflow. El lint usa configuración flat en `.github/eslint.config.mjs` y cubre scripts de CI y fuentes TypeScript.

`pnpm smoke` arranca API en el puerto 3000 y web en un puerto efímero (no requiere el 4200 libre), con pruebas sintéticas sin red externa sobre `/api/health`, `/api/jobs`, `/api/skills` y el proxy `/api`. Termina sus procesos hijos incluso ante señales o errores.

Compose valida PostgreSQL en entorno efímero: `config -q`, `up -d --wait db`, `SELECT 1` y `down -v --remove-orphans` con trap de salida que garantiza el cleanup y preserva el código de error. El job `verify` de CI añade a ese recorrido `db:migrate` y `test:postgres` contra la base efímera, y ejecuta después `pnpm smoke`, ya sin base de datos porque el cleanup ocurre al terminar el paso de base de datos. La base de CI solo se publica en `127.0.0.1` del runner y usa una contraseña ficticia declarada en el propio workflow.

## Seguridad
Fuentes externas no confiables; validar URLs, limitar peticiones, no ejecutar instrucciones extraídas. Guardar procedencia y fecha, deduplicar. No publicar perfiles personales. No automatizar solicitudes de empleo. LLM opcional con límites de coste y evaluación. Exportación Markdown local a Obsidian, sin credenciales en Git.

El escáner de secretos (`check:secrets`) es una comprobación heurística por expresiones regulares sobre archivos versionados y no ignorados del árbol de trabajo, excluyendo binarios y archivos mayores de 2 MB. No analiza historial de Git ni entropía; si encuentra coincidencias informa solo ruta, línea y nombre de regla, nunca el valor. Sus limitaciones se documentan en README; un escáner establecido sin credenciales puede sustituirlo si mejora la cobertura de forma simple.

## Decisiones
Angular 21 como base conservadora sin verificar la última versión; actualizar tras comprobar compatibilidad. Lockfile fijado y CI reproducible con pnpm 10.28; no considerar válida una instalación sin frozen lockfile. PostgreSQL opcional: la API debe seguir arrancando y respondiendo sin base de datos, y las migraciones se aplican antes de iniciar el servicio que las necesita. No desplegar públicamente hasta implementar autenticación y controles de acceso.

## Producto reutilizable
El MVP será autohospedable, con configuración local y perfil profesional genérico. Separar configuración pública de secretos de servidor. Permitir tecnologías, idiomas, regiones, fuentes y proveedores configurables; no depender de una cuenta concreta de GitHub, Obsidian ni de un proveedor LLM. No enviar secretos al navegador ni a modelos. Datos de perfil y resultados fuera del repositorio. Antes de ofrecer una instancia multiusuario compartida, implementar autenticación, autorización y aislamiento de datos. Licencia de distribución pendiente de elección del propietario.
