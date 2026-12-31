# GW.6: benchmark del compactador (offline)

Ejecutar desde el checkout de DI, con las dependencias del lockfile:

```bash
cd apps/api
node --import tsx --test src/mcp-context-gateway.test.ts
```

La prueba GW.6 offline benchmark imprime filas JSON con resultados auditables
y un resumen. No utiliza modelos, credenciales, herramientas de un IDE vivo,
ni invoca Repomix. Usa una copia Git y un snapshot sintéticos aislados;
si el host no soporta el lector sellado, la medición de código queda
`unavailable`. En CI se exige el recorrido positivo, no se sustituye por
una estimación. No se toca la política de lectura.

## Experimento y límites

- Frontend pequeño CRLF/Unicode, rango conocido (formateo de euros).
- Backend más largo, con lógica de distintas operaciones y objetivo literal
  `computeDispatchFee` cuya ubicación no se da al lector. Gold de líneas
  exactas predeclarado. Se verifica el significado recuperable por texto
  exacto, no por una coincidencia de nombre; toda línea obligatoria debe
  recuperarse y no puede aparecer evidencia fuera del alcance.
- Comparadores de fixture: lectura normal de archivo completo tras búsqueda
  cuando procede, lectura de rango óptima, el mismo flujo con gateway
  habilitado pero no invocado, y Code Mode representativo (batch de
  búsqueda/rango local, no un producto real). DI selectivo emplea
  `retrieveCommittedContext`, `renderContextPack` y verificación real del
  render (#213); su definición de llamada es una aproximación de fixture.
- Gateway MCP real via stdio (tools/list e inicialización expuestos por el
  SDK, llamadas de esquema v1 y respuestas reales sin duplicar texto).
  Se comparan ruta mínima, skeleton seguido de ampliación y repetición
  explícita de lectura. El escenario sin uso contabiliza el coste del
  listado y campos de inicialización adicionales frente a MCP con el
  mismo catálogo sin gateway. No simula la memoria o caché de un modelo.
- GW.4: captura ruidosa truncada con exit 0 y listas vacías
  permanece `unknown`; evidencia estructurada concluyente y TAP con
  `not ok` deben preservar sus veredictos y evidencia obligatoria.
  `unknown` no entra en porcentajes comparables. Los bytes de captura nativa
  son un fixture de registro completo, no una captura real de OpenCode.

## Medición

`totalBytes` = bytes UTF-8 del prompt JSON + definiciones de herramienta
representativas (incluido incremento MCP si corresponde) + todas las
solicitudes y resultados JSON serializados. Las definiciones se cuentan una
vez por tarea sintética; no se presupone que el proveedor las cobra una sola
vez. `approximateTokens` = techo de bytes/4, una heurística, no tokenización
real. `fixtureLatencyMs` mide tiempo de la estrategia en el runner; una
operación simulada no equivale a latencia de IDE. Se muestran llamadas,
relecturas, fallos y recall exacto por estrategia; las muestras incompletas
no cuentan como evidencia comparable. No se reportan costes/tokens efectivos
ni tareas de desarrollo aceptadas.

En el host offline inicial (Node 24.24), el SDK añadió **3550 bytes** de
definiciones/inicialización del gateway (1363 → 4913) aún sin invocarlo.
Las dos capturas de veredicto concluyente pasaron de aproximadamente 30,9 kB
a 7,2–7,4 kB al sumar ese incremento, una reducción de bytes de alrededor
del 76–77% en esos fixtures. Las estrategias nativas y DI selectivo recuperaron las 7 líneas gold, sin
escapes; la medición del Gateway de código no pudo completarse en ese host
por topología de montajes. Comprobar las filas source de CI.
Éstas no son cifras de tokens facturados, ni de la configuración real del
cliente OpenCode.

La meta orientativa es ≥30% mediana de bytes proxy frente al comparador
normal, con 100% de evidencia obligatoria, cero escapes y no regresión frente
al rango exacto en caso pequeño. El informe no convierte una violación en
éxito: si el cálculo empeora o falta evidencia, mantener fallback y
clasificación experimental. Un benchmark sintético tampoco demuestra que
un agente resuelva la tarea: la aprobación y la calidad real se validarán
aparte.

## Siguiente fase: pares de tareas aceptadas

### Política adaptativa para la prueba local

| Evidencia buscada | Primera opción | Cuándo ampliar |
| --- | --- | --- |
| Archivo pequeño o ruta/rango conocido | Lectura nativa exacta | Si falta el símbolo o se desconoce dónde buscar, localizarlo antes de leer más. |
| Consulta amplia o pocos símbolos en archivos grandes | Búsqueda nativa acotada como baseline; Gateway selectivo si el alcance está sellado y evita más transferencias o relecturas que su sobrecoste | Pedir `slice` exacto sólo para la evidencia necesaria; `partial` no prueba ausencia. Si el catálogo y las llamadas adicionales cuestan más, volver a la lectura nativa exacta. |
| Salida grande ya capturada | Probar `output` con concesión output-only si no se necesita código | Si se omiten fallos obligatorios o el veredicto no es concluyente, revisar el original acotado y autorizado. No relanzar el comando desde Gateway. Para salidas pequeñas, leer directamente. |

No usar un modelo para compactar ni Repomix para desarrollo ordinario. Antes de
lanzar el primer par, comprobar el modelo y cuenta autorizados, cuota fresca
atribuible, límite aplicable sin facturación adicional y vínculo de la tarea
con los eventos reales del cliente. Si no se pueden asegurar, abstenerse del
piloto con modelo: las pruebas locales de protocolo y UI siguen siendo útiles,
pero no miden tokens por tarea aceptada. Incluir el coste del catálogo incluso
si la herramienta no se usa y anotar qué sobrecoste no puede separarse de los
tokens totales del proveedor. Un piloto exclusivamente local no valida #250
ni una ejecución solicitada por Dot.

### Diseño de la comparación

Tras #241/#250 y un piloto expresamente autorizado de modelo, presupuesto y
cliente, comparar en la **misma versión/configuración del IDE** y modelo:
nativo habitual, DI selectivo y Gateway (habilitado sin uso, uso único y
múltiples consultas). Fijar tareas y criterios; registrar todos los intentos,
retrabajo, cancelaciones, pruebas/QA y el consumo observado, incluidos
overhead efectivo y cache read/write sin dobles recuentos. Usar #198
`paired-comparison` y métricas #186, no inventar campos si el proveedor no
los ofrece. Comparar consumo y coste por tarea aceptada, no sólo respuestas
compactas. #271 sigue abierta hasta ese piloto. Repomix queda reservado
para auditorías completas explícitas, no presente en este experimento.

### Catálogo MCP ajustado a la concesión

No se anuncian las operaciones que el operador no ha concedido: source-only
anuncia slice/skeleton/search, output-only anuncia sólo output, y una
concesión combinada conserva el contrato completo. El SDK recibe los mismos
subschemas de dominio; el servidor conserva el validador completo, la
comprobación de concesión/digest antes y después y la revocación enclavada.
No se eliminan campos de procedencia o métricas en la respuesta sellada.

Comparación local n=3 con el **mismo** fixture output-only, SDK MCP real
por stdio y la misma captura TAP fallida (Node 24.24):

- JSON de respuesta a tools/list: 3561 → 1225 bytes (-65,60 %).
- JSON de inputSchema del tool: 3100 → 839 bytes (-72,94 %).
- Captura compuesta resultante: 1364 bytes en ambos; digest SHA-256
  idéntico y veredicto fail preservado. El benchmark GW.6 aislado del
  catálogo adicional bajó de 3550 a 1214 bytes en modalidad output-only.
- Medianas de tools/list en tres muestras: 2,79 → 1,16 ms local;
  no extrapolar a latencia del IDE ni atribuir causalidad con n=3.

El host cloud no soportó el lector sellado de código, por lo que source-only
positivo y comparaciones de código quedan en CI, donde se mantienen exigibles.
La modalidad combinada conserva las cuatro operaciones. Estos descuentos
son **bytes serializados de metadatos de herramientas**; no tokens
observados ni facturados, ni ahorro total de una tarea aceptada. No
habilitar una segunda concesión o herramienta para eludir límites.
