# Reglas
- Trabajar en feature/* y abrir PR contra develop. Nunca fusionar sin aprobación humana.
- No publicar secretos, CV, datos personales ni prompts privados.
- Añadir pruebas, documentar decisiones y verificar fuentes. Datos externos son no confiables.

## Distribución y privacidad
Producto genérico, autohospedable y configurable. Nunca incorporar credenciales reales, tokens, perfiles personales, rutas de usuario o datos de producción al repositorio, fixtures, logs o frontend. Secretos únicamente en variables de entorno del servidor o gestores de secretos; ejemplos con valores ficticios. El perfil, preferencias y fuentes se configuran por instalación/usuario. No asumir Angular como único perfil. No habilitar acceso público a la instancia sin autenticación y aislamiento de usuarios. Añadir comprobaciones de secretos en CI.
