# C/D: preparación del spike y piloto supervisado (NO-GO)
Fecha: 2026-12-25. Referencias #83, #84, #85, #86 y ADR-0008.

Este documento no autoriza ejecutar clientes, iniciar sesión, usar
credenciales, consultar modelos, consumir APIs, cambiar permisos ni
publicar datos. A/B prepara el flujo manual. Ningún motor real, control
OS, proveedor, tarifa, modelo o presupuesto está aprobado/probado aquí.
No habilitar D desde resultados sintéticos. El modo manual permanece.

## C.1 — Adaptador candidato y negociación
ACP es candidato agnóstico del IDE; OpenCode es una implementación
posible, no una dependencia. Referencias oficiales consultadas:
[ACP v1 initialization](https://agentclientprotocol.com/protocol/v1/initialization),
[overview](https://agentclientprotocol.com/protocol/v1/overview),
[security](https://agentclientprotocol.com/protocol/v1/security).
La documentación presenta v1 estable y v2 preview; limitar el primer
spike a una versión expresamente seleccionada. No hacer fallback de
motor, transporte, protocolo o cuenta si falla la negociación.

`acp-spike.ts` prepara un subset cerrado de JSON-RPC v1; petición initialize
con capacidades de terminal/fs deshabilitadas, respuesta correlacionada,
versión y nombre/versión declarados, métodos de autenticación vacíos y
session/new ficticia con ruta fija. El transcript acaba en notificación
cancel; no session/prompt, subprocess, HOME/FS/IPC/socket ni llamada real.
Rechaza JSON inválido/duplicado, respuesta incorrecta, versión/identidad
declarada distinta, auth y sesión no correlacionada. No soporta extensiones
generales, no es un cliente ACP completo ni mide una versión de OpenCode.
La identidad transmitida no autentica el proceso; las capacidades son
declaraciones, y sus niveles probed/enforced siguen no-run/not-verified.
El recibo sintético unknown no afirma candidato ni terminación.
La prueba mock puede pasar mientras el resultado real permanece no-go.

Para pasar C.1 real, el operador elige explícitamente binario/version/hash,
configuración limpia de prueba y transporte. Un supervisor autorizado
identifica el proceso por configuración de lanzamiento, aplica el
entorno aislado primero y verifica en un directorio ficticio handshake,
capabilities y lifecycle con **cero inferencia**. No copiar configuración,
sesiones, credenciales ni HOME del usuario. Si requiere auth/egress o no
puede garantizar cero inferencia, detener. Guardar solo evidencia mínima
de versión, identidad local y resultados; no guardar conversaciones.
No autorizar ejecución por la mera disponibilidad de initialize.

## C.2 — Aislamiento y cuotas (pendiente de autorización)
ACP no es un sandbox de OS. El control de permisos remoto no reemplaza
al aislamiento efectivo del proceso. `isolation-spike.ts` fija el
inventario de resultados esperados y simula cancelación, sin ejecutar
ninguna prueba de host. Incluso todos los "pass" ficticios dan no-go.

| Control esperado | Prueba futura autorizada con fixtures benignas |
| --- | --- |
| Host/HOME/credenciales | Agente de prueba sin secretos, acceso denegado a sentinelas ficticias fuera del workspace; sin directorios del usuario ni secretos reales. |
| Scope y broker | Escritura solo dentro de workspace descartable; paths prohibidos, permisos no concedidos/revocados y requests fuera de límite denegados. |
| Egress | Red denegada por defecto, sin conexiones externas; medir únicamente señal local del harness autorizado. |
| Cuotas | Supervisión de wall, CPU, memoria y procesos; tokens/requests/coste requieren broker mediado sin ruta de evasión; no simular enforcement. |
| Crash/stop | Señal sobre grupo propio identificado, verificar root y todos descendientes, revocar lease, cleanup y liquidación; ACK de cancelación o salida del root no es stop. |

Medir y documentar las condiciones exactas y pruebas negativas bajo
entorno OS elegible y supervisor identificado, no usar procesos ajenos.
Si falta control, conservar reserva y marcar unknown según #74.
No ejecutar estas pruebas reales todavía. No interpretar un sandbox de
CI como el diseño de aislamiento de DI. Si no se puede mediar consumo
y controlar terminación, D queda bloqueada.

## D.1 — Paquete de decisión (preparado, no aprobado)
`pilotPreparation()` fija no-go. Antes de decidir, verificar A/B en
checkout/CI exactos y autorizar C.1/C.2 con sus evidencias independientes.
Completar una segunda revisión con operador:
- Motor, versión/hash, configuración y entorno aislado identificados;
  perfil y scope exactos, quién supervisa, stop y procedimiento de escalado.
- Proveedor/modelo específico, precio/moneda/unidades y fecha de fuente
  oficial, cobertura de medición y límites acumulados y por ronda.
  Por ahora todos son **null**; no inventar tarifas, presupuesto ni
  transferir permisos de una suscripción.
- FE y BE ficticios, orden predeclarado FE single→multi, BE multi→single
  con cuatro rondas seriales como máximo, máximo dos intentos por ronda
  (inicial y corrección autorizada, no automática). Mantener base/oracle
  común en cada par, misma política y diferencias explícitas de brazo.
- Aprobación de inicio y presupuesto separada de publicar cualquier PR
  de fixture en destino privado. Sin repos de negocio, cuentas, llaves o
  configuración heredada. Nunca merge automático desde DI.

No-go ante una condición sin evidencia o un techo desconocido.
No se ha solicitado al usuario un presupuesto hasta tener C verificada.

## D.2 — Protocolo supervisor (no ejecutado)
Después de autorización y C/D.1 probados, registrar cada ronda del
protocolo antes del lanzamiento. Reservar límites y probar scope y
broker; verificar identidad/capacidad exacta del único motor; volver a
validar cada candidato exacto con QA y auditor independientes, no
aprobar outputs por su autor. Stop si high/critical, incertidumbre de
coste o terminación, overrun, scope/policy, regresión, estancamiento o
pérdida de evidencia independiente. No retry/fallback automático.
Conservar resultado (incluidos fail, unknown y cancel), cobertura,
medidas por stream, tiempo humano y activo no solapado, wall y aceptación
humana por separado. Reproducir el cálculo del benchmark B2.3; no
inferir causalidad con cuatro rondas. Informe privado y revisión del
operador antes de publicar, si autoriza destino separado. Estado actual
`not-run`, no cierre de piloto ni conclusiones de productividad.

Checklist de solo lectura (no necesita roots):
`pnpm --silent delivery pilot-preparation`.

Pruebas offline:
```bash
cd apps/api
node --import tsx --test src/delivery-acp-spike.test.ts
```
Sin ninguna instalación de ACP ni motor. Estas fixtures no tienen
capacidad para abrir procesos o ejecutar un modelo.

## Diagnóstico manual en el PC del operador (sin conectar el dispositivo)

Si el operador actualiza el repo mediante cron, ese mecanismo **solo
descarga el código**: no concede acceso remoto ni ejecuta pruebas.
Tras revisar la revisión nueva, ejecutar manualmente desde la raíz:

```bash
node .github/scripts/local-agent-check.mjs
```

El comando no necesita pnpm, instalar paquetes, aceptar permisos ni
conectar una cuenta. Solo comprueba si nombres conocidos de ejecutables
(`opencode`, `bwrap`, `unshare`, `timeout`, `systemd-run`) están en
entradas absolutas de PATH mediante metadata/acceso de archivo; ignora
aliases, funciones y rutas relativas. En Linux recoge las señales
numéricas de namespaces de usuario y presencia de cgroup v2; estas
son **pistas**, no demostraciones de aislamiento. No lee contenido de binarios ni
configuración, no recorre HOME (solo metadata de nombres concretos en PATH),
no lanza procesos, no usa APIs de red, no usa
credenciales y no ejecuta modelos. La salida JSON omite rutas, usuario,
hostname y variables de entorno. Se puede compartir con quien realiza
la revisión.

El resultado sigue siendo no-go aunque se detecten todos los
ejecutables. No obtiene una versión real ni prueba ACP, permisos,
egress, descendientes o cancelación. Con el resultado, elegir un mecanismo
de aislamiento efectivo y preparar la prueba benigna explícita
antes de iniciar el cliente en un entorno limpio. No añadir el script,
el cliente ni el piloto como ejecución automática del cron; no
subir logs ni datos privados a Git.

Prueba sintética del diagnóstico (no ejecuta OpenCode):
`node --test .github/scripts/local-agent-check.test.mjs`.

## C.1 — evidencia local de handshake y prueba reproducible (#83)

**Observación manual comunicada por el operador (25/12/2026):** después del inventario y una prueba benigna de Bubblewrap, se obtuvo una versión OpenCode 2.6.6 de un ELF x86-64 cuyo SHA-256 se comparó localmente. El proceso aislado respondió a `initialize` ACP v1 con nombre OpenCode y versión 2.6.6, las capacidades declaradas `_meta`, `loadSession`, `mcpCapabilities`, `promptCapabilities` y `sessionCapabilities`, y un método de autenticación anunciado (no ejecutado). Cerró stdin con código 0. No se creó sesión, ni se envió prompt, ni se inició sesión con un proveedor. La salida fue compartida por el operador, no observada directamente por DI ni por CI. No se publica su configuración, ruta local ni hash específico.

La prueba previa del host confirmó que un sentinela ficticio fuera de la carpeta de trabajo no era visible, que la carpeta desechable era escribible, que el montaje /usr tenía opción ro y que el namespace de red era distinto. No certifica el aislamiento completo, recursos ni terminación de descendientes (#84).

Nuevo comando local **opt-in** independiente del fixture offline, en Linux x64; no arranca ningún motor sin las opciones explícitas. Vista previa:

```bash
node .github/scripts/local-acp-probe.mjs --help
```

Solo después de elegir y verificar el ejecutable, hash y versión, y autorizar esta ejecución local sin inferencia:

```bash
node .github/scripts/local-acp-probe.mjs --execute \
  --binary "$(readlink -f "$(command -v opencode)")" \
  --sha256 <SHA256_VERIFICADO> --version <VERSION_VERIFICADA>
```

El comando hace una copia temporal privada acotada del ELF seleccionado, compara su SHA-256 antes de lanzar, y monta únicamente esa copia de solo lectura y un workspace vacío, además de librerías del sistema de solo lectura. Bubblewrap usa nuevos namespaces (incluido red), entorno limpio y HOME/XDG temporales, sin abrir el repo real ni credenciales. Se limita el proceso exterior con timeout, wire UTF-8/JSONL ≤64 KiB, profundidad acotada, una única petición correlacionada por vez. Se rechazan respuestas RPC desconocidas, duplicadas, versión/identidad distintas, error o timeout. La identidad anunciada no es autenticación independiente; la huella valida solo el binario elegido. La publicidad de métodos de auth no ejecuta ninguno.

**Opcional, con aprobación explícita para una sesión descartable:** añadir `--session-lifecycle`. Después del handshake, se exige que el agente declare `sessionCapabilities.close`, se solicita una sola sesión vacía en `/work/project` sin MCP y se solicita su cierre por el ID correlacionado. No hay `session/prompt`, herramientas, terminal, login, fallback ni inferencia. Si requiere autorización, una respuesta no reconocida o falla sin red, detener y reportar no-go. El proceso cierra stdin; el timeout y limpieza actúan solo sobre el grupo expresamente lanzado para la prueba. No se confunde salida del root con verificación de descendientes.

El JSON de resultado omite stdout/stderr brutos, auth, configuraciones, sesiones y rutas. Separa lanzamiento intentado, handshake observado, capacidades declaradas, creación/cierre de sesión, código de salida observado y no-go para ejecución/inferencia. Las capacidades declaradas no prueban enforcement. La ejecución real del nuevo CLI se verifica manualmente en el PC del operador; CI solo prueba argumentos, wire sintético y rechazo previo al lanzamiento. No activar cron, no heredar config, no autorizar D, #114 ni gasto por esta prueba. Si no se puede implementar el aislamiento, cuotas y cancelación completos, continúa el flujo manual.
