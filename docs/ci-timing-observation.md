# Observación de tiempos de CI (#311)

El informe recibe por stdin una **proyección explícita** de un solo intento de
workflow. Usar los primeros y últimos timestamps observables de los logs
de cada job, sin enviar los logs ni su contenido. No confundirlos con tiempos
del scheduler ni minutos facturados.

Desde `apps/api`:

```bash
node --import tsx src/metrics-ci-timing-cli.ts --stdin < observation.json
```

Contrato: `schemaVersion:1`, `source:"runner-log-bounds"`, `repositoryId` y
`runId` cadenas decimales, `attempt`, `headSha` exacto, `event` push o
pull_request, `asOf` UTC ISO con milisegundos, `inventoryComplete`,
`expectedJobs` (null si desconocido), hasta 64 filas `jobs` con
`jobId,status,conclusion,firstAt,lastAt`. Si no hay límites de log verificables,
ambas fechas son null. No mezclar intentos ni runs; no declarar inventario
completo si la paginación o identificación del intento es incierta.

La suma de intervalos de jobs puede superar su ventana de tiempo por
paralelismo. La unión excluye huecos donde no se observó actividad; el
span incluye los huecos entre el primero y el último. Las tres medidas
con prefijo `known` son subtotales de evidencia, no totales de facturación.
Los totales sólo están presentes con inventario completo, jobs terminales
y límites de log para todos (incluidos fallos y cancelaciones). No
medir espera de CI, trabajo humano o coste partiendo únicamente de logs.

No hay red, inferencia, escritura, autenticación de origen, aceptación
ni datos crudos de los jobs en el resultado. Una entrada formada por el
operador no constituye evidencia independiente; conservar su procedencia
por separado y vincular sólo a la revisión verificada correspondiente.
