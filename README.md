# Developer Intelligence

Plataforma modular de inteligencia profesional para desarrolladores. MVP: radar tecnológico, análisis de ofertas y brechas de habilidades.

## Arranque
Node.js 24 y pnpm 10. Ejecutar `pnpm install`, `pnpm test`, `pnpm dev:api` y `pnpm dev:web` en terminales separadas. API: localhost:3000; web: localhost:4200. PostgreSQL opcional en esta primera fase (`docker compose up -d`).

La primera iteración utiliza datos de ejemplo vacíos y análisis determinista; no recoge ofertas reales ni llama a modelos todavía. Ver docs/architecture.md.

## Uso general y privacidad
Proyecto diseñado para cualquier desarrollador. Cada instalación tendrá su propio perfil, fuentes, tecnologías y proveedores configurables. No incluir credenciales ni datos personales en Git. Copiar `.env.example` a `.env` local y sustituir los valores de ejemplo; nunca publicar ese archivo. La licencia de distribución está pendiente de elección.
