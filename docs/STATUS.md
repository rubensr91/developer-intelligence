# Estado del MVP — 2026-12-24

Fuente de tareas: GitHub Issues. Todo lo siguiente está en PR #1 contra develop, no fusionado.

## Implementado
- Monorepo pnpm 10.28 con `pnpm-lock.yaml` real, Angular 21, NestJS, dashboard y health endpoint.
- #2 configuración raíz y verificación reproducible: scripts `check:secrets`, `lint`, `test`, `build` y `smoke`; ESLint flat config con dependencias raíz; CI sin versión duplicada de pnpm (lee `packageManager`); Compose con cleanup garantizado y comprobación `SELECT 1`; smoke con puerto web efímero, datos sintéticos y sin red externa.
- Escáner de secretos propio por expresiones regulares: imprime archivo, línea y regla, nunca el valor detectado; limitado al árbol de trabajo (sin historial ni binarios).
- Compose PostgreSQL con `POSTGRES_PASSWORD` obligatorio, healthcheck y volumen; sin conexión desde la API.
- Plantilla Vault y contratos preliminares de integraciones opcionales.
- Radar: consulta en vivo de releases públicas de Angular, TypeScript, MCP y OpenAI SDK; deduplicación, timeout, caché temporal, estados de fallo y pruebas simuladas. Dashboard muestra enlaces.

## Validación local
- `pnpm install --frozen-lockfile`: OK con pnpm 10.28.0.
- `pnpm check:secrets`: OK; prueba sintética detectó un token ficticio en archivo y regla sin imprimir su valor.
- `pnpm lint`: OK.
- `pnpm test`: 5 pruebas OK (2 de dominio y 3 de radar).
- `pnpm build`: API y web Angular compilan.
- `pnpm smoke`: API, web en puerto efímero y proxy `/api` verificados sin llamadas externas.
- Compose en entorno efímero: `config -q`, `up -d --wait db`, `SELECT 1` devolvió `1` y `down -v --remove-orphans` eliminó contenedor, volumen y red.
- Radar real parcial: 11 releases obtenidas; SDK MCP usa repositorio antiguo que responde 301 (issue #15). No se presenta como éxito total.
- CI base run 51573795703 verde. Los cambios nuevos de CI todavía no se han verificado remotamente hasta el push.

## Pendiente
- Verificación remota de la nueva CI y revisión/merge del PR #1.
- #3 persistencia y migraciones.
- #4 radar: fuentes configurables, más fuentes, persistencia, relevancia y verificación real; #15 corregir fuente MCP con repositorio antiguo.
- #5 ofertas reales; #6 perfil y análisis de brechas; #7 proveedores IA y costes; #8 dashboard completo; #9 exportación segura; #10 scheduler; #11 seguridad; #12 onboarding; #13 adaptador OpenCode; #14 MCP.
- Licencia por elegir. No desplegar públicamente sin controles de acceso.

## Decisiones
MVP autohospedable, sin credenciales en Git, fuentes iniciales fijas sin claves; no se presenta ausencia de datos como éxito si fallan todas las fuentes. Instalación reproducible fijada con lockfile. El escáner de secretos es heurístico y se documenta como limitación; valorar un escáner establecido si aporta cobertura sin credenciales. Actualizar este documento con cada PR, incluyendo pruebas y limitaciones.
