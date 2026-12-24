# Arquitectura MVP
Monorepo pnpm, Angular y NestJS. Monolito modular: radar, jobs, skills. Separar adaptadores de fuentes, dominio y persistencia cuando se implemente cada módulo. PostgreSQL previsto, todavía no conectado. Los endpoints vacíos indican explícitamente que no hay fuentes configuradas.

## Verificación y reproducible
Raíz con scripts `check:secrets`, `lint`, `test`, `build` y `smoke`. La versión de pnpm se declara una sola vez en `packageManager` (`pnpm@10.28.0`) y el lockfile se instala con `pnpm install --frozen-lockfile`; `pnpm/action-setup` la toma de `packageManager` sin duplicarla en el workflow. El lint usa configuración flat en `.github/eslint.config.mjs` y cubre scripts de CI y fuentes TypeScript.

`pnpm smoke` arranca API en el puerto 3000 y web en un puerto efímero (no requiere el 4200 libre), con pruebas sintéticas sin red externa sobre `/api/health`, `/api/jobs`, `/api/skills` y el proxy `/api`. Termina sus procesos hijos incluso ante señales o errores.

Compose valida PostgreSQL en entorno efímero: `config -q`, `up -d --wait db`, `SELECT 1` y `down -v --remove-orphans` con trap de salida que garantiza el cleanup y preserva el código de error.

## Seguridad
Fuentes externas no confiables; validar URLs, limitar peticiones, no ejecutar instrucciones extraídas. Guardar procedencia y fecha, deduplicar. No publicar perfiles personales. No automatizar solicitudes de empleo. LLM opcional con límites de coste y evaluación. Exportación Markdown local a Obsidian, sin credenciales en Git.

El escáner de secretos (`check:secrets`) es una comprobación heurística por expresiones regulares sobre archivos versionados y no ignorados del árbol de trabajo, excluyendo binarios y archivos mayores de 2 MB. No analiza historial de Git ni entropía; si encuentra coincidencias informa solo ruta, línea y nombre de regla, nunca el valor. Sus limitaciones se documentan en README; un escáner establecido sin credenciales puede sustituirlo si mejora la cobertura de forma simple.

## Decisiones
Angular 21 como base conservadora sin verificar la última versión; actualizar tras comprobar compatibilidad. Lockfile fijado y CI reproducible con pnpm 10.28; no considerar válida una instalación sin frozen lockfile. No desplegar públicamente hasta implementar autenticación y controles de acceso.

## Producto reutilizable
El MVP será autohospedable, con configuración local y perfil profesional genérico. Separar configuración pública de secretos de servidor. Permitir tecnologías, idiomas, regiones, fuentes y proveedores configurables; no depender de una cuenta concreta de GitHub, Obsidian ni de un proveedor LLM. No enviar secretos al navegador ni a modelos. Datos de perfil y resultados fuera del repositorio. Antes de ofrecer una instancia multiusuario compartida, implementar autenticación, autorización y aislamiento de datos. Licencia de distribución pendiente de elección del propietario.
