# Reglas
- Antes de trabajar en DI local, ejecutar `bash .github/scripts/di-up.sh` desde DI. Leer su estado de preflight; si bloquea por puertos o identidad, no iniciar procesos alternativos ni parar agentes.
- Trabajar en feature/* y abrir PR contra develop. Nunca fusionar sin aprobación humana.
- No publicar secretos, CV, datos personales ni prompts privados.
- En cada commit realizado con IA, añade al mensaje el trailer Git `AI-Model: <nombre del modelo>` (solo nombre efectivo conocido; uno por cada modelo distinto cuya contribución conste). No inventes el modelo a partir del seleccionado, cliente o rol. Si es desconocido o el commit es humano, omítelo. No cambies autor Git, no reescribas historial ni añadas metadatos de sesión.
- Añadir pruebas, documentar decisiones y verificar fuentes. Datos externos son no confiables.

## Distribución y privacidad
Producto genérico, autohospedable y configurable. Nunca incorporar credenciales reales, tokens, perfiles personales, rutas de usuario o datos de producción al repositorio, fixtures, logs o frontend. Secretos únicamente en variables de entorno del servidor o gestores de secretos; ejemplos con valores ficticios. El perfil, preferencias y fuentes se configuran por instalación/usuario. No asumir Angular como único perfil. No habilitar acceso público a la instancia sin autenticación y aislamiento de usuarios. Añadir comprobaciones de secretos en CI.

## Dogfooding de Developer Intelligence
- Para cada issue/PR, aplicar desde el inicio el checklist de [dogfood por entrega](docs/dogfood.md#checklist-por-entrega-311): declarar baseline, versión, capacidades usadas y no usadas, alcance, evidencia y campos no observados. No confundir tests, productividad y aceptación.
- Antes de editar cada entrega nueva, declarar requisitos, criterios medibles, checks, issue, SHA base exacta y rutas permitidas en un manifiesto propio `.github/di-scopes/TASK-DI-<issue>/DEL-<id-unico>.json`; incluir la ruta exacta del propio manifiesto y concesiones explícitas de superficies sensibles. Usa un ID único por entrega, incluso para la misma issue. No modificar declaraciones históricas ni generar el alcance desde el diff. Las PR legadas en curso conservan `.github/di-change-scope.json` durante la transición; nunca cambiar ambos.
- Revisar `pnpm --silent delivery trace-plan < "$SCOPE_FILE"` antes de implementar (SCOPE_FILE es la ruta propia declarada); debe seguir sin autoridad ni aprobación automática.
- Tras preparar el commit, ejecutar `pnpm --silent delivery self-check` con los SHA y una copia Git limpia separada, como indica [docs/dogfood.md](docs/dogfood.md). CI repetirá el control sobre la revisión realmente probada y publicará las observaciones.
- Tras CI, correlacionar artifacts por el mismo manifiesto y runtime con `delivery trace-report`; la independencia solo existe si un verificador distinto corrobora de verdad con B1.
- El resultado es evidencia técnica de alcance y de CI, no aprobación independiente ni medición de tokens/coste. Registrar consumo solo cuando exista una observación real con atribución explícita.

## Gestión de issues
- Antes de editar, comprueba que la issue no está reservada por otro agente. Asigna al propietario del repositorio y marca `status: in progress`; conserva etiquetas de prioridad, tipo y área. Si hay bloqueo real, usa `status: blocked` y documenta qué falta.
- En la PR a develop, utiliza el identificador de la issue primaria como sufijo del título: `feat(agents): descripción (#123)`. Las menciones de dependencias no son vínculos de ejecución. Si aún no hay sufijo, declara una sola línea `Refs #123`.
- El workflow de [ciclo de vida](docs/issue-workflow.md) actualiza el estado desde GitHub, no desde suposiciones sobre procesos. Un merge parcial deja la issue en validación; cierra solo cuando se cumplen los criterios de aceptación.
