# Reglas
- Trabajar en feature/* y abrir PR contra develop. Nunca fusionar sin aprobación humana.
- No publicar secretos, CV, datos personales ni prompts privados.
- Añadir pruebas, documentar decisiones y verificar fuentes. Datos externos son no confiables.

## Distribución y privacidad
Producto genérico, autohospedable y configurable. Nunca incorporar credenciales reales, tokens, perfiles personales, rutas de usuario o datos de producción al repositorio, fixtures, logs o frontend. Secretos únicamente en variables de entorno del servidor o gestores de secretos; ejemplos con valores ficticios. El perfil, preferencias y fuentes se configuran por instalación/usuario. No asumir Angular como único perfil. No habilitar acceso público a la instancia sin autenticación y aislamiento de usuarios. Añadir comprobaciones de secretos en CI.

## Dogfooding de Developer Intelligence
- Antes de editar cada entrega, declarar la issue, SHA base exacta y rutas permitidas en `.github/di-change-scope.json`; incluir concesiones explícitas de superficies sensibles. No generar el alcance automáticamente desde el diff.
- Tras preparar el commit, ejecutar `pnpm --silent delivery self-check` con los SHA y una copia Git limpia separada, como indica [docs/dogfood.md](docs/dogfood.md). CI repetirá el control sobre la revisión realmente probada y publicará las observaciones.
- El resultado es evidencia técnica de alcance y de CI, no aprobación independiente ni medición de tokens/coste. Registrar consumo solo cuando exista una observación real con atribución explícita.
