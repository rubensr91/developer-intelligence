# Importación local de métricas de tareas (v1)

El núcleo no depende de OpenCode ni de un proveedor. El contrato en
`apps/api/src/metrics/contract.ts` (`MetricsImportV1`, `TaskMetricsV1`,
`MetricsAdapterV1`) permite añadir adaptadores para otros IDE/agentes sin
modificar el modelo compartido. El primer adaptador es opcional: lee el
formato existente de myopencode, no lo instala, ejecuta ni requiere acceso a
su repositorio en runtime.

## Ejecutar

Después de compilar el proyecto (`pnpm build`), desde su raíz:

```sh
node apps/api/dist/metrics-cli.js
node apps/api/dist/metrics-cli.js --opencode-events "$HOME/.local/share/opencode/task-metrics-v1/events"
```

La primera orden solo muestra la sintaxis. La segunda es una selección
explícita de un directorio local existente y devuelve un JSON en stdout,
sin crear archivos, enviar datos, llamar a modelos o iniciar OpenCode.
También puede importarse una copia local de ese directorio. Se requiere
una ruta absoluta canónica (sin symlinks), directorio propiedad del
operador con permisos privados POSIX (0700), archivos regulares privados
(0600) y un sistema de archivos local de confianza. No se lee
`local-key`, configuración, prompts, código, sesiones, repositorios ni
credenciales. La salida contiene métricas, identificadores opacos y
fechas: no publicar el JSON ni añadirlo a Git. El operador puede
redirigir la salida a un archivo privado fuera del checkout si lo desea.

### Inventario de actividad observada (#311)

`node apps/api/dist/metrics-cli.js --opencode-inventory RUTA` usa el mismo
lector privado y una sola instantánea de eventos. Devuelve las métricas v1
sin sumar streams y, por tarea, recuentos observados de reintentos, bloqueos,
revisiones y validaciones. Incluye tareas fallidas y sin inicio. La cobertura
de cada recuento es parcial: cero eventos observados no prueba ausencia de
reintentos o revisiones. Eventos inválidos se cuentan en `omittedEvents`.

Los eventos no identifican unívocamente intentos ni permiten medir tiempo
activo, retrabajo o espera CI: esos campos son `null`. Tampoco convierten
una revisión aprobada o una PR fusionada en aceptación independiente; ésta
permanece `null`. No se infieren issue, PR, commit, modelo o estrategia a
partir de rama, sesión o título. Vinculaciones explícitas y su validación
siguen siendo responsabilidad de los contratos de delivery existentes.
La salida contiene identificadores opacos y métricas: mantenerla privada.

Se aceptan como máximo 10.000 entradas por importación y 4 KiB por
evento, fichero UUID canónico con extensión JSON. Versiones o campos
inesperados, valores inválidos, ficheros ilegibles, symlinks y permisos no
privados se omiten y se cuenta `omittedEvents`. Nombres ajenos al
formato (por ejemplo temporales del escritor) no se consideran eventos.
Un directorio inseguro, inexistente o demasiado grande falla con salida
de error genérica y código no cero. Windows no soportado por este lector
POSIX; no protege frente a cambios maliciosos de directorios/montajes
concurrentes por el operador local. Ejecutar cuando la tarea terminó para
evitar una instantánea incompleta. No se modifica la tienda ni se
inicia un seguimiento.

## Compatibilidad verificada

Se ha inspeccionado el esquema real de myopencode en develop:
`scripts/task-metrics.mjs` (blob `e4edf031ac321c9a2828e6c96c1d4bd0ff0a6414`)
y `plugins/task-metrics.js` (blob `26c057e4f2040bd8d5e400c8ae29b024ea71f1d9`). Su CLI `report` produce Markdown, no JSON.
El almacén real guarda un evento v1 por fichero UUID JSON,
con los campos `version,id,task,type,time` y los campos propios del tipo
(start, delegated, agent-finished, blocked, retry, review, validation,
pr, finish, usage). Se valida el esquema estricto, agrupando por tarea
y ordenando por tiempo e ID. Los fixtures son sintéticos y siguen el
formato de los archivos efectivamente escritos por myopencode. Además se
generó una tarea sintética con el escritor upstream real en un HOME
temporal y se importó por la CLI: 170 tokens nativos observados,
fuente Go separada con cargo cero, estado completed y cero eventos omitidos. No se
parsea Markdown ni se leen datos de un usuario real.

## Contrato y semántica

- `schemaVersion: 1`, `adapter.id/version`, `coverage: "partial"`,
  `omittedEvents` y `tasks`. Cada tarea tiene un identificador derivado
  de su UUID, estable en reimportaciones (no se emite el UUID original,
  proyecto/rama/sesión/rol), inicio y fin observados o null, duración en
  milisegundos o null, resultado del último finish observado o unknown.
  Una tarea sin inicio (por ejemplo, podada) sigue siendo observable.
- Cada tarea tiene `streams` independientes; no se suman entre sí. Para
  myopencode, `native` son pasos observados de OpenCode y `go` respuestas
  HTTP facturables informadas por Go. Pueden referirse a las mismas llamadas.
  El agregado por modelo se mantiene dentro de cada stream; un modelo
  desconocido es null. Se conservan solo etiquetas conocidas o pseudónimos
  ya generados por myopencode.
- Cada métrica contiene `knownSubtotal` (suma de observaciones conocidas
  o null si ninguna o si no se puede representar), `observedValue`
  (solo si todas las observaciones de ese stream tienen dato), y contadores
  de observaciones conocidas y faltantes. Un subtotal no es el total real
  de una tarea: cobertura siempre parcial, aunque todos los campos se
  conozcan. Sin observaciones no se inventa una fila de ceros.
- Input nativo y Go excluyen caché; output incluye razonamiento.
  El total de tokens por observación es input + output + cacheRead +
  cacheWrite, **sin sumar razonamiento nuevamente**. Si falta un componente
  no se calcula el total de esa observación. Desbordamientos de enteros
  seguros se conservan como null.
- El dinero se expresa en USD (valores aproximados de origen; suma de
  números de punto flotante). El coste estimado nativo (proveedor/catálogo)
  no es una factura, y un 0 nativo ambiguo se considera desconocido.
  En Go, precio de lista, cargo a saldo y consumo de allowance son
  métricas distintas y no aditivas; el cargo solo se interpreta para los
  orígenes balance/free/go/go-plus, y un 0 informado sí es válido.
  Allowance no equivale a cuota mensual, gasto real ni saldo restante.
- El importador no reconstruye llamadas anteriores al inicio, pasos no
  observados, ni costes que falten. No mide tiempo ahorrado ni calidad.
  Repetir una importación devuelve una instantánea, no incrementa un
  contador acumulativo. No hay persistencia, dashboard ni publicación
  automática en esta entrega; futuros consumidores deberán sustituir
  instantáneas y no sumar observaciones de streams distintos.

Un nuevo IDE puede implementar `MetricsAdapterV1<Input>` y producir el
mismo contrato documentando cómo traduce sus tokens, costes, cobertura y
identificadores. No se presupone que sus precios o campos correspondan a
los de OpenCode. Los futuros adaptadores con otras unidades deberán
versionar explícitamente el contrato en vez de etiquetar importes como USD
sin conversión verificada.

## Consumo por tarea en API local (primer corte #186)

La API ofrece una consulta de solo lectura y sin inferencia:

    GET /api/agents/task-usage

Para activarla el operador selecciona explícitamente, **antes de iniciar la
API local**, el mismo directorio privado de eventos que acepta la CLI,
mediante la variable `DI_TASK_METRICS_DIR`. Se requiere una ruta absoluta
canónica, no dentro del checkout ni ancestro suyo, propiedad del operador y
permisos privados POSIX; los controles de entradas, archivos y esquema del
adaptador no cambian. Sin variable no se lee ningún directorio. Un despliegue
con origen HTTPS configurado devuelve `remote-disabled` incluso con
autenticación válida y no accede al origen. Se conserva el guard de
autenticación/origen, no-store y ningún método de mutación; no hay parámetros
de consulta ni selección de ruta por HTTP. UI y vinculación con tareas registradas se entregarán aparte.

En el supervisor local (#192), el operador añade explícitamente a su comando
de arranque `--task-metrics-dir PATH`, sustituyendo PATH por el directorio
privado de eventos ya existente. Debe ser canónico, del UID, sin permisos de
grupo/otros y separado del checkout, estado, diagnósticos, configuración y
otros directorios de observación. Solo se pasa `DI_TASK_METRICS_DIR` al API
propio, no al frontend ni a stage; no se hereda de la variable ambiente al
omitir el flag. Se valida antes de arrancar y en lanzamientos posteriores,
sin crear ni modificar ese directorio. Requiere un relanzamiento explícito
del supervisor actualizado y un release verificado con #186; no reinicia ni
modifica el supervisor ya iniciado. Sin flag no se activa la lectura.

El endpoint proyecta como máximo 100 tareas, ordenadas por las fechas
disponibles de inicio/fin descendentes y después por ID opaco, con totales
de tareas observadas, devueltas y omitidas por el límite. Por tarea conserva
las dimensiones de tokens y dinero del contrato, sus observaciones
conocidas/faltantes y cobertura; **excluye las etiquetas de modelo**,
IDs originales, sesiones, ramas, roles, proyecto, rutas y contenido.
Siempre señala `binding: unlinked-task` y `attribution: source-task-only`:
no asigna a una sesión ni agente las métricas de una tarea ni combina
streams. No es gasto total, cuota disponible ni enforcement.

La respuesta incluye además `linkDeclarations` (estado real del inventario:
`ok`, `not-configured`, `unavailable` o `remote-disabled`, con
`matchScope: "observation-digest-only"`, `sourceInstanceVerified: false`,
`bindingApplied: false` y `attribution: "none"`) y, por cada tarea,
`declaration` con `status`, `match`, `declarationPersisted` y
`conflictAttempt`. `status` es `absent`, `not-configured`, `unreadable`,
`expired`, `revoked`, `possible-declaration` o `ambiguous`. El estado de
consumo (`status` de la respuesta y `snapshot`) y el estado del inventario
(`linkDeclarations.status`) son independientes: un consumo `not-configured` o
`unavailable` puede coexistir con un inventario `ok`, y un consumo `ok` con un
inventario `not-configured` o `unavailable`; la UI no debe presentar el estado
del inventario como ausencia (`absent`) ni atribuirlo a la falta de
`DI_TASK_METRICS_DIR` o `DI_TASK_USAGE_LINK_DIR` del otro.

`possible-declaration` es una coincidencia por `sourceObservationDigest`
(adaptador + `taskId` opaco, sin instancia de origen), nunca el `declared` de
`declaredTaskLinkStatus` que exige igualdad exacta de todo el proof.
`ambiguous` cubre conflicto contra una declaración activa (incluido
`targetTaskDigest` entre observaciones distintas), múltiples activas,
histórico mixto expirado+revocado sin activa y un intento conflictivo sin
declaración persistida. En ese último caso `match` también es
`observation-digest-only`, pero `declarationPersisted` es `false` y
`conflictAttempt` es `true`; no se debe asumir que `match` implica una
declaración persistida. `sourceInstanceVerified`, `bindingApplied` y
`attribution: "none"` permanecen siempre en la proyección, sin cambiar el
binding `unlinked-task` ni la atribución `source-task-only`. El detalle del
inventario y de la acción local autenticada está en
[vinculación de tareas](task-usage-link.md).

Se realiza como máximo un intento de importación síncrona por minuto y
proceso, incluyendo fallos, y se devuelve una instantánea reemplazable,
no una suma acumulada. `readAt` indica el momento del último intento;
`cached` distingue las respuestas que reutilizan ese intento. Estas fechas
**no prueban la frescura de la ejecución/agente**: se declara
`sourceFreshness: not-observed`. Ante error se devuelve `unavailable` con
snapshot null, nunca datos anteriores como si fueran actuales; se reintenta
en la próxima consulta después de la ventana de caché. Los eventos omitidos
por el adaptador se contabilizan. No se guarda ni transmite información a
proveedores. Un futuro lector incremental podrá reducir la latencia de
la importación inicial.

### Informe semanal de tareas observadas (#311)

```sh
node apps/api/dist/metrics-cli.js --opencode-weekly "$HOME/.local/share/opencode/task-metrics-v1/events" 2026-12-31
```

La fecha explícita (UTC) excluye ese día y selecciona los siete días completos
anteriores. El informe agrupa **tareas con fin observado en la ventana**, no
llamadas facturadas durante la semana: sus observaciones de tokens/coste y
actividad pueden empezar antes. Las tareas fallidas, canceladas, bloqueadas
y desconocidas con fin observado pertenecen al denominador. Las iniciadas
sin fin en la ventana y las sin inicio ni fin se cuentan aparte, sin imputar
su consumo a la cohorte. Se conserva `omittedEvents` y cobertura parcial.

Muestra mediana de duración observada (n y denominador), reintentos, bloqueos,
cambios solicitados y fallos de validación reportados. Por origen `native` y
`go`, y por resultado de tarea, conserva subtotales conocidos, recuentos de
observaciones/tareas sin dato, y dinero por dimensión (estimado, lista, saldo,
allowance) sin sumarlos. Los grupos sin tareas muestran `observed:null`,
no se duplican bloques de ceros. Un desbordamiento conserva subtotal `null`
y `aggregateOverflow:true`. Ausencia de stream no es consumo cero. No contiene
identificadores de tarea, modelos ni rutas; no publica ni escribe archivos.

No hay aceptación real en esta fuente (completed ≠ accepted), tiempos activos,
CI/retrabajo completo ni ahorros reales. Esos campos quedan `null`. Comparar
productividad requiere vinculación/aceptación y pares comparables #198/#311;
este informe no es una factura, un benchmark ni una prueba de calidad. La
CLI lee la tienda privada una sola vez, sin iniciar OpenCode, red o modelos.
