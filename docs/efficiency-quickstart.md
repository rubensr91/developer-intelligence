# Guía rápida: controla el trabajo de tus agentes y prepara mejor su contexto

Developer Intelligence (DI) es independiente del IDE. Mantén tu flujo de
OpenCode u otro cliente y utiliza DI para observar el trabajo, decidir qué
requiere atención y preparar contexto local más preciso. Esta guía no
activa agentes, no llama a modelos ni utiliza credenciales.

## 1. Qué mirar en el centro de agentes

Si DI ya está arrancada, abre `http://127.0.0.1:4200/#agentes`. La
[Bandeja de atención](agent-console.md) distingue alertas de registro,
sesiones externas, tareas importadas y simulaciones. Empieza por las
preguntas pendientes, fallos reportados y pérdida de observación. Un
heartbeat caducado o un estado desconocido **no** significa que la sesión
esté parada, ni que se haya resuelto una pregunta. El ACK de una solicitud
tampoco es prueba de parada. No uses un control si la capacidad real del
adaptador no está acreditada y autorizada.

| Vista | Qué seleccionar | Cómo interpretar |
| --- | --- | --- |
| Detalle de una sesión externa | Sesión, stream y dimensión de consumo normalizado; guardar límite local | Solo el subtotal observado de esa sesión, no el de otras tareas/agentes. |
| Consumo por tarea importada | Tarea de origen, stream, dimensión y límite local | Origen de la evidencia, sin vincular automáticamente a sesión, rol o ejecución. |
| Bandeja de atención | Presupuestos locales de sesión o de tarea importada | Avisos separados: 70 %, 90 % y 100 %. Guardar/quitar actualiza la vista; no se transmite el límite al proveedor. |
| Eficiencia de caché observada | Stream normalizado y agregado/modelo nombrado | Lecturas de caché / (entrada no cacheada + lecturas + escrituras), solo con campos completos observados. No mide porcentaje de peticiones ni ahorro en dinero. |

No sumar streams `native` y `go`: pueden solaparse. Tokens y microUSD son
dimensiones distintas (1 USD = 1 000 000 microUSD). En el móvil el editor
conserva el límite entero microUSD y muestra equivalencia exacta en USD
(por ejemplo, 1 microUSD = 0.000001 USD); un ID de tarea abreviado conserva
su identidad completa accesible y como clave. Precio de lista, cargo
observado, consumo de allowance y coste estimado tampoco son aditivos;
ninguno certifica saldo restante o factura. Un cero observado es válido;
un dato desconocido no es cero. Si la cobertura es parcial/indeterminada,
un subtotal que supera un umbral es una cota inferior, no un total real.
Por debajo de 70 % no se garantiza margen. La lectura de métricas de
tareas no demuestra frescura de ejecución. Las alertas son asesoras:
**no** son límites duros, no bloquean peticiones ni cancelan automáticamente.

En el stream directo `opencode-input-output` de la versión 2.6.6 se observa
un subtotal de entrada/salida visible, no un total normalizado; por eso DI
no evalúa presupuestos ni calcula ratio de caché con ese subtotal. Más
detalle: [presupuestos](budget-observation.md),
[caché](cache-efficiency.md) y [contrato OpenCode](opencode-usage-contract.md).

La [ocupación de contexto](context-occupancy.md) no es el consumo acumulado
ni la ventana disponible. En OpenCode 2.6.6 la ruta experimental de
ocupación **no es apta para una autorización solo de metadatos**, incluso
con `includeText=false`: pueden quedar fragmentos, nombres, comandos,
rutas y referencias privadas. DI no realiza esa consulta real ni inventa
un porcentaje de ocupación. Los contratos de timeline y
[conformidad de adaptadores](adapter-conformance.md) se han probado con
fixtures sintéticas: no acreditan capacidades reales de OpenCode, ACP o
Codex, no activan comandos ni verifican enforcement. No confundir la
prueba de un turno sintético con una sesión instalada.

La [revisión fijada de formularios/permisos OpenCode 2.6.6](opencode-question-metadata.md)
también da no-go para lectura real metadata-only: lista/detalle devuelven
contenido privado. Además, rechazar un permiso puede rechazar **en lote**
otros permisos de la misma sesión y mensaje de origen, incluidos
standalone sin mensaje. No es un rechazo de una sola petición; DI no
habilita aquí lectura, respuesta, denegación ni aprobación real.

**Prueba de interfaz sin agentes reales.** Desde la raíz de DI, si ya
tienes las dependencias congeladas y Chromium de Playwright instalado,
ejecuta:

```bash
pnpm --filter @di/web exec playwright test \
  e2e/agent-attention.spec.ts e2e/agent-budget-attention.spec.ts \
  e2e/agent-task-budget-attention.spec.ts e2e/agent-cache-efficiency.spec.ts
```

Estas pruebas arrancan solo el frontend de prueba, en loopback puerto 4310 (debe estar libre),
con API simulada y egress bloqueado. En el caso de tarea, 100 tokens de
subtotal sobre un límite de 100 generan el aviso del 100 %, pero no una
parada. En el caso de caché, 20 lecturas sobre 125 tokens de entrada
producen 16 %; si faltan campos, el ratio no se muestra. Son datos ficticios.
Puedes añadir `--headed` para observar la prueba; no necesitas conectar
el PC, relay, OpenCode ni un proveedor. Si Chromium no está instalado,
omite esta prueba hasta que prepares ese requisito local explícitamente.

## 2. Activar métricas reales de tareas (solo si decides hacerlo)

Sin una fuente privada aprobada, la UI puede mostrar «no configurado»;
eso no prueba que ninguna IA esté trabajando. DI no instala ni activa el
colector de myopencode. Cuando tengas un directorio de eventos v1 existente,
canónico, local, propietario de tu UID y privado (0700/0600), revisa
[importación de métricas](metrics-import.md). **Solo después de autorizar
esa lectura**, selecciona la ruta existente mediante `DI_TASK_METRICS_DIR`
antes de arrancar la API propia. No selecciones datos ajenos ni una carpeta
global.

Si utilizas el [supervisor local](reconcile.md), añade al comando que tú
ya autorizaste `--task-metrics-dir PATH` sustituyendo PATH por esa ruta
canónica y dedicada. Requiere un release validado con el endpoint #186 y
un relanzamiento explícito del supervisor actualizado. No se hereda de una
variable ambiente al omitir el flag, no se activa en un supervisor ya
ejecutándose y no se transmite al navegador. No reinicies ni autorices
otros procesos solo por recibir esta guía.

La renovación de diagnósticos del relay
[B.1–B.3](diagnostic-rotation-store.md) prepara, valida y conserva evidencia
offline; no verifica el retiro real del worker anterior, no activa otro ni
garantiza continuidad tras agotar el buzón. B.4 operativo sigue pendiente.

La [previsualización de vínculo por tarea](task-usage-link.md) comprueba
una declaración explícita de origen y destino, digests y revisiones,
sin aplicarla. No acredita asociación por el origen, frescura ni
atribución a run/actor; la API/UI siguen mostrando consumo importado
sin vincular. Ni fechas, ni título o modelo bastan para unir sesiones.

## 3. Probar contexto compacto con evidencia obligatoria (fixture local)

Desde la raíz de DI, con dependencias ya instaladas. Usaremos Bash, Node
y Git local en Linux/POSIX. No se consulta tu repositorio de trabajo: se crea otro
temporal, sin remoto, con un archivo ficticio. Usa una terminal dedicada y mantenla abierta
para conservar las variables.

```bash
cd apps/api
umask 077
D="$(realpath "$(mktemp -d)")"
R="$D/repo"
mkdir -m 700 "$R" "$D/share"
mkdir -p "$R/src"
export D R
fixture_git() {
  env -i PATH=/usr/bin:/bin LC_ALL=C GIT_CONFIG_NOSYSTEM=1 \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
    git -C "$R" -c core.hooksPath=/dev/null "$@"
}
fixture_git init -q --initial-branch=develop --object-format=sha1
printf 'export const greeting = "Hola, café";\n' > "$R/src/example.ts"
fixture_git add src/example.ts
fixture_git -c user.name='Synthetic Fixture' \
  -c user.email='fixture@example.invalid' commit -qm 'Synthetic fixture'
REV="$(fixture_git rev-parse HEAD)"
export REV
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const { D, R, REV } = process.env;
const revision = {algorithm:'sha1', hash:REV};
const source = readFileSync(R + '/src/example.ts');
const contentSha256 = createHash('sha256').update(source).digest('hex');
const task = {
  taskId:'TASK-DEMO', revision, objective:'Revisar el saludo y su acento',
  requirements:[{id:'REQ-DEMO',text:'Conservar café y la línea completa'}],
  focusPaths:['src/example.ts'],
  requiredEvidence:[{path:'src/example.ts',revision,startLine:1,endLine:1,contentSha256}]
};
const selection = {schemaVersion:1,checkout:R,allowedPrefixes:['src'],maxOutputBytes:4096,task};
const checkpoint = {schemaVersion:1,taskId:task.taskId,revision,maxOutputBytes:4096,
  objective:task.objective,requirements:task.requirements,
  restrictions:[{id:'RES-DEMO',text:'No llamar a modelos'}],
  decisions:[],evidence:[],failures:[],
  openQuestions:[{id:'Q-DEMO',text:'¿Se conserva el acento?'}],
  nextStep:{text:'Revisar la línea declarada',requirementIds:['REQ-DEMO'],evidenceIds:[]}};
writeFileSync(D+'/selection.json',JSON.stringify(selection));
writeFileSync(D+'/checkpoint-input.json',JSON.stringify(checkpoint));
JS
node --import tsx src/context-checkpoint-cli.ts --build \
  < "$D/checkpoint-input.json" > "$D/checkpoint.json"
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const D=process.env.D;
const read=name=>JSON.parse(readFileSync(D+'/'+name,'utf8'));
writeFileSync(D+'/compact-request.json',JSON.stringify({
  schemaVersion:1,selection:read('selection.json'),maxExportBytes:4096,
  checkpoint:read('checkpoint.json')
}));
JS
node --import tsx src/mcp-cli.ts --preview-compact-context \
  < "$D/compact-request.json" > "$D/preview.json"
node --import tsx src/mcp-cli.ts --preview-compact-context-audit \
  < "$D/compact-request.json" > "$D/audit.json"
node --import tsx src/mcp-cli.ts --prepare-compact-context \
  < "$D/compact-request.json" > "$D/share/context-selection.json"
```

La ruta, revisión exacta y SHA-256 de la línea requerida pertenecen al
fixture. La evidencia obligatoria se conserva antes de los fragmentos
opcionales; si falta, es insegura, cambia la revisión o no cabe completa,
se bloquea. El checkpoint es una nota manual no verificada de relevo,
no un historial ni una prueba de éxito. Si cambia tarea, revisión,
objetivo o requisitos, no se admite. El techo de exportación incluye
checkpoint, render, envoltorio JSON y LF; no es una ventana de tokens.

**Pausa para revisar:** inspecciona el contenido de `preview.json`, el
checkpoint y trazabilidad completa de `audit.json`, y el resumen
`share/context-selection.json` dentro del temporal `$D`. Comprueba los
hashes, el alcance, las notas y el tamaño. Solo si apruebas esos bytes para
una exportación local, ejecuta:

```bash
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
const D=process.env.D;
const summary=readFileSync(D+'/share/context-selection.json');
const preview=readFileSync(D+'/preview.json');
const audit=JSON.parse(readFileSync(D+'/audit.json','utf8'));
const meta=JSON.parse(summary);
const sha=b=>createHash('sha256').update(b).digest('hex');
assert.equal(sha(preview),meta.compactExport.outputSha256);
assert.equal(sha(preview),audit.outputSha256);
assert.equal(sha(summary),audit.summarySha256);
assert.equal(preview.length,meta.compactExport.exportBytes);
assert.ok(preview.length<=4096);
console.log({bytes:preview.length,requiredEvidence:meta.requiredEvidence,actualTokenSavings:meta.actualTokenSavings});
JS
PIN="$(sha256sum "$D/share/context-selection.json" | awk '{print $1}')"
export PIN
node --import tsx src/mcp-cli.ts --export-reviewed-compact-context "$PIN" \
  < "$D/compact-request.json" > "$D/export.json"
cmp "$D/preview.json" "$D/export.json"
```

`cmp` sin diferencias comprueba que la salida local coincide exactamente
con la revisada. En esta fixture se verificaron 950 bytes UTF-8 y un rango
obligatorio completo; no son tokens medidos. Un pin no sustituye la decisión
humana; ni preview ni
exportación transfieren código a ningún IDE o proveedor. Las salidas son
privadas; no subirlas a Git, logs u otros canales. Se conserva también el
[modo anterior de pack completo](mcp-context-selection.md).

## 4. Consultar solo metadatos vía MCP, sin IDE ni modelo

En la misma terminal, tras la revisión anterior, prueba un cliente MCP
stdio sintético que solo consulta la carpeta de resumen:

```bash
node --input-type=module <<'JS'
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import assert from 'node:assert/strict';
const transport = new StdioClientTransport({
  command:process.execPath,args:['--import','tsx','src/mcp-cli.ts','--serve'],
  env:{DI_MCP_ENABLED:'true',DI_MCP_CONTEXT_DIR:process.env.D+'/share',
    DI_MCP_CONTEXT_SHA256:process.env.PIN}
});
const client = new Client({name:'synthetic-guide',version:'1'});
try {
  await client.connect(transport,{timeout:10000});
  assert.deepEqual((await client.listTools()).tools.map(t=>t.name),['context_selection']);
  const result=await client.callTool({name:'context_selection',arguments:{}});
  assert.ok(!result.isError);
  const m=result.structuredContent;
  assert.equal(m.rawContentShared,false);
  assert.equal(m.executionAuthorized,false);
  assert.ok(m.compactExport.checkpointIncluded);
  console.log({coverage:m.coverage,bytes:m.compactExport.exportBytes,
    evidence:m.requiredEvidence,rawContentShared:m.rawContentShared});
} finally { await client.close(); await transport.close(); }
JS
```

La herramienta no lee el checkout, no acepta rutas ni consultas libres, no
devuelve código, checkpoint ni audit, y está limitada a un resumen fijo
de 2 KiB y 32 consultas válidas por proceso. El pin verifica ese resumen en
cada llamada. Una nueva selección requiere revisión y nuevo pin; devolver
metadatos históricos no prueba frescura. No habilites un cliente IDE real
si no has decidido qué datos puede recibir/reenviar y no compartas los
artefactos privados. La activación/piloto de OpenCode y cualquier envío a
un proveedor requieren consentimiento específico separado.

Al terminar esta prueba puedes eliminar **solo** el directorio temporal
`$D` que acabas de crear, una vez comprobado cuál es.

## 5. Elegir y comparar sin adivinar

El [asesor offline de modelos](model-recommendation.md) acepta un catálogo
versionado de precios de lista y evidencia comparable declarada por el
operador. Con datos completos puede recomendar el menor coste estimado
que cumpla calidad, capacidades y presupuesto; con evidencia insuficiente,
obsoleta o incomparable se abstiene. No consulta tarifas actuales, no
recomienda por popularidad y no cambia tu modelo. No confundir una
estimación de precio de lista con cargos o allowance.

La [comparación offline de pares](paired-comparison.md) usa observaciones
explícitas de baseline y estrategia candidata para tareas/revisiones y
criterios comparables, un único stream y dimensiones separadas. Cuenta
también intentos fallidos y retrabajo. Si faltan observaciones o las
condiciones no son comparables, muestra lo conocido y no inventa un delta,
un ganador o un porcentaje de ahorro.

Desde `apps/api` las dos CLI solo leen stdin, sin inferencia ni red.
Usa los ejemplos ficticios JSON completos de las guías enlazadas, guardados
fuera de Git en archivos privados. Primero puedes comprobar la ayuda:

```bash
node --import tsx src/model-recommendation-cli.ts --help
node --import tsx src/paired-comparison-cli.ts --help
```

Para usar después tus archivos revisados, la sintaxis es
`node --import tsx src/model-recommendation-cli.ts --stdin < private-candidates.json`
y `node --import tsx src/paired-comparison-cli.ts --stdin < private-pairs.json`.
Mantén el resultado privado. Verifica `status` (por ejemplo `abstain`,
`not-comparable` u `observed-only`): salida 0 no implica éxito de tarea,
calidad certificada o autorización de una petición.

Para estimar el efecto hipotético de caché, la
[calculadora offline de tarifas](cache-tariff.md) compara un slice
observado y una hipótesis sin caché con tarifas explícitas compatibles.
Desde `apps/api` este generador usa **solo datos ficticios**:

```bash
node --import tsx src/cache-tariff-synthetic-fixture.ts --emit | \
  node --import tsx src/cache-tariff-cli.ts --stdin
```

En el ejemplo, la estimación es 0,00034 USD frente a 0,00047 USD
hipotéticos, diferencia 0,00013 USD; no ahorro real ni factura. La
diferencia podría ser negativa. Sin evidencia/tarifa compatible se
abstiene, y cargo, allowance y ahorro causal permanecen desconocidos.

## Qué mejora realmente y cómo seguir

Para una tarea real futura, empieza con objetivo, requisitos y evidencia
imprescindible; no adjuntes toda la conversación o repositorio. Usa el
checkpoint solo cuando haga falta un relevo, revisa el resultado y decide
qué contexto compartir. Después mide tokens/coste **observados** por
tarea y stream, anotando aceptación, retrabajo y calidad antes de comparar
modelos.

Los [benchmarks sintéticos de contexto](context-render-benchmark.md) y
[de evidencia obligatoria](context-required-evidence.md) comparan bytes
y recuperación de líneas con etiquetas revisadas, no comprensión del
modelo. No se han medido ahorros reales de tokens ni costes, y una estimación
por bytes no demuestra ajuste a la ventana de un proveedor. No uses estos
resultados como garantía de ahorro o productividad.
