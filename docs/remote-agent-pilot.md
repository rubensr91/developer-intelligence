# #250: piloto remoto de creación y asignación de sesión

Este corte permite a Dot crear **una sesión nueva** en el servicio OpenCode
compartido que el operador haya aprobado, y encolar una tarea fija de
programación. No es aún ejecución remota de un modelo ni una prueba de
resultado de desarrollo. No conecta nuevas herramientas a ChatGPT, no abre
un puerto, no modifica los agentes existentes ni permite comandos, rutas,
modelos, prompts o textos arbitrarios procedentes del buzón. El worker de
diagnóstico existente sigue siendo el único consumidor V2–V4.

## Contrato y alcance

El adaptador por defecto se fija a OpenCode **2.6.7**; el contrato se revisó
en el [OpenAPI del tag exacto](https://github.com/anomalyco/opencode/blob/e78283a2217c8c7501c5b45a4687ab1781f8e8c2/packages/protocol/openapi.json)
y los [handlers del servidor](https://github.com/anomalyco/opencode/blob/e78283a2217c8c7501c5b45a4687ab1781f8e8c2/packages/server/src/handlers/session.ts).
La API admite ID de sesión y mensaje elegidos por el cliente, ubicación
explícita, metadata y reglas de permiso, y `resume: false` para encolar sin
arrancar el agente.

**2.7.0** se admite sólo al seleccionar explícitamente esa versión en una
concesión nueva v2. Revisión offline del [tag exacto 0bca64a](https://github.com/anomalyco/opencode/tree/0bca64a044e2313bc4120aabb9b7eef995dcee1c):
contratos de [sesión](https://github.com/anomalyco/opencode/blob/0bca64a044e2313bc4120aabb9b7eef995dcee1c/packages/core/src/plugin/skill/opencode/api/session/index.md),
[prompt](https://github.com/anomalyco/opencode/blob/0bca64a044e2313bc4120aabb9b7eef995dcee1c/packages/core/src/plugin/skill/opencode/api/session/prompt.md)
e [inbox](https://github.com/anomalyco/opencode/blob/0bca64a044e2313bc4120aabb9b7eef995dcee1c/packages/core/src/plugin/skill/opencode/api/session/inbox.md).
La [implementación](https://github.com/anomalyco/opencode/blob/0bca64a044e2313bc4120aabb9b7eef995dcee1c/packages/core/src/session/session.ts#L173-L213)
omite el wake/poke al admitir con `resume:false` y la
[prueba upstream](https://github.com/anomalyco/opencode/blob/0bca64a044e2313bc4120aabb9b7eef995dcee1c/packages/core/test/session-prompt.test.ts#L1297-L1310)
comprueba ese comportamiento. La concesión v2 liga la revisión del contrato
y versión exacta a la identidad del servicio y a sus demás pins. Una
concesión v1 de 2.6.7 no puede reutilizarse en 2.7.0 ni viceversa; no se
migra automáticamente. No se admite otro release ni un sufijo de versión.
Esto es compatibilidad de código revisado y fixtures de DI, no prueba del
binario instalado ni de una ejecución real. Antes de armar un piloto real
2.7.0 hay que verificar el binario confiado y la semántica real en un
entorno aislado (sin credenciales de proveedor ni inferencia), y obtener
consentimiento local específico.

- Se requiere una concesión **local, explícita, de un solo uso** y una
  carpeta nueva, separada del checkout y de los directorios de secretos. Se
  materializa una prueba sintética sin dependencias (una función pura de
  suma y sus tests). No hay instrucciones remotas variables.
- Se fija el estado físico privado del journal, configuración y refs del
  buzón, workspace y contenido de fixture, identidad del binario y servicio
  compartido. Se verifica el proceso real y socket aceptado antes de enviar
  credenciales; no se arranca, reinicia ni detiene el servicio compartido.
- V4 solo admite `agent-pilot-request` con request literal
  `di-agent-create-queue-pilot`, `grantId` UUID de la concesión y `messageId`
  derivado de ella. El resto del binding es el del buzón previamente
  aprobado. TTL <=15 minutos y dentro de la concesión (30 minutos). El
  worker vuelve a verificar la PR y la solicitud exacta antes de cada
  escritura. No se ejecuta por recibir una pregunta V1, V2, V3 o un issue.
- La capacidad, cooldown y journal son los existentes; se reserva la
  identidad del mensaje y el resultado **antes** de crear una sesión. El
  marcador duradero de un solo uso se crea antes del primer POST. Rechaza
  el piloto cuando hay 20 o menos plazas disponibles: se reservan para
  diagnósticos. No se resetea, elimina ni renueva un journal por el piloto.
- Se comprueba ausencia previa del ID aleatorio, se crea una sesión sin
  padre, con ubicación y metadata exclusivas de la fixture y todas las
  herramientas denegadas. Se relee y verifica la identidad, ubicación,
  permisos, marca y ausencia de trabajo activo antes del segundo POST.
  Solo se encola el texto fijo con `resume:false`; se comprueba recibo con
  ID de mensaje y sesión exactos. En 2.7.0, se lee además el inbox de
  esa misma sesión y se exige un único item igual al recibo, y se verifica
  otra vez la identidad y ausencia de trabajo activo de la sesión. Si
  desaparece, cambia, hay otro item o se pierde la comprobación,
  `created-queue-unknown`, sin un nuevo POST. La lectura no garantiza que
  otro actor local no ejecute la sesión más tarde. No se llama a
  `/generate`, ejecución ni reanudación. Los permisos de sesión no se
  declaran sandbox del SO.
- El resultado V4 correlacionado distingue `queued`,
  `created-not-queued`, `created-queue-unknown`, `creation-unknown`, y
  `blocked`. No se repite una operación cuyo efecto sea incierto. Solo una
  referencia opaca de sesión, estados y fecha; nunca IDs crudos, paths,
  título, contenido o claves. `modelStartRequested:false`,
  `executionAuthorized:false`, `developmentResult:null` son obligatorios.
  Una entrega en cola no demuestra que un agente esté activo ni que haya
  realizado el desarrollo. Los registros V4 se omiten del histórico V1/V2.

## Activación local voluntaria

Necesita una release de DI que incluya este corte, el worker de diagnóstico
supervisado sano, un servicio OpenCode 2.6.7 (por defecto) o 2.7.0
(explicitado tras la verificación descrita) compartido comprobado y un
buzón **privado borrador con más de 20 plazas efectivas y menos de 80
comentarios observados** (los límites de V4 no cambian con este corte). Si la reserva está agotada,
resolver antes la rotación explícita de #169; no eliminar comentarios,
marcadores o journals para eludirla. No arrancar un segundo worker.

Desde la raíz del checkout, con dependencias congeladas instaladas, el
operador revisa el alcance. El comando prepara una carpeta nueva y una
concesión privada, comprueba el servicio en loopback y **no** usa GitHub ni
infiere. Sustituir `BASE_REF` y `HEAD_REF` por las dos refs reales previamente
aprobadas. El descriptor es el del servicio compartido, no un túnel público.

```bash
STATE="$(realpath "${XDG_STATE_HOME:-$HOME/.local/state}")"
install -d -m 700 "$STATE/di-pilot-workspaces"
WORKSPACE="$STATE/di-pilot-workspaces/pilot-$(date +%s)"
(
  cd apps/api
  node --import tsx ../../.github/scripts/di-remote-agent-pilot.mjs \
    --arm --config "$STATE/di-relay/relay.json" \
    --state-dir "$STATE/di-diagnostics" \
    --workspace "$WORKSPACE" --descriptor "$STATE/opencode/service.json" \
    --binary "$(realpath "$(command -v opencode)")" \
    --base-ref BASE_REF --head-ref HEAD_REF
)
```

Para la variante 2.7.0 ya verificada por el operador, añadir al mismo
comando `--engine-version 2.7.0`. La omisión sólo admite 2.6.7. No
usar la opción para saltar el requisito de binario/scope/identidad o
capacidad; un journal con reserva preventiva sigue bloqueando V4.

La salida `local-agent-pilot-armed` contiene `requestId`, `grantId`,
`expiresAt`. Estos son identificadores opacos para correlación, no una clave.
Comparte exclusivamente esos campos con Dot para que emita una solicitud V4
exacta y vigente. No publiques el JSON privado, descriptor, registro o
credenciales. El worker nuevo descubre la concesión local en su siguiente
sondeo; si todavía corre un release antiguo, actualizar DI de forma normal
sin reiniciar OpenCode ajeno. **No** se activa mediante `git pull` por sí
solo. Ninguna solicitud se envía al armar.

La concesión se puede revocar ejecutando (desde `apps/api`):

```bash
node --import tsx ../../.github/scripts/di-remote-agent-pilot.mjs \
  --revoke --state-dir "$(realpath "${XDG_STATE_HOME:-$HOME/.local/state}/di-diagnostics")"
```

El marcador exclusivo compite con el consumo; si gana el consumo ya no
puede deshacer el POST en curso. El grant caduca y el piloto es de una sola
prueba; no reutilizar ni borrar su marcador. Una renovación requiere otro
pilot/grant revisado explícitamente. Los errores se registran sin datos
crudos, y no se reintentan automáticamente.

## Qué falta para cerrar el piloto

Los tests offline comprueban transporte, permiso local, reserva antes de
mutación, identidad, correlación, expiración, capacidad, replay e
incertidumbre. Falta prueba real del servidor del operador desde la
conversación móvil. La segunda fase debe mediar las solicitudes reales de
modelo, con presupuesto/token máximo verificable, aislamiento y cancelación
comprobados (#83–86), además de comprobar resultado de desarrollo/tests. No
se permite `resume:true` como atajo: el servicio compartido no garantiza un
límite de inferencia ni un sandbox de SO solamente mediante el contrato de
sesión. No cerrar #250 ni #241 por esta entrega parcial, CI o un recibo de cola.

### Segundo corte: mediación de una sola llamada (sin activación)

La llamada `session/generate` de OpenCode 2.6.7 tampoco es un límite de gasto:
[su implementación exacta](https://github.com/anomalyco/opencode/blob/e78283a2217c8c7501c5b45a4687ab1781f8e8c2/packages/core/src/session/generate.ts)
usa [reintentos del modelo](https://github.com/anomalyco/opencode/blob/e78283a2217c8c7501c5b45a4687ab1781f8e8c2/packages/core/src/model-retry.ts)
y el límite de salida viene del catálogo. No se convierte la cola V4 en
`resume:true` como atajo. El segundo corte `pilot-inference.ts` prepara una
mediación de **una llamada máxima**, con tarea fija y sin reenviar contexto,
archivos, herramientas, URL o argumentos del IDE:

- Admisión conservadora por modelo, tarifa superior aprobada, límite de
  contexto completo como techo de entrada (no una estimación engañosa),
  salida <=256 tokens, coste microUSD entero redondeado hacia arriba y tiempo
  limitado. No admite precio desconocido, caducado o dimensiones no acotadas;
  requiere verificar independientemente tarifa, límites y desactivación de
  razonamiento/herramientas. No usa datos de la cuenta en CI.
- Exige reserva **ya despachada** del ledger local (#74) vinculada a los digests de plan de entrega y de broker,
  autorización, sesión, intento, generación y recursos **antes** de hacer el único
  envío. El callback de la futura integración debe demostrarlo con el
  journal protegido; una afirmación recibida por relay no concede autoridad.
  La función de transporte rechaza invocación directa sin esa reserva y
  no reintenta aunque la respuesta o cancelación sea incierta. El máximo
  se conserva ante incertidumbre; no se liquida automáticamente.
- Wire construido para el [endpoint oficial Chat Completions de Go](https://opencode.ai/docs/console/gateways),
  sin redirecciones, ID de conversación estable, request cerrado y respuesta
  acotada. Un único secreto de inferencia de mínimo alcance tendría que
  aprovisionarse expresamente en el broker local; nunca usar la clave GitHub
  del relay ni buscar las credenciales de otro agente. La función no se
  conecta a ningún proceso ni herramienta por defecto. Se mide el cargo
  reportado y el precio de lista separadamente, sin inferir consumo de la
  asignación Go ni tratar un cargo desconocido como cero. Los presupuestos
  de Console no limitan el uso incluido en Go y se comprueban al iniciar
  solicitudes; por eso no sustituyen la reserva de tokens por tarea.
- Solo acepta una propuesta textual de la función pura `sum` que encaje
  en una gramática cerrada. Se descartan código inesperado, herramientas,
  falta de uso, respuesta truncada y sobreconsumo; no se evalúa código del
  modelo ni se declara que hayan pasado tests independientes.

La función es una base del adaptador, **no una ruta de ejecución habilitada**.
Falta conectar el supervisor/ledger duradero, comprobar aislamiento de red
exclusivo hacia el broker y cancelación del motor local (#84), elegir y
aprobar un modelo/tarifa real, y ejecutar la prueba desde la misma conversación.
El OpenCode compartido puede tener plugins y rutas de proveedor ajenas, por lo
que no se usa un simple cambio de modelo como prueba de mediación completa.

### Tercer corte: consumo protegido de una reserva real de DI

`PrivateDeliveryStore.claimPilotInference` consume de manera durable **una
reserva de implementación ya registrada como despachada** en el ledger #74.
El operador local confirma el digest del broker, y la autoridad del catálogo
privado debe coincidir con una aprobación de plan todavía vigente. Se liga
la reclamación a la reserva, generación, tarea, intento, run, referencia de
sesión, ambos digests de plan, aprobación y los recursos máximos exactos.
El marcador inmutable bajo el lock de autoridad impide otro consumo aunque
cambie el digest del broker o se reabra el proceso. No se liquida el ledger
ni se considera que la API externa haya recibido la solicitud.

`verifyPilotInferenceClaim` vuelve a comprobar el marcador y la aprobación,
la fase del ledger y su versión exacta justo antes de I/O; una cancelación,
revocación, expiración o evento nuevo bloquea la solicitud futura. El
presupuesto de pared disponible es el remanente de la reserva real, no se
reinicia al reclamarla. El broker exige esta revalidación a través de su
supervisor local y no tiene un `fetch` de producción por defecto. Un claim
no demuestra el aislamiento de OpenCode ni la evidencia de tarifa, que
continúan siendo gates independientes. No se denomina a la fixture una
prueba de ejecución real ni se habilita ninguna ruta remota de inferencia.
