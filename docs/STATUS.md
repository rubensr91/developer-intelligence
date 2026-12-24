# Estado del MVP — 2026-12-24

Fuente de tareas: GitHub Issues. Todo lo siguiente está en PR #1 contra develop, no fusionado.

## Implementado
- Monorepo pnpm, Angular 21, NestJS, dashboard y health endpoint.
- Compose PostgreSQL (sin conexión API), CI, reglas AGENTS y exclusiones de secretos.
- Plantilla Vault y contratos preliminares de integraciones opcionales.
- Radar: consulta en vivo de releases públicas de Angular, TypeScript, MCP y OpenAI SDK; deduplicación, timeout, caché temporal, estados de fallo y pruebas simuladas. Dashboard muestra enlaces.

## Validación
- CI run 51573232400: éxito para c2ea06a (anterior al radar).
- Radar y dashboard nuevos: pendiente CI; consulta real externa no verificada.

## Pendiente
- #2 lockfile, lint y smoke reproducible.
- #3 persistencia y migraciones.
- #4 radar: fuentes configurables, más fuentes, persistencia, relevancia y verificación real.
- #5 ofertas reales; #6 perfil y análisis de brechas; #7 proveedores IA y costes; #8 dashboard completo; #9 exportación segura; #10 scheduler; #11 seguridad; #12 onboarding; #13 adaptador OpenCode; #14 MCP.
- Licencia por elegir. No desplegar públicamente sin controles de acceso.

## Decisiones
MVP autohospedable, sin credenciales en Git, fuentes iniciales fijas sin claves; no se presenta ausencia de datos como éxito si fallan todas las fuentes. Actualizar este documento con cada PR, incluyendo pruebas y limitaciones.
