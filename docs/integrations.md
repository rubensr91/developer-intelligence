# Integraciones opcionales

Developer Intelligence funciona sin OpenCode ni Obsidian. Cada instalación configura sus adaptadores localmente. No se clonan repositorios privados ni se incluyen vaults personales.

## OpenCode / myopencode
Adaptador de métricas de solo lectura inicialmente. Contrato versionado: taskId, model, durationMs, inputTokens, outputTokens, costUsd (opcionales si no disponibles), status. No importar prompts, secretos ni rutas privadas. Verificar el formato real de myopencode antes de implementar el adaptador. La ejecución de ejercicios será una capacidad separada, desactivada por defecto, con aprobación humana y sin permisos de merge.

## Obsidian
Exportar Markdown a un directorio elegido por el usuario, con rutas relativas seguras, escritura idempotente y sin sobrescribir notas ajenas. La plantilla de templates/vault es genérica y puede copiarse a un vault nuevo. No se requiere MCP ni plugin para leer Markdown. MCP será una extensión opcional.

## Flujo
Radar → relevancia laboral → brecha de habilidades → ejercicio opcional → informe Markdown → métricas. Cada paso debe poder funcionar de forma independiente.

## Fuentes del radar
El radar usa solo fuentes oficiales del catálogo del servidor: releases de GitHub del proyecto y RSS oficiales de Python y Cloudflare. No se admiten URLs de cliente ni credenciales. `RADAR_SOURCES` permite seleccionar IDs del catálogo o `none`. La disponibilidad pública de estos contenidos no implica licencia de redistribución ni se infiere licencia alguna; la licencia de distribución del proyecto sigue pendiente de elección.

## Ofertas (Lever Postings API)
Primer adaptador de ofertas permitidas, basado en [Lever Postings API](https://github.com/lever/postings-api) y en la decisión de la issue #5: solo `GET` sin credenciales a los hosts oficiales `api.lever.co` (`global`) o `api.eu.lever.co` (`eu`) para sitios configurados explícitamente. Por defecto está desactivado: sin `JOBS_LEVER_SOURCES` (o con `none`) `/api/jobs` responde `not-configured` sin red externa ni consultas a PostgreSQL. No se admiten URLs arbitrarias de cliente, scraping HTML, credenciales ni `POST`/candidaturas.

Guía de habilitación y aprobación de fuentes:
1. El operador de la instalación identifica el tablero Lever (`site`) y la región (`global` o `eu`) y verifica que el uso de esos postings está autorizado para esta instalación. No se asume una licencia general de redistribución por el hecho de que la API sea pública.
2. Solo se añade a `JOBS_LEVER_SOURCES` el sitio aprobado, con formato `site@global` o `site@eu` (minúsculas, identificador `[a-z0-9-]`, máximo 5 entradas, sin duplicados). `site` y región se validan al arrancar; una entrada inválida falla la configuración. No usar tableros reales de ejemplo ni escribir datos reales en el repositorio; `.env.example` solo muestra identificadores ficticios.
3. Reiniciar la API y comprobar que `/api/jobs` devuelve `status` `ok`/`partial`/`unavailable`; con PostgreSQL configurado se aplica antes la migración `003_job_metadata` (`pnpm --filter @di/api db:migrate`).
4. Exportar únicamente los campos mínimos publicados: `id`, `title`, `url` oficial, `source` (`lever:site@region`), `country` y `workplaceType` si están publicados, `salary` estructurado con moneda/periodo (si `min > max` se descarta sin invertir ni inferir rango) y `requirements` de las secciones explícitamente autorizadas (`Requirements`, `Qualifications`, `Requisitos`). Se descartan HTML crudo, descripciones completas, autores, contacto, `applyUrl`, campos desconocidos y ausencias; no se infiere país, modalidad ni salario. `remote` no incluye híbrido y la instancia EU no demuestra ubicación.
5. Los filtros válidos son `source`, `q`, `country`, `region=EU` (lista documentada de 27 códigos UE sobre `country` publicado), `workplaceType` y `limit`; entradas inválidas responden HTTP 400. La caché es solo de la colección base, nunca por consulta arbitraria.

Límites: timeout 8 s, `redirect: 'error'`, máximo 3 páginas de 100 por fuente (300 ofertas), 1 MiB por respuesta y 3 MiB por fuente; se validan identificadores, hosts, rutas y enlaces oficiales `hostedUrl` HTTPS. Las pruebas de fuente son autorizadas solo con payloads sintéticos, sin tableros reales ni datos personales, y usan PostgreSQL real solo para persistencia, sin tráfico externo en CI. La UI de ofertas quedó completada en #8; este adaptador es backend.

## Modelos IA (#7)

Adaptadores de servidor intercambiables `ModelProvider` (`countInput`, `generate`) en `apps/api/src/ai/providers.ts` con endpoints fijos, sin redirecciones, 30 s de timeout, máximo 256 KiB por cuerpo y errores genéricos sin payloads. Contratos consultados: [OpenAI Responses create](https://developers.openai.com/api/reference/resources/responses/methods/create), [OpenAI conteo de tokens](https://developers.openai.com/api/reference/resources/responses/subresources/input_tokens/methods/count), [Anthropic salidas estructuradas](https://platform.claude.com/docs/en/build-with-claude/structured-outputs), [Anthropic count tokens](https://platform.claude.com/docs/en/build-with-claude/token-counting) y [Anthropic Messages](https://platform.claude.com/docs/en/api/messages/create). Verificar soporte del modelo y tarifas actuales antes de activar; no se supone que una suscripción de chat cubra la API.

Solo CLI explícita `pnpm ai:radar --execute`, desactivada por defecto. No hay llamadas desde navegador ni scheduler ni almacenamiento de resultados o perfil. Fuentes aprobadas explícitamente por instalación, hasta cinco metadatos de radar, sin enlaces ni perfil en el input. Salida de JSON schema y validación de IDs, campos y límites locales; referencias y enlaces se añaden desde datos originales después de validar. El módulo `service.ts` gestiona preflight de tokens y reserva monetaria, reconcilia uso observado con precio configurado y falla cerrado con coste desconocido si falta telemetría o hay una escritura de caché inesperada; sin reintentos. El coste estimado a tarifa estándar es distinto de factura y la reserva no garantiza evitar sobrecostes reales, así que configurar además límites del proveedor. Contador por ejecución, no acumulado entre procesos. Las evaluaciones sintéticas no miden calidad semántica del modelo; una prueba real requiere consentimiento del operador y su presupuesto.
