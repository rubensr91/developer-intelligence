# Diagnóstico local de DI (#143)

DI tiene un doctor independiente de las dependencias del monorepo. La finalidad es observar el fallo de la propia instalación, no inspeccionar el equipo ni ejecutar agentes. Desde el checkout:

```bash
node .github/scripts/di-doctor.mjs --help
node .github/scripts/di-doctor.mjs check --execute
```

Sin `--execute` solo se muestra vista previa/ayuda; `check` lee el manifiesto/lockfile y presencia de dependencias del workspace (sin importar módulos), Node, versión instalada de pnpm registrada por `node_modules/.modules.yaml` y SHA/estado de cambios rastreados en Git cuando está disponible. `lock: different` o `missing` significa ejecutar `pnpm install --frozen-lockfile` según el flujo normal; no se instala automáticamente, y `match` no certifica integridad de todos los paquetes. No se ejecuta el gestor para evitar descargas implícitas. No se enumeran variables de entorno ni se abren archivos privados de configuración, solo se indican tres indicadores de presencia. La API dev usa `node --import tsx`, que evita IPC adicional de la CLI tsx.

Consulta únicamente HTTP directo a los puertos loopback fijos 3000/4200, sin redirecciones, cookies, credenciales ni URL configurable: API health, web por título esperado y health proxy. `not-listening`, `timeout`, `access-denied`, `authentication-required` y respuestas inesperadas son observaciones, no diagnóstico concluyente del proceso propietario; una respuesta 200 de la web no certifica funcionalidad completa. No se lee el contenido de otros servicios, no se invoca radar/empleo/modelos ni se sigue enlace externo. Cada respuesta se limita a tiempo/tamaño acotado y se descarta después de obtener el código. `healthy` no garantiza que el código en ejecución coincida con el SHA del checkout.

## Registro local opt-in de arranque propio

La ejecución ordinaria de `pnpm dev:api`/`pnpm dev:web` no escribe registros nuevos automáticamente. Para registrar un intento bajo supervisión, cerrar **solo** las instancias DI propias si están en ejecución (no matar otros procesos) y preparar el directorio privado POSIX fuera del checkout:

```bash
mkdir -p "$HOME/.local/state/di-diagnostics"
chmod 700 "$HOME/.local/state/di-diagnostics"
D=$(realpath "$HOME/.local/state/di-diagnostics")
# Terminal 1:
node .github/scripts/di-doctor.mjs run --service api --state-dir "$D" --execute
# Terminal 2 (definir D de nuevo):
node .github/scripts/di-doctor.mjs run --service web --state-dir "$D" --execute
```

El launcher ejecuta únicamente los dos puntos de entrada fijos de DI, usando el Node actual y dependencias ya instaladas. Si falta un prerrequisito, registra `blocked`; no instala, actualiza ni ejecuta comandos de terceros. Salida estándar/error sigue visible en la terminal del operador. En disco solo se conserva el último intento por servicio, con SHA de checkout, ID, fechas, etapa, salida/señal y recuentos de categorías de error conocidas; no se guarda ninguna línea bruta, fragmento, secreto, ruta, host, argumento o dato de otra app. Las categorías son heurísticas, no causa raíz garantizada. Máximo 10 000 líneas clasificadas, línea parcial acotada, snapshot atómico de tamaño limitado (sin historial ilimitado), directorio 0700, archivos 0600, no seguir symlinks, lock por servicio, un propietario local. Se rechazan archivos inesperados; configuraciones desconocidas se marcan no disponibles. Si falla el guardado durante ejecución, se pide detener únicamente el grupo del proceso propio, no otros procesos. No es barrera frente a otro proceso del mismo UID.

Consulta desde una tercera terminal:

```bash
node .github/scripts/di-doctor.mjs check --state-dir "$D" --execute
```

`observed` indica el último snapshot de menos de dos minutos; `historical` no prueba estado actual (la salud loopback es independiente). Ctrl+C solicita detener el proceso propio y registra salida; si hay crash y lock huérfano, verificar primero que no hay otro supervisor antes de retirar solo ese lock. Eliminar únicamente archivos de diagnóstico cuando los supervisores estén detenidos; ningún borrado de otras aplicaciones. No instalar servicios ni reinicios automáticos desde git pull.

La futura entrega #144 añadirá intercambio de proyecciones cerradas por el buzón privado, con activación explícita independiente de OpenCode. Esta entrega no transmite información a Dot, no habilita ejecución remota y no afirma que el fallo del PC haya sido diagnosticado o solucionado. Un fallo observado puede orientar una PR, pero la verificación posterior debe comprobar estado real y versión de instalación.
