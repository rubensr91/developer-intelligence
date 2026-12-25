# Onboarding portable (MVP)

Developer Intelligence no requiere un IDE concreto, ni OpenCode/myopencode, ni una cuenta en proveedor de IA, ni base de datos u Obsidian. La UI está construida en Angular, pero no presupone que el operador sea desarrollador Angular. El motor de inteligencia y sus preferencias se configuran por instalación sin modificar el código. Los adaptadores de métricas de IDE/agentes se diseñan separadamente (#13 y #14): contrato versionado de tareas, duración, modelo, tokens y coste conocido/desconocido; OpenCode es el primer adaptador opcional, no el contrato del núcleo. No implica compatibilidad ya implementada con otros IDEs.

## Instalación inicial segura (Linux/macOS)

En un checkout privado:

```bash
pnpm install --frozen-lockfile
mkdir -p -m 700 "$HOME/.config/developer-intelligence"
install -m 600 templates/config/developer-intelligence.example.json "$HOME/.config/developer-intelligence/config.local.json"
# Opcional: crear perfil vacío, editarlo con habilidades declaradas propias
install -m 600 templates/config/profile.example.json "$HOME/.config/developer-intelligence/profile.local.json"
export DI_CONFIG_PATH="$(realpath "$HOME/.config/developer-intelligence/config.local.json")"
export SKILLS_PROFILE_PATH="$(realpath "$HOME/.config/developer-intelligence/profile.local.json")"
pnpm setup:check
pnpm dev:api
```

En otra terminal, `pnpm dev:web`; abrir `http://127.0.0.1:4200`. La plantilla no activa fuentes ni modelos y no preselecciona regiones: es seguro comprobar arranque y navegación sin red externa de aplicación. No copia ni sobrescribe archivos automáticamente; los comandos de copia son para instalación inicial, no repetir sobre una configuración ya editada. Usa Node 22.22.3+ de la rama 22, 24.15.0+ de la rama 24 o 26.x (rango en `package.json`) y pnpm 10.28.0 (`packageManager`). No hace falta sustituir tu Node del sistema si ya está dentro del rango; comprueba `node -v` y `pnpm -v`. Fuera del rango, elige una versión compatible con tu gestor de versiones y vuelve a instalar congelado. Sin `SKILLS_PROFILE_PATH` no se calcula brecha personal; un perfil vacío es explícito. Para acceso autenticado seguir [seguridad](security.md). El sistema es monousuario; no compartir instancias ni recursos de perfil.

## Archivo de configuración no secreto, versión 1

Ejemplo sintético sin nombres ni datos de producción:

```json
{
  "version": 1,
  "preferences": {
    "role": "backend",
    "technologies": ["Go", "PostgreSQL"],
    "languages": ["en", "pt"],
    "regions": ["DE", "EU", "US"]
  },
  "radarSources": [],
  "leverSources": [],
  "reportSources": [],
  "ai": { "provider": "none" }
}
```

- `preferences.role`: general, frontend, backend, full-stack, mobile, data, platform, devops, qa, security u other. Es un objetivo de aprendizaje, no un cargo o dato personal obligatorio.
- `technologies` hasta 20 etiquetas de interés (máximo 40 caracteres, letras/números y puntuación técnica simple) para mostrar en objetivos y sugerir términos de búsqueda del radar. No se suponen habilidades poseídas, no limitan el catálogo ni se envían a proveedores.
- `languages` hasta 10 códigos de idioma de dos letras reconocidos; se muestran como preferencias profesionales. No filtran ofertas ni cambian el idioma de la SPA porque no hay metadatos de idioma fiables en el contrato de ofertas actual.
- `regions` hasta 20 códigos de país de dos letras reconocidos y EU (Unión Europea). Se ofrecen dinámicamente en filtros independientes de Job Intelligence y Skill Gap; selección efectiva de país o región UE, sin inferir ubicación. “Todas” no limita por región. `[]` deja solo “Todas”. Por compatibilidad, si se omite el campo quedan ES y EU.
- Perfil de habilidades real: archivo separado no público mediante `SKILLS_PROFILE_PATH`, con solo `{"skills":[]}` y habilidades de la taxonomía admitida. No incluir CV, información de contacto, nombres, empresa ni secretos en estos archivos. La taxonomía de detección es acotada; cualquier tecnología de interés puede declararse sin afirmar que el sistema la detecta en requisitos publicados.
- `radarSources` permite seleccionar IDs de fuentes del catálogo oficial de servidor. Es una lista cerrada por seguridad, no se aceptan URLs arbitrarias. `leverSources` admite hasta cinco sitios `site@global`/`site@eu` **solo si se ha autorizado su uso**. Ambos por defecto `[]` al usar archivo, de modo que no hay consultas hasta activarlos. `reportSources` es un catálogo independiente explícitamente autorizado para consultas periódicas. No activa el scheduler; hacen falta sus variables de habilitación, horario y ruta privada.
- `ai.provider` es none, openai o anthropic. Si se habilita, puede declarar `model`, `sources` (IDs expresamente autorizados), `maxInputTokens` (entero 256–100000), `maxOutputTokens` (128–8192), `maxCostUsd` (cadena decimal positiva ≤10), `inputUsdPerMillion` y `outputUsdPerMillion` (cadenas decimales positivas ≤1000, tarifas vigentes comprobadas por el operador; hasta seis decimales). Los campos pueden completarse mediante variables de entorno. La clave API nunca forma parte del JSON. El fichero no permite definir endpoints, herramientas, prompts ni secretos. La generación real sigue requiriendo `pnpm ai:radar --execute` y aprobación de fuente/presupuesto. No confundir tener un modelo seleccionado con ejecutar una generación.

El esquema es cerrado y versionado; campos desconocidos, versión incorrecta, IDs inválidos, duplicados y tipos incorrectos se rechazan. Ruta absoluta real fuera del checkout, archivo regular local de máximo 32 KiB, sin symlinks, propietario del proceso y permisos privados POSIX (600 o lectura exclusiva). Se carga una vez por arranque/comando. Configurar y reiniciar para cambiar preferencias.

### Precedencia y separación de datos

1. Sin `DI_CONFIG_PATH`, se conserva el comportamiento histórico por entorno (proveedor IA y ofertas desactivados por defecto; radar con catálogo completo salvo `RADAR_SOURCES=none`).
2. Con archivo, sus campos se traducen a valores predeterminados no secretos para `RADAR_SOURCES`, `JOBS_LEVER_SOURCES`, `JOBS_PUBLIC_SOURCES` (campo opcional `jobSources`), `REPORT_RADAR_SOURCES`, `AI_PROVIDER`, `AI_MODEL`, `AI_RADAR_SOURCES`, límites y tarifas AI.
3. Variables de entorno explícitas prevalecen campo a campo. Usar `none` para deshabilitar fuentes; una variable de radar vacía con archivo es inválida para no activar todo por accidente. No se fusionan listas parcialmente. Las preferencias de UI vienen únicamente del JSON. Las claves, credenciales de DB/auth y rutas privadas (`SKILLS_PROFILE_PATH`, `OBSIDIAN_VAULT_PATH`, `REPORT_STATE_DIR`) siguen siendo variables de servidor exclusivas; no se aceptan como campos del JSON ni se exponen al navegador. No guardar datos o secretos reales en Git.

`GET /api/config` bajo el guard global de #11 (no-store, mismo origen, autenticado si single-user) devuelve exclusivamente versión, preferencias de UI e IDs de radar activos; ni configuración privada completa, modelo, clave, ruta, salario, CV, perfil de habilidades, ni sitios Lever. El dashboard espera configuración tras comprobar acceso; muestra aviso y opciones por defecto ante errores de configuración distintos de 401/403/429 (estos mantienen acceso restringido). El servidor valida toda consulta; no se concede autorización en el frontend.

## Diagnóstico sin red: `pnpm setup:check`

Comprueba versión/estructura/archivo, fuentes, seguridad, perfil local, configuración DB, proveedor/modelo/coste, vault y scheduler. Devuelve JSON con componentes ready/disabled/invalid, contadores y modo de seguridad, nunca valores de credenciales, rutas ni contenido del perfil. Código 1 si alguna configuración es inválida, 0 si las configuradas son sintácticamente válidas. Componentes opcionales disabled no bloquean. No conecta a DB, origen de noticias, Lever o proveedores, ni crea/edita archivos; ready significa **configuración y archivos locales validados**, no credenciales realmente aceptadas, servidor externo disponible, licencia de redistribución, permisos de fuente validados ni piloto efectuado. Para Obsidian/scheduler comprueba la raíz existente y canónica; escritura real se prueba con sus comandos explícitos y filesystem compatible.

Más detalles: [README](../README.md), [integraciones](integrations.md), [seguridad](security.md).

Fuentes públicas de ofertas opt-in: [catálogo, condiciones y cobertura](job-sources.md). Mantén `jobSources: []` hasta aprobar fuentes y términos.
