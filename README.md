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

`pnpm dev:api` escucha en `127.0.0.1:3000` y `pnpm dev:web` en `127.0.0.1:4200`. `pnpm smoke` arranca API y web con datos sintéticos, comprueba `/api/health`, `/api/jobs`, `/api/skills` y el proxy `/api` sin llamadas externas; usa el puerto 3000 para la API y un puerto efímero para la web, por lo que no necesita el 4200 libre.

### PostgreSQL con Compose

Copiar `.env.example` a `.env` local y sustituir el valor ficticio de `POSTGRES_PASSWORD`. El archivo `.env` está ignorado por Git y nunca debe publicarse.

```bash
docker compose config -q
docker compose up -d --wait db
docker compose exec -T db psql -U di -d intelligence -tAc 'SELECT 1'
docker compose down -v
```

La API todavía no se conecta a PostgreSQL.

## Estado y limitaciones

El radar consulta releases públicas de GitHub; todavía no recoge ofertas reales ni llama a modelos. El análisis de habilidades está en fase inicial. La consulta externa real es parcial: la fuente SDK MCP apunta a un repositorio antiguo que responde 301 (seguimiento en issue #15). El escáner de secretos es una comprobación heurística por expresiones regulares sobre el árbol de trabajo: no inspecciona historial de Git, binarios ni archivos grandes, y solo informa archivo, línea y regla sin imprimir el valor detectado.

Ver [estado del MVP](docs/STATUS.md), [arquitectura](docs/architecture.md) y [diseño de integraciones](docs/integrations.md).

## Uso general y privacidad

Proyecto diseñado para cualquier desarrollador. Cada instalación tendrá su propio perfil, fuentes, tecnologías y proveedores configurables. No incluir credenciales ni datos personales en Git. Secretos únicamente en variables de entorno del servidor o gestores de secretos; los ejemplos usan valores ficticios. La licencia de distribución está pendiente de elección.
