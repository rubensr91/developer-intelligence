# GW.6: benchmark del compactador (offline)

Ejecutar desde el checkout de DI, con las dependencias del lockfile:

```bash
umask 077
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

En el flujo habitual de DI, una vez comprobada la concesión del cliente real,
usar la recomendación offline antes de una consulta representativa:

```bash
pnpm --silent delivery gateway-route <<'JSON'
{"task":"small-or-known-range","grant":"none","nativeTotalBytes":null,"gatewayTotalBytes":null,"mandatoryEvidencePreserved":null}
JSON
```

`grant` admite `none`, `source`, `output` o `both`; no lo declares operativo
desde una configuración escrita o una PR, sino desde la comprobación del
cliente habitual. `task` admite `small-or-known-range`, `large-source` o
`large-output`. Para consultas grandes, usa el comparador nativo acotado
equivalente y los bytes del mismo tipo de consulta, con su catálogo,
inicialización, llamadas y ampliaciones. Si no existen datos comparables
o se desconoce si toda la evidencia se conserva, sigue con nativo. La CLI
recomienda Gateway sólo desde un 30% de ventaja en bytes y con concesión
compatible; no activa nada ni autentica la declaración. Si recomienda
Gateway, usa el MCP concedido (`search` seguido de `slice` exacto sólo si
se necesita, u `output` para una captura existente). El compilador
`di context … --request` sólo genera la petición para el cliente elegido.
No uses el skeleton para editar sin consultar el original exacto. No
cambies configuración ni concedas nuevas operaciones para evitar un fallback.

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

### Registrar y evaluar intentos

```bash
pnpm --silent delivery gateway-evaluation < gateway-attempts.json
```

Entrada privada, esquema v1 en `context-gateway-evaluation.ts`; ejemplo
ejecutable en `delivery-context-gateway-evaluation.test.ts`. El comando
no abre sesiones, inspecciona el proveedor ni ejecuta tareas.

1. Preparar `comparison`, con el contrato `paired-comparison` de #198:
   misma tarea y oráculo por par, mismo SHA base, entorno, criterio, ventana
   y stream. Registrar inicio, fin y resultado de **cada** intento, incluido
   el fallido, cancelado o rehecho. Alternar orden por par. Usar dos informes
   separados: `gateway-enabled-unused` y `gateway-used`. No ocultar
   intentos de una tarea no aceptada.
2. Añadir `oracles` por `pairId` con IDs `GOLD-*` predeclarados. En
   `attempts`, enlazar `attemptId` + `observationId` con el intento de
   `comparison`. Registrar `quality` con gold recuperado, escapes y
   referencias/digests de tests y QA, o `null` si no observados. Una
   aceptación declarada requiere que el intento final termine, recupere
   todo el gold, no tenga escapes y pase tests y QA. Una pérdida de
   aceptación bloquea el comparativo de bytes, aunque la respuesta sea
   menor. Las referencias no autentican los artefactos: la revisión
   independiente se realiza fuera de este informe.
3. En `transport`, medir bytes UTF-8 efectivamente serializados y separar
   `promptBytes`, `catalogBytes`, `initializationBytes`, `requestBytes`
   y `responseBytes`. Incluir cada reenvío del catálogo o inicialización
   **si** se observa; no prorratear facturación a partir de este registro.
   Añadir `toolCalls`, `gatewayCalls`, `rereads`, `toolFailures` y
   `toolWallMs` (suma de duraciones observadas, no tiempo activo ni
   latencia del modelo). Si el host no expone el transporte completo,
   declarar `transport: null`. En un fixture declarar
   `kind: "offline-fixture"`; en el host, `kind: "host-observation"`.
4. Reportar uso en el stream original, sin sumar streams ni contar
   reasoning dos veces. Si no hay uso atribuible al intento, mantener
   `usageEvidence: null` y medidas de proveedor con `coverage: "unknown"`
   y `observedLower: null`. Un agregado de myopencode sólo describe la
   tarea; no lo repartas entre intentos. Para consumir historial sellado
   #186 del intento, añade a `usageEvidence` el bloque
   `snapshot: { attemptNumber, planDigest, history }`, deja las medidas
   de proveedor de entrada desconocidas y usa `scope: "attempt"`,
   `evidence.reference` igual a `bindingRef` y `evidence.digest` igual al
   digest de la última revisión. Se verifica el historial, alcance
   explícito, run, tarea, ventana y stream, sin sumar revisiones o
   fuentes. Los subtotales permanecen `partial`; dinero se proyecta en
   microUSD sólo si la conversión es exacta. Una observación externa
   explícita sin snapshot es una declaración no verificada incluso si
   tiene recibo. No publicar estos JSON ni sus historiales.

El informe muestra resultados por intento, totales por tarea y razones
de bytes por tarea aceptada; el numerador incluye también tareas no
aceptadas e intentos fallidos. No emite esa razón con cobertura de
intentos incompleta, transporte faltante, pérdida de aceptación o
parejas incoherentes. Mantiene el comparador de #198/#311 para uso de
proveedor en dimensiones separadas. Un número en `estimatedInputTokens`
es sólo la heurística UTF-8/4, no representa facturación ni da permiso
para iniciar el piloto.

### Corte de instrumentación por intento (#271)

Comparación local del fixture con `tools/list` e inicialización del SDK,
con dos concesiones MCP separadas (source-only y output-only);
no se simula la exposición del cliente OpenCode. Proceso Node 26.15.1.

| Caso | Nativo normal | Nativo acotado | Nativo normal con Gateway sin usar | Gateway mínimo | Gateway con relectura |
| --- | ---: | ---: | ---: | ---: | ---: |
| Frontend pequeño | 1097 | 937 | 3910 | 4688 | 5923 |
| Backend grande | 8544 | 1243 | 11357 | 5942 | 7297 |
| Log concluyente `pass` | 30989 | 1054 | 32203 | 5042 | 8260 |
| Log concluyente `fail` | 30917 | 1019 | 32131 | 4853 | 7882 |

Cada cifra es bytes de fixture, incluida la parte observada de catálogo e
inicialización. Fuente: 7/7 líneas gold, cero escapes o slices inválidos.
Source-only añadió 2813 B de catálogo; output-only, 1214 B. La
inicialización no cambió en este SDK. `p50Ms` / `p95Ms` de SDK son
descriptivos con `n` por variante (1–3 llamadas); no estiman colas del
IDE. El comparador nativo acotado de logs simula búsqueda TAP y lectura
de metadatos estructurados; cuando están disponibles, fue más barato
que Gateway también en logs largos. Gateway sí ganó frente a transferir
la captura íntegra. En logs `unknown` se excluye el ahorro y se mantiene
el fallback, aunque el JSON compactado sea más corto. Quedan por medir
los comparadores efectivos y su overhead en el OpenCode habitual.

No se ejecutó el piloto: sigue pendiente comprobar la concesión del
cliente habitual y una observación sin inferencia (#270), así como el
presupuesto y un guard efectivo para el modelo/API autorizados. Los
tokens, el coste y la aceptación comparables reales siguen desconocidos.
En la comprobación de PC1 del corte, la API habitual devolvió
`contextGatewayObservation.status: "not-configured"` y
`quotaObservation.status: "not-configured"`; es una observación puntual,
no una prueba de qué herramientas anuncia el cliente.

### Piloto de suscripción y atribución por intento

[OpenCode documenta](https://opencode.ai/docs/providers/#chatgpt) el acceso
mediante una suscripción ChatGPT y distingue esa conexión de una clave API.
La salida local `opencode auth list --format json` puede mostrar una conexión
OAuth sin exponerla aquí, pero su presencia no acredita que la sesión piloto
esté vinculada a esa conexión, que pertenezca a la cuenta autorizada ni que
una petición vaya a consumir exclusivamente la suscripción. El catálogo de
modelos tampoco confirma esa vinculación. El selector `auth switch` cambia
la cuenta activa: no usarlo como consulta ni modificar la sesión de otro agente.
No publicar etiquetas, identificadores, credenciales ni datos de cuenta.

Para observar límites de la suscripción mediante el lector existente, DI
requiere el ejecutable **nativo** Codex oficial instalado y confiado por el
operador, su ruta absoluta canónica y SHA-256, además de autenticación local
previamente establecida. La [documentación oficial de Codex](https://developers.openai.com/codex/cli/)
describe instalación e inicio de sesión; el operador decide si instalarlo.
El procedimiento concreto de lectura aislada, sus límites y el tratamiento de
errores están en [quota-codex-read](delivery-cli.md).
No instalar ni seleccionar credenciales automáticamente. El lector devuelve
una proyección declarada y no confirma por sí solo que un turno de OpenCode
se vincule a esa cuenta, ni constituye un guard de gasto o de ejecución.
La ausencia del binario bloquea ese lector, no las pruebas independientes.

La autorización de una única prueba sin gasto adicional no es una prueba de
cuota ni de un guard efectivo. Antes de inferencia se requiere evidencia
compatible y actual de identidad, ruta real, límite y guard aplicable, junto
con los requisitos pendientes de #250 y #241. En ausencia de cualquiera,
no lanzar la prueba ni cambiar transporte o facturación. Registrar cada
intento y el estado de tests y QA; tokens, coste y aceptación no verificados
permanecen desconocidos. La heurística de bytes no es facturación y una
comparación offline no demuestra ahorro en una tarea real.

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

### Visor local de una evaluación vinculada (#387)

Con la versión compatible de DI y el directorio privado opcional
`nativeTapObservationDir` ya configurado (véase
[extracción TAP nativa](context-gateway-output.md)), el operador puede publicar
**solo el resumen derivado** de una evaluación de host con la CLI:

```bash
DI_NATIVE_TAP_OBSERVATION_DIR=/ruta/privada/preexistente \
  pnpm --silent --filter @di/api exec node --import tsx src/delivery-cli.ts \
  gateway-evaluation-observe --execute < gateway-attempts.json
```

El comando `gateway-evaluation` sin escritura sigue intacto. La nueva variante
rechaza `offline-fixture`; considera `host-observation` una declaración del
operador, no una prueba independiente. Valida el mismo contrato de comparación
(identidad, alcance, evidencia y cobertura), luego descarta todos los
identificadores, digests, referencias, registros y detalles por intento. Solo
guarda conteos, modo, estado, regresión y representación global de ambos
brazos cuando existe una comparación aceptada por el evaluador. Incluye la
sobrecarga de catálogo, inicio, relecturas y fallos; el recuento de vínculos
#186 es parcial, no implica que exista un valor de consumo. No copia valores
de tokens, dinero, prompts ni resultados de QA. No inicia ningún agente.

El archivo `linked-evaluation-observation.json` tiene el mismo límite de
1024 bytes, UID, modo 0600, directorio dedicado 0700, escritura atómica y
vigencia de dos minutos que la observación TAP. Los dos nombres fijos
coexisten sin sobrescribirse; ambos escritores validan el fichero hermano y
rechazan otros nombres o contenido no válido. Actualizar conjuntamente
CLI/API a la misma versión verificada antes de activar la nueva salida:
escritores antiguos de TAP rechazarán el nuevo archivo de forma segura.
No eliminar historiales ni relajar guardas. El API y #agentes muestran
únicamente el último resumen local vigente; en remoto, no se expone.
Sin datos compatibles, cobertura o aceptación declarada no se calcula
comparación por tarea. No es un histórico, ni acredita ahorro facturado.
