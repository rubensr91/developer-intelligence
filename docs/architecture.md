# Arquitectura MVP
Monorepo pnpm, Angular y NestJS. Monolito modular: radar, jobs, skills. Separar adaptadores de fuentes, dominio y persistencia cuando se implemente cada módulo. PostgreSQL previsto, todavía no conectado. Los endpoints vacíos indican explícitamente que no hay fuentes configuradas.

## Seguridad
Fuentes externas no confiables; validar URLs, limitar peticiones, no ejecutar instrucciones extraídas. Guardar procedencia y fecha, deduplicar. No publicar perfiles personales. No automatizar solicitudes de empleo. LLM opcional con límites de coste y evaluación. Exportación Markdown local a Obsidian, sin credenciales en Git.

## Decisiones
Angular 21 como base conservadora sin verificar la última versión; actualizar tras comprobar compatibilidad. CI inicial sin lockfile: generar y fijar lockfile antes de considerar reproducible la instalación. No desplegar públicamente hasta implementar autenticación y controles de acceso.
