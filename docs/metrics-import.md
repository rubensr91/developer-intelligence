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
