# Arquitectura MVP
Monorepo pnpm, Angular y NestJS. Monolito modular: radar, jobs, skills. Separar adaptadores de fuentes, dominio y persistencia cuando se implemente cada módulo. PostgreSQL previsto, todavía no conectado. Los endpoints vacíos indican explícitamente que no hay fuentes configuradas.

## Seguridad
Fuentes externas no confiables; validar URLs, limitar peticiones, no ejecutar instrucciones extraídas. Guardar procedencia y fecha, deduplicar. No publicar perfiles personales. No automatizar solicitudes de empleo. LLM opcional con límites de coste y evaluación. Exportación Markdown local a Obsidian, sin credenciales en Git.

## Decisiones
Angular 21 como base conservadora sin verificar la última versión; actualizar tras comprobar compatibilidad. CI inicial sin lockfile: generar y fijar lockfile antes de considerar reproducible la instalación. No desplegar públicamente hasta implementar autenticación y controles de acceso.

## Producto reutilizable
El MVP será autohospedable, con configuración local y perfil profesional genérico. Separar configuración pública de secretos de servidor. Permitir tecnologías, idiomas, regiones, fuentes y proveedores configurables; no depender de una cuenta concreta de GitHub, Obsidian ni de un proveedor LLM. No enviar secretos al navegador ni a modelos. Datos de perfil y resultados fuera del repositorio. Antes de ofrecer una instancia multiusuario compartida, implementar autenticación, autorización y aislamiento de datos. Licencia de distribución pendiente de elección del propietario.
