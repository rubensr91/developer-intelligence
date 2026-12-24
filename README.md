# Developer Intelligence

Plataforma modular de inteligencia profesional para desarrolladores. MVP: radar tecnológico, análisis de ofertas y brechas de habilidades.

## Requisitos

Node.js 24 y pnpm 10.28 (la versión se fija en `packageManager` y en `pnpm-lock.yaml`). PostgreSQL 17 es opcional en esta fase y se levanta con Compose.

## Arranque

```bash
pnpm install --frozen-lockfile
pnpm check:secrets
pnpm lint
pnpm test
pnpm build
pnpm smoke
```

`pnpm dev:api` escucha en `127.0.0.1:3000` y `pnpm dev:web` en `127.0.0.1:4200`. `pnpm dev:api` no necesita base de datos; si se define `DATABASE_URL` la API persiste en PostgreSQL (ver la sección siguiente). `pnpm smoke` arranca API y web con datos sintéticos, comprueba `/api/health`, `/api/jobs`, `/api/skills` y el proxy `/api` sin llamadas externas; usa el puerto 3000 para la API y un puerto efímero para la web, por lo que no necesita el 4200 libre.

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

Variables de entorno: `DATABASE_URL` es opcional para la API y obligatoria para `db:migrate`; `TEST_DATABASE_URL` solo se usa en `test:postgres` y la API la ignora; `DB_POOL_MAX` es opcional (entero de 1 a 10, por defecto 5). No hay soporte de `DATABASE_SSL` ni alternativa `PGDATABASE`.

El pool aplica tiempos de espera (conexión 5 s, consulta y sentencia 15 s, bloqueo 10 s, transacción inactiva 30 s) para que una base bloqueada no deje la API colgada.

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

`TEST_DATABASE_URL` es obligatoria: sin ella la suite falla en lugar de saltarse. La suite no usa red externa (simula el fetcher), trabaja en un esquema temporal aislado con su propio `search_path`, comprueba rollback transaccional, migraciones repetidas y concurrentes, deduplicado, persistencia con un pool nuevo, aislamiento de una fuente fallida y deduplicado de ofertas y habilidades, y elimina su esquema al terminar. No apuntar `TEST_DATABASE_URL` a una base de datos de producción: la suite borra su esquema de trabajo.

## Estado y limitaciones

El radar consulta releases públicas de GitHub; todavía no recoge ofertas reales ni llama a modelos. El análisis de habilidades está en fase inicial. La consulta externa real es parcial: la fuente SDK MCP apunta a un repositorio antiguo que responde 301 (seguimiento en issue #15). El escáner de secretos es una comprobación heurística por expresiones regulares sobre el árbol de trabajo: no inspecciona historial de Git, binarios ni archivos grandes, y solo informa archivo, línea y regla sin imprimir el valor detectado.

Con PostgreSQL opcional, la API persiste el radar (artículos y estado por fuente) y deja el modelo de fuentes, ofertas y habilidades listo en el esquema, pero `/api/jobs` y `/api/skills` siguen devolviendo estado sin fuentes configuradas: la persistencia no implica que todos los endpoints lean de ella.

Ver [estado del MVP](docs/STATUS.md), [arquitectura](docs/architecture.md) y [diseño de integraciones](docs/integrations.md).

## Uso general y privacidad

Proyecto diseñado para cualquier desarrollador. Cada instalación tendrá su propio perfil, fuentes, tecnologías y proveedores configurables. No incluir credenciales ni datos personales en Git. Secretos únicamente en variables de entorno del servidor o gestores de secretos; los ejemplos usan valores ficticios. La licencia de distribución está pendiente de elección.
