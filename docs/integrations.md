# Integraciones opcionales

Developer Intelligence funciona sin OpenCode ni Obsidian. Cada instalación configura sus adaptadores localmente. No se clonan repositorios privados ni se incluyen vaults personales.

## OpenCode / myopencode
Adaptador de métricas de solo lectura inicialmente. Contrato versionado: taskId, model, durationMs, inputTokens, outputTokens, costUsd (opcionales si no disponibles), status. No importar prompts, secretos ni rutas privadas. Verificar el formato real de myopencode antes de implementar el adaptador. La ejecución de ejercicios será una capacidad separada, desactivada por defecto, con aprobación humana y sin permisos de merge.

## Obsidian
Exportar Markdown a un directorio elegido por el usuario, con rutas relativas seguras, escritura idempotente y sin sobrescribir notas ajenas. La plantilla de templates/vault es genérica y puede copiarse a un vault nuevo. No se requiere MCP ni plugin para leer Markdown. MCP será una extensión opcional.

## Flujo
Radar → relevancia laboral → brecha de habilidades → ejercicio opcional → informe Markdown → métricas. Cada paso debe poder funcionar de forma independiente.
