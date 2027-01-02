# DI CLI

Base local de Developer Intelligence, sin dependencias de ejecución y sin LLM.
Incluye `di help`, `di version`, `di paths` y la opción final `--json`.
Los códigos de salida son 0 (correcto), 2 (uso no admitido) y 1 (fallo local).
La salida JSON tiene schemaVersion 1; los errores salen por stderr y no
reflejan argumentos desconocidos. No busca configuración privada ni crea
estado. `paths` muestra una ubicación propuesta nativa para CLI, no la
ubicación verificada de los servicios DI existentes.

No se publica en el registro ni se instala globalmente de forma automática.
Para probar un paquete local desde el repositorio:

```bash
npm --prefix packages/di-cli test
npm --prefix packages/di-cli run test:pack
```

La segunda prueba empaqueta con npm e instala únicamente en una carpeta
temporal, sin dependencias, red ni scripts de instalación. Comprueba los
shims POSIX/Windows y elimina sólo su propia carpeta al terminar. Las
siguientes entregas conectarán actualización, diagnóstico y análisis a
los servicios existentes, sin duplicarlos.

## Estado local de DI

`di status [--json]` consulta únicamente `127.0.0.1:3000/api/agents/health`
(API directa) y `127.0.0.1:4200/api/agents/health` (proxy). No acepta URLs,
puertos, cabeceras ni credenciales personalizados; no sigue redirects ni
usa un proxy externo. Tiempo máximo de 2 s y respuesta acotada por destino.
Reutiliza el contrato v1 del centro de control para mostrar recuentos separados
de agentes externos/fixture y estado del histórico. No combina dos
observaciones de la misma aplicación ni interpreta idle como disponibilidad.
Una respuesta válida es reportada-local, no una identidad autenticada ni
autorización de ejecución. Si los dos destinos no responden válidamente, el
informe se imprime (también en JSON) y retorna código 1; con una respuesta
local válida retorna 0 y distingue estado parcial. 401/403 requiere que el
operador compruebe su configuración, no se pide ni envía una credencial.

Este primer corte no inicia ni detiene DI, no cambia configuración, no
actualiza MCP, ni consulta modelos o proveedores. El lifecycle real queda
pendiente de los controles y pruebas de #169/#237/attestation.

## Primer corte: información del proyecto

`di project info [--json]` inspecciona únicamente el `package.json` directo
del directorio de trabajo elegido por quien ejecuta la CLI. El nombre y
versión siguen el vocabulario de observación de workspace de DI. Las señales
de stack son nombres de dependencias conocidos, no detección del runtime
instalado, no lectura de código ni inferencia. Si falta manifiesto, se indica
la carpeta y versión desconocida; no se asciende a carpetas padre.
Se rechazan archivos demasiado grandes, enlaces simbólicos, junctions,
hardlinks, identidades incoherentes y contenido inválido. El archivo regular
está acotado a 64 KiB; se verifican identidad y ruta antes/después, sin
imprimir ruta absoluta, scripts, URLs, dependencias arbitrarias ni texto
del manifiesto. El resultado es una observación local, nunca una concesión
de acceso, ni prueba de identidad del servidor o del agente.

Este corte no implementa mapa AST, búsqueda ni lectura de código. Esas
operaciones usarán el Context Gateway existente y sus concesiones explícitas.

`di project map [--json]` muestra únicamente la estructura inmediata del cwd:
nombres de directorios visibles admitidos y recuentos de archivos por clase
(code, markup, data-config, docs, other), sin nombres de archivo. No abre
archivos ni recorre hijos. Excluye enlaces, hardlinks, nombres ocultos,
generados y sensibles; identidad y cambios de directorio comprobados antes
y después. Máximo 512 entradas/64 directorios: si excede un límite, devuelve
estado bounded-partial y omite el subconjunto no determinista; si cambia o
no es verificable, unavailable. El resultado nunca prueba cobertura del
repo, AST, dependencias ni permisos. Es sólo una primera vista barata;
para acceder al código se mantienen las concesiones del Context Gateway.

## Cuotas reportadas

`di quota [--json]` consulta sólo `/api/agents/quota` de API local (puerto
3000) y proxy (4200). Es exactamente la proyección acotada que utiliza el
visor de agentes: hasta ocho pools seudonimizados y seis ventanas por pool,
fecha y estado, porcentaje utilizado reportado y próximo reset. Mantiene
las dos observaciones separadas (no suma ni confunde cuota con tokens
consumidos). No lee credenciales ni llama al proveedor; `not-configured`,
`remote-disabled`, datos stale y desconexión son estados distintos.
No arranca observadores, autoriza gasto, cambia modelos, despacha o cancela
tareas. Un informe local no prueba identidad o capacidad.

## Métricas por tarea

`di metrics [--json]` consulta `/api/agents/task-usage-summary` de la API
y proxy locales, el mismo importador y caché del panel de métricas. Se
muestran hasta ocho tareas recientes y las fuentes nativa/Go admitidas
por separado con su recuento conocido/missing. Nunca se suman streams,
ni se equipara el precio estimado, precio de lista, cargo de saldo y
consumo valorado de allowance. Los desconocidos siguen siendo `null`;
la cobertura del task completo y la frescura de la fuente no se prueban
por una lectura reciente de caché. Sin prompts, nombres de modelos, rutas,
UUID crudo ni consultas al proveedor. Sin ejecución ni permisos de gasto.

## Agentes observados

`di agents list [--json]` consulta `/api/agents/overview` de API y proxy
locales, el mismo registro del visor. Muestra hasta 16 sesiones con estado
efectivo, prioriza externas/espera/activas, diferencia fixtures y omisiones,
y sólo presenta título, proyecto/versión, rol y modelo si fueron observados
y son aptos para esta proyección. No abre el directorio de trabajo ni lee
prompts, preguntas, logs, binding o identificadores originales. El remoto
queda deshabilitado. Idle no significa capacidad disponible ni permiso para
control, ejecución o asignación. No contactar proveedores ni sumar las dos
observaciones.

## Peticiones explícitas al Context Gateway

La CLI portable construye únicamente una petición v1 cuando se escribe
`--request`; imprime un JSON de una línea, **no el resultado del análisis**.
El presupuesto y el `contextRef` de una concesión ya preparada son
obligatorios. Para ejecutarla, el operador conecta explícitamente la salida
al runtime local previamente verificado y configurado (`--grant-stdin`), que
revalida el esquema, exclusiones, scope, snapshot y digest. La CLI no busca
binarios ni concede permisos o ejecuta shell.

```bash
di project search --request --context CTX-LOCAL --budget 4096 --query 'function' --path-filter src
di context skeleton --request --context CTX-LOCAL --budget 4096 --path src/example.ts
di context slice --request --context CTX-LOCAL --budget 4096 --path 'src/my file.ts' --start 10 --end 25
di tests summarize --request --context CTX-LOCAL --budget 4096 --output OUT-TEST
# Desde apps/api del runtime DI verificado, con la concesión previamente configurada:
di project search --request --context CTX-LOCAL --budget 4096 --query 'function' | node --import tsx src/context-gateway-cli.ts --grant-stdin
```

Búsqueda literal; rangos 1–1000 líneas por solicitud, presupuesto 1024–16384
bytes (no tokens); rutas POSIX relativas con sintaxis literal ASCII que exige
el contrato actual, espacios internos admitidos. Query Unicode admitida.
Las rutas y el texto enviados son datos privados del operador; no poner
credenciales en argumentos. El compilador no autoriza rutas: todas las
exclusiones adicionales se aplican en el Gateway. No hay cursor, reintento,
lectura del cwd ni ejecución automática.

## Plan de tareas (inspección, sin ejecución)

`di tasks plan --stdin [--json]` interpreta **únicamente** el informe compacto
JSON v1 producido por `issue-planner-cli --inspect` del runtime DI verificado.
No arranca runtimes ni acepta rutas/comandos. Ejemplo desde `apps/api` de una
release DI instalada y verificada (el operador selecciona el inventario
normalizado y checkout; no se consultan proveedores por este comando):

```bash
node --import tsx src/issue-planner-cli.ts --inspect --checkout /ruta/absoluta/di < inventory.json | di tasks plan --stdin
```

La CLI portátil acepta el mismo informe por stdin en Windows, macOS o Linux;
la inspección de directorios privados del runtime requiere soporte de la
plataforma y conserva sus restricciones. Input máximo 64 KiB, JSON compacto
único, rechazo de resultados ajenos, desconocidos o que afirmen autoridad.
Se muestran estados, exclusiones por issue y evidencia pendiente. El modo
real de inventario actual siempre es parcial/no disponible, incluso si
GitHub declara páginas completas: no demuestra capacidad, ownership ni
scope. Nunca convierte `idle` en disponible. Informes de más de 120 segundos
se marcan stale (código 1); no se renueva ni se vuelve a consultar. No crea
reservas, worktrees, tareas ni hace inferencia. #281/#250 siguen pendientes
para una operación de planificación/dispatch verificada de extremo a extremo.

### Diagnóstico resumido del supervisor (sin acciones)

`di diagnose --stdin [--json]` recibe exclusivamente un informe compacto JSON
de `di-up status` ya obtenido por el operador. Por ejemplo, en Linux con DI
configurado: `bash .github/scripts/di-up.sh status | di diagnose --stdin`.
En otras plataformas puede leer un informe guardado por el operador mediante
stdin; el CLI no exige Bash ni ejecuta el supervisor. Máximo 64 KiB, sin
credenciales, rutas de configuración, logs crudos ni comandos en la salida.
Distingue componentes reportados sanos, bloqueados, degradados y no configurados;
motivos desconocidos no se muestran como sanos. Un resultado sin supervisor
reportado o con atención pendiente sale con código 1. No evidencia la frescura,
identidad, presupuesto ni autorización de ejecución. El estado del Gateway y
cuotas no se observa en este informe (requiere consultas independientes).
No realiza reparaciones, reinicios, borrados, llamadas al proveedor ni inferencia.

## Análisis compacto de cambios Git

`di project analyze --stdin [--json]` recibe exclusivamente metadatos
`git diff --numstat -z --no-renames` del rango que el operador seleccione.
Por ejemplo, desde un checkout elegido explícitamente (Bash, con
`pipefail` para comprobar también el productor):

```bash
set -o pipefail
git diff --no-ext-diff --no-textconv --no-renames --numstat -z HEAD -- | di project analyze --stdin
```

En Windows se puede usar un pipe nativo desde cmd.exe; el transporte debe
preservar los bytes NUL, no convertirlos en texto. Ver
[formato oficial de Git](https://git-scm.com/docs/git-diff#_other_diff_formats).
La CLI nunca ejecuta Git, no busca el repositorio ni abre archivos.
El operador debe verificar el resultado del productor: entrada vacía
significa cero registros recibidos, **no** que el checkout esté limpio.
La comparación no incluye archivos sin seguimiento; no prueba alcance
completo, estado Git, dependencias, impacto arquitectónico ni cobertura.

Entrada UTF-8 estricta con registros terminados en NUL, máximo 64 KiB,
1024 archivos, ruta relativa por registro de hasta 1024 bytes y recuentos
decimales de hasta nueve dígitos. Los renombres/copias se deben desactivar
(una ruta por registro), los registros repetidos o truncados, entradas
absolutas o ambiguas y formatos inválidos se rechazan sin salida parcial.
Los dos guiones de numstat indican un binario: las líneas de texto no
incluyen binarios. La clasificación por nombres es sólo una heurística:
CI/política, dependencias, pruebas, documentación, fuente, configuración
y otros. No equivale al alcance de una validación de seguridad ni a
pruebas ejecutadas.

Sólo se exponen totales, cantidades por categoría y, en JSON, tamaño y
SHA-256 de los bytes de entrada para correlación declarada. Nunca rutas,
código o diff bruto. No hay acceso a modelos, credenciales, red ni
acciones. Preferir este resumen cuando el interés sea el tamaño y tipo
de cambios, no para conocer el impacto semántico de una línea concreta.

### Resumen portable de pruebas TAP (sin texto original)

`di tests summarize --stdin [--json]` consume sólo un informe completo
Node TAP plano y UTF-8 suministrado expresamente por el operador. No
ejecuta tests ni lee el proyecto. Por ejemplo, si ya existe un informe
`tests.tap`, Bash/cmd.exe:

```bash
di tests summarize --stdin < tests.tap
```

En PowerShell, una alternativa que conserva los bytes (sin reinterpretar
Unicode ni finales de línea) es ejecutar la redirección con cmd.exe:
`cmd.exe /d /c "di tests summarize --stdin < tests.tap"`.

Comparte la gramática estricta del resumen nativo de Context Gateway,
pero devuelve **sólo metadatos**: total, pass/fail, número de línea de
cada fallo y rangos exactos de sus diagnósticos; JSON incluye SHA-256
del archivo original recibido. No muestra nombres, rutas, causas ni
texto original, ni acredita que el contenido esté libre de secretos.
Para consultar el texto literal se debe comprobar el digest y usar
lectura selectiva con permisos; la ruta nativa/Gateway conserva su
escáner de contenido. No activa observaciones o MCP.

Acepta hasta 256 KiB, 50.000 líneas, 4096 pruebas, 32 fallos y 128
líneas de diagnóstico seleccionadas. No generaliza a TAP anidado,
suites, omitidos, truncados, contadores contradictorios u otros formatos.
Estado desconocido y salida 1 si el informe no se puede interpretar.
Salida 0 significa **informe interpretado**, incluso si hay fallos
reportados. Código de salida del test, cobertura, aceptación, consumo
real y coste siguen sin observarse. Para lecturas ya concedidas, el
modo `--request` anterior permanece inalterado; no usa modelos.

### Impacto declarado entre paquetes

`di project impact --stdin [--json]` relaciona rutas de cambios Git
**seleccionadas por el operador** con un inventario explícito de paquetes.
No recorre el repositorio ni abre ficheros, ejecuta Git o resuelve dependencias.
Sirve para priorizar revisiones, no para saltarse CI, pruebas o lectura de
código.

Entrada JSON compacta UTF-8 (una línea; por ejemplo, salida de
`JSON.stringify`), hasta 64 KiB, 32 paquetes, 1024 rutas de cambio únicas
y 1024 nombres de dependencia en conjunto:

```json
{"schemaVersion":1,"packages":[{"root":"packages/lib","name":"@example/lib","dependencies":[]},{"root":"apps/web","name":"@example/web","dependencies":["@example/lib"]}],"changes":["packages/lib/src/index.ts","README.md"]}
```

```bash
di project impact --stdin --json < impact.json
```

Seleccionar las raíces relativas sin solapamiento (no incluir la raíz
global `.`), nombres de los manifiestos y unión deduplicada de nombres
de dependencias directas, de desarrollo, opcionales y peer según la
instantánea deseada. No incluir versiones, URLs, scripts o contenido
de código. Las rutas pueden extraerse desde `git diff --no-renames
--name-only -z` verificando código de salida y convirtiendo los registros
NUL a una lista de texto sin perder bytes. El input debe corresponder al
mismo checkout/rango; la CLI no verifica esa procedencia.

La salida identifica paquetes por índice (1 = primera entrada), no
repite nombres o rutas, y separa:
- cambios directos por prefijo literal de raíz;
- posibles consumidores transitivos, con distancia mínima en el grafo
  inverso de coincidencias de nombres;
- ausencia de ruta **declarada**, que no certifica que un paquete quede
  sin impacto.
Los cambios externos a las raíces y los nombres sin coincidencia quedan
contados como incertidumbre. No demuestra qué dependencias están
instaladas o si un nombre enlaza localmente, ni descubre imports relativos
entre paquetes, cambios globales o archivos no observados. Cobertura
siempre parcial; nunca devuelve una decisión de exclusión de tests.
Salida 0 indica informe interpretado; salida 1 rechaza entrada inválida,
ambigua, duplicada o sobre el límite sin volcar datos. JSON identifica el
input por SHA-256. No consume tokens de LLM.
