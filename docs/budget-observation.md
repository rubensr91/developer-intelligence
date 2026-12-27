# Presupuesto observado de tokens y coste (#171, primera entrega)

Esta proyección **asesora**, no autoriza ni impide llamadas, no cancela agentes,
no certifica facturación y no determina saldo real o allowance restante.
Reutiliza el historial privado de snapshots de métricas de #80, sin iniciar un
colector, leer prompts, consultar proveedores ni persistir configuraciones.
La integración de panel y la observación en vivo son entregas separadas.

## Entrada local y API

La función pura `observeBudget` (en `apps/api/src/delivery/budget-observation.ts`)
recibe JSON de contrato v1, con `history`, `presence`, `conflictingSourceKeys`
como en el proyector de #80; usa el mismo reconciliador, incluidas las comprobaciones
de digest y revisión. El operador selecciona exactamente un sourceKey opaco,
scope con binding explícito y un stream. Un agregado de tarea nunca se
atribuye a un actor o intento. No se suman los streams nativo y Go, ni los
modelos, ni las revisiones de un snapshot.

Ejemplo ficticio de configuración (el identificador se debe sustituir por el
del snapshot seleccionado; sin historial la salida será desconocida):

~~~json
{
  "schemaVersion": 1,
  "budget": {
    "schemaVersion": 1,
    "sourceKey": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "scope": {"scope":"task","projectId":"PROJECT-FIXTURE","taskId":"TASK-FIXTURE"},
    "streamId": "native",
    "dimension": "totalTokens",
    "limit": 200000,
    "freshForMs": 300000
  },
  "checkedAt": "2026-01-01T10:00:00.000Z",
  "history": [],
  "presence": [],
  "conflictingSourceKeys": []
}
~~~

`budget: null` produce `not-configured`. Para binding de intento, scope
`attempt` añade `runId`, `attempt` y `phase`. Para un actor, scope
`actor` añade esos campos más `actorId` y `roleId`; deben coincidir con
la atribución explícita de #80, no con nombre o rol inferido.

Desde la raíz, tras compilar:

~~~sh
node apps/api/dist/budget-observation-cli.js
node apps/api/dist/budget-observation-cli.js --observe < private-budget-input.json
~~~

El JSON privado se selecciona por stdin (máximo 256 KiB, con rechazo de
claves duplicadas y configuración extra), la salida se escribe a stdout.
No pasar secretos ni prompts, no registrar el JSON privado en Git.
Sin argumentos muestra ayuda sin leer stdin. Los errores son genéricos.

## Dimensiones y umbrales

- `totalTokens`: total de #13/#80 sin duplicar razonamiento; límite en
  tokens enteros.
- `estimatedCost`, `listPrice`, `balanceCharge`, `allowanceConsumption`:
  métricas independientes como define #80 (USD decimales observados;
  configurar el límite entero en microUSD, 1 USD = 1 000 000 microUSD).
  El coste estimado no es factura, precio de lista no es cargo, allowance
  consumido no es saldo. Véase [documentación oficial de OpenCode](https://opencode.ai/docs/console/api/inference/).
- Los límites son positivos, enteros y seguros. `freshForMs` debe estar
  entre 1 ms y 24 horas. Las comparaciones de umbral usan enteros exactos
  sobre la representación observada, no porcentajes redondeados; los
  importes originales pueden seguir siendo aproximaciones de su fuente.

La clasificación de un subtotal conocido y fresco es:

| Estado | Observación |
|---|---|
| `observed-at-or-over` | Al menos 100 % del límite |
| `observed-critical` | Al menos 90 %, menos de 100 % |
| `observed-warning` | Al menos 70 %, menos de 90 % |
| `observed-below` | Menos de 70 %, todos los registros observados tienen valor |
| `unknown` | Límite no evaluable: fuente/stream ausente, binding no coincidente, conflicto, obsolescencia, futuro, dato desconocido o datos parciales bajo 70 % |

Incluso cuando un subtotal parcial supera un umbral, se muestra como
observación. Si faltan valores, el subtotal parcial por debajo del umbral
no genera un estado favorable. `observed-below` nunca asegura que el gasto
real esté dentro del límite: la cobertura del contrato sigue siendo parcial
aunque todas las filas importadas tengan un valor; un cero real no se
confunde con null. En UI futura usar una indicación informativa, no verde
de presupuesto garantizado. No se computa un remanente (`remaining:null`).
Una captura antigua no evalúa umbrales ni expone su subtotal como actual.

## Pruebas

Casos sintéticos: límites exactos incluyendo enteros grandes y notación
científica de dinero, desconocidos/desbordamiento, cero de cargo,
subtotales parciales, revisión reemplazada, presencia ausente, stale,
scope erróneo/unlinked, no acumulación de streams y rechazo de argumentos
y JSON malformado. Sin inferencia, credenciales, manipulación del PC ni gasto.

## Consola: presupuesto por tarea importada (#185, primer corte)

En el Centro de control de agentes, el bloque «Consumo por tarea importada»
consulta el endpoint local #186 cada minuto o al actualizar. Selecciona de
forma explícita tarea de origen (identificador opaco), stream y dimensión;
los cinco valores permanecen separados. El límite entero en tokens o
microUSD se guarda solo al pulsar Guardar, en almacenamiento local del
navegador, por versión/ID de adaptador, tarea, stream y dimensión; máximo
32 límites, eliminables individualmente o todos. No se guarda consumo, ni
se envía el límite al servidor/proveedor. Un fallo de lectura elimina la
vista anterior; una tarea o stream desaparecido requiere nueva selección.
El subtotal observado usa la misma comparación exacta que #171, incluso
si la cobertura es parcial. La fecha de lectura no acredita frescura de
ejecución: el aviso solo se refiere al subtotal importado, no a una sesión
activa, una factura ni el gasto completo. No hay control de ejecución.

## Presupuestos separados por sesión (#185, segundo corte)

En el detalle de una sesión externa observada, selecciona su stream y
dimensión de consumo. Los límites de sesión se guardan explícitamente con
una clave distinta de las tareas importadas (modo externo, instancia,
sesión, adaptador y versión, stream, dimensión). El panel solo usa métricas
del registro de esa sesión, no importa ni atribuye totales de tareas. No
convierte ninguna simulación en datos reales ni guarda límites para
fixtures. La fuente y heartbeat deben estar observados y dentro del
intervalo del registro (120 s); las observaciones caducadas/desconocidas
no generan aviso actual, incluso si se conserva el último detalle
histórico. Si se pierde observación, vuelve a seleccionar stream y
dimensión después de recuperar la conexión. La aritmética exacta de #171
se aplica al subtotal observado, con información parcial y sin certificar
gasto completo, saldo ni ejecución. El almacenamiento de navegador tiene
máximo 32 límites de sesión, separado del almacenamiento de tareas;
el usuario puede quitar un límite o borrar todos los de sesión.

Si el registro conserva una sesión terminal bajo cobertura parcial de su
fuente (#193), su último estado es histórico: como no se distingue cuál
terminal se observó en la consulta, no se emite un aviso de presupuesto
actual para ella. Otras sesiones observadas de la fuente siguen separadas.

**#214:** El stream directo `opencode-input-output` de OpenCode 2.6.6 contiene
un subtotal informado de input y salida visible, no un total normalizado.
La interfaz lo etiqueta explícitamente y no evalúa los límites guardados ni
crea presupuestos para ese subtotal sin acreditar. Las preferencias existentes
no se eliminan automáticamente. Se conservan los presupuestos de streams
normalizados. Véase [evidencia exacta y contrato de abstención](opencode-usage-contract.md).

**#220:** Las bandejas presentan los límites monetarios como USD exactos
(por ejemplo, `1000000 microUSD` se muestra `1 USD`, y `1 microUSD` como
`0.000001 USD`). El editor conserva el entero microUSD original y muestra
su equivalencia al introducirlo. El formato usa cociente y resto BigInt;
no cambia almacenamiento, cálculo, redondeo ni la dimensión de coste.
Los identificadores opacos de tarea se presentan con prefijo/sufijo; el
ID completo permanece accesible y como valor/clave original, incluso
cuando dos abreviaturas coincidieran. No cambia la separación de tareas
importadas, sesiones, fuentes, cobertura ni estados desconocidos.
