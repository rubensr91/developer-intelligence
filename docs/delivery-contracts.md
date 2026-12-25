# Contratos locales de entrega v1 (A1.1)

Primer corte del dominio de entrega multiagente, independiente del IDE. Los
contratos viven en `apps/api/src/delivery/contracts.ts` y reutilizan Zod ya
presente en el proyecto; no hay servicio, dependencias nuevas, almacenamiento,
llamadas de IA, CLI, conexión a motores ni rutas HTTP/MCP.

## Interfaces

| Tipo / kind de parseDeliveryDocument | Finalidad |
| --- | --- |
| SpecificationV1 / specification | REQ, AC, CT, versiones, entregables, exclusiones y preguntas/supuestos |
| TaskPlanV1 / plan | Referencias exactas de spec/policy, Git base, perfil, roles, alcance, puertas y límites, modo manual |
| EngineCapabilitiesV1 / capabilities | Declaración y observaciones de capacidad; son claims, no permisos |
| RunReceiptV1 / receipt | Correlación task/project/run/attempt, revisión, observación temporal, evidencias y métricas referenciadas |
| EvidenceRefV1 / evidence | Gate/slot/criterio, candidato/base exactos, digests de recipe/oracle/entorno/fixture/inventario/artefacto, conteos y estado reportado |

Las subentidades tienen prefijos de ID por tipo y son opacas en su ámbito.
Los prefijos de alcance son relativos, literales (subconjunto ASCII seguro);
no se resuelven ni se ejecutan. Los SHA Git incluyen algoritmo y longitud
exacta. Los hashes SHA-256 son hexadecimales minúsculos. Las fechas son UTC
ISO con milisegundos, los límites monetarios enteros seguros en microunidades;
`null` distingue falta de información, nunca cero. Las notas son cortas y
locales; no introducir datos de negocio, prompts, diffs, código ni secretos.

Usar `parseDeliveryDocument(kind, value)` para validar datos JSON ya
decodificados. Rechaza propiedades inesperadas, referencias duplicadas,
criterios huérfanos, referencias a entidades retiradas, incompatibilidad de
versión, números inseguros, fechas inválidas, Unicode inválido, profundidades
>16 y más de 20.000 nodos. Arrays de máximo 256 elementos; límite de trabajo
aproximado 256 KiB en representación decodificada (el límite exacto en bytes
del documento y la detección de claves duplicadas se aplican mediante
`decodeDeliveryJson` de A1.2, descrito más abajo). Se espera un árbol JSON de datos, no objetos vivos/proxies del motor.
Los errores públicos no devuelven contenido del documento. Los schemas
individuales sirven para composición interna; el punto de entrada aplica las
cotas previas.

`assertPlanReferences(spec, plan)` comprueba identidad/versiones, referencias
AC/GT/DEL, oracles y que las puertas obligatorias sean independientes. No
comprueba los digests ni concede permisos. Un documento estructuralmente
correcto puede contener claims falsos, alcance no autorizado, incógnitas
bloqueantes o un candidato que no existe. No autoriza despacho, lectura de una
referencia, aprobación, evaluación o merge; `pass` de un recibo es reportado,
no gate verificado. El digest y los registros puros de aprobación se implementan en A1.2;
catálogos y política efectiva A1.3; I/O y control de ficheros A1.4, descritos más abajo.

Las pruebas usan fixtures únicamente sintéticos FE/BE (retry de filtro y rango
de limit). Los hashes de fixtures son placeholders de forma, no commits o
evidencias reales. Ejecutar `pnpm --filter @di/api test` (o desde apps/api,
`node --import tsx --test src/delivery-contracts.test.ts` para el corte).
Ver [ADR-0001](adr/0001-multiagent-architecture.md) y
[ADR-0002](adr/0002-specification-traceability.md). No se ha ejecutado un motor
ni un piloto.

## A1.2: snapshots y aprobación local

`apps/api/src/delivery/snapshots.ts` añade el lector `decodeDeliveryJson(bytes)`
(UTF-8 estricto, hasta 256 KiB reales, sin BOM, sin claves duplicadas aunque
se escriban mediante escapes, sin surrogates aislados, sin propiedades
peligrosas de prototipo). El dominio solo admite enteros seguros en sintaxis
entera sin exponentes, fracciones ni -0. Se conservan las cadenas sin
normalización y el orden de arrays. El lector estructural usa el parser JSON
nativo para cadenas; límites de profundidad, nodos y entradas antes de
evaluación del esquema. No es un parser JSON de propósito general.

`canonicalDeliveryJson` aplica [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)
al subconjunto entero del dominio: serialización de primitivos ECMAScript,
claves ordenadas por unidades UTF-16 y emisión directa para evitar el
reordenamiento de claves numéricas. No se afirma soportar valores
fraccionarios arbitrarios. `deliveryDigest` usa SHA-256 UTF-8 con prefijo
`di:<dominio>:v1` y byte LF antes del JSON; spec, policy, plan, evidence y
approval tienen dominios distintos. `sealPlan` no permite proporcionar el
propio digest; `verifyPlanBundle` exige spec, política y plan completos,
verifica digests, referencias, perfiles/roles/gates seleccionados y que
presupuesto no amplíe la política. Devuelve copias congeladas.
`validateSpecSuccessor` verifica secuencia, enlace al previo, IDs retirados y
revisiones de contratos. #71 añadirá el catálogo efectivo y los permisos
por perfil/ámbito; este corte no concede capacidad alguna.

`recordLocalPlanDecision` es la API **pura** que invocará únicamente un canal
local de aprobación explícita. Genera un registro de plan aprobado, rechazado
o revocado con ID/actor, cadena de digests, fecha y base exacta. La aprobación
requiere plan íntegro, supuestos confirmados, preguntas bloqueantes resueltas
y plazo vigente. `requireLocalPlanApproval` valida la cadena completa del
plan exacto, no una bandera del motor; revocación, incertidumbre o cambio de
snapshots bloquean. No se importa una aprobación por documento del motor.
Los hashes prueban igualdad/integridad lógica, no identidad, aislamiento ni
autoridad. #72 debe proveer el registro protegido de *todas* las decisiones
y revisión vigente (sin truncamiento/replay de historial); #75 será el canal
explícito de operador, no un API de aprobación remota. La API pura no
autentica a su llamador ni hace I/O; no es autorización de despacho. La
aprobación final de entrega llega más adelante, ligada a candidato exacto y
evidencia independiente. Pruebas: `node --import tsx --test src/delivery-snapshots.test.ts`
desde apps/api.

## A1.3: catálogo y alcance efectivo

`catalog.ts` define un catálogo de instalación, no de proveedores: perfiles
tecnológicos (frontend/backend/full-stack/mobile/data/plataforma/DevOps/docs),
roles, acciones lógicas manuales, receta y oracle por ID/revisión/digest.
Tecnologías son etiquetas configurables: las fixtures ejercen Vue/TypeScript
y Elixir, no requieren esos motores. Los roles tienen un máximo de
responsabilidad inmutable en código. El registro del operador es una entrada
confiable local, no una identidad declarada en un recibo.

`PolicySnapshotV1` fija proyecto, digest de catálogo **y roster**, ámbitos
permitidos/excluidos/sensibles, ámbitos de lectura/escritura por rol, riesgos,
gates y presupuesto. El plan puede estrechar, no ampliar: denegaciones
prevalecen; prefijos se comparan por segmentos; superficies comunes (tests,
migraciones, CI, lockfiles, configuración) requieren concesión sensible
específica, no se heredan de src. Hay denegaciones base para Git, HOME/secretos
y dependencias; los nombres de paths nunca se ejecutan. No se resuelven
symlinks ni se inspecciona el árbol aquí: #76 deberá verificar artefacto exacto,
superficies y alcance, y #84 el aislamiento real. No se afirma que un prefijo
o una comprobación textual sea un sandbox.

`assertCatalogAdmission` exige gates obligatorios de base + perfil + riesgo y
recetas/oracles registrados, independencia requerida y los roles necesarios.
La lista aprobada se congela antes de ejecutar; no permite elegir menos gates
para pasar. `assertManualRole` comprueba actor y rol desde roster cuyo digest
coincide con policy, permisos por rol/ámbito, capacidades requeridas y
separación de implementador, QA, auditor y operador. Solo acciones lógicas,
no shell, red, deploy, merge ni lanzamiento. `capabilityLevel` diferencia
declarada, probada y aplicada: incluso un claim de enforcement importado
solo cuenta como declarado sin prueba local coincidente por identidad, versión
y referencia; el llamador debe acreditar origen. No hay prueba real de
capacidad ni broker implementados en este corte.

Usar `recordCataloguedPlanDecision` y `requireCataloguedPlanApproval` como
entrada de la futura CLI/controlada: primero catálogo, policy y roster
confiables, luego decisión local sobre bundle exacto. Los reducers puros de
A1.2 son únicamente internos, no un permiso en sí. Cambios del catálogo,
roster, política o alcance exigen nuevo plan y aprobación; al revocar se
mantiene el historial. #72 debe proveer el canal/store privado separado de
oracles y candidato. Pruebas sintéticas: `node --import tsx --test src/delivery-catalog.test.ts`
desde apps/api.

## A1.4: almacén privado e intercambio manual

`PrivateDeliveryStore` en `delivery/private-store.ts` usa dos directorios
POSIX existentes, expresamente seleccionados, absolutos, canónicos, propiedad
del operador y modo 0700. Deben ser dedicados, disjuntos y fuera del checkout
de DI y del proyecto autorizado. El root de autoridad no se da al motor,
candidato ni harness. El constructor no crea directorios: el operador
prepara ambos (futura CLI #75). No hay PostgreSQL obligatorio, red ni nueva API.
En A/B el operador es la única entidad que invoca la API y conserva control
de escritura, no se confía en un proceso malicioso del mismo UID.

- `encodeDraftPlanExchange`: serializa el bundle exacto (spec, policy y plan)
  sin transportar aprobación; es borrador/entrada manual, no permiso.
  `importPlan(bytes, catalogTrusted)` usa JSON estricto y valida catálogo,
  digests y referencias; fija por ID/revisión spec y policy y por digest plan.
  Solo importa datos. Una versión repetida con contenido distinto bloquea;
  los sucesores de especificación requieren el anterior. Cambiar spec o
  política vuelve obsoleta la aprobación anterior.
- `decide(taskId, planDigest, trusted, local)`: llamada explícita del operador
  mediante roster/catálogo confiables, encadena registros inmutables de
  aprobación/rechazo/revocación **en root separado**. No acepta una aprobación
  importada. `exportApprovedPlan` comprueba la última decisión actual, la
  revisión de spec/policy, catálogo/roster, vigencia e historial; devuelve bytes
  privados para manejo manual del operador, no envía datos ni credenciales.
- `importReceipt` / `importEvidence`: sólo datos con correlación a plan,
  spec, policy, run e intento, revisión exacta y gate/slot/recipe/oracle.
  Referencias opacas no se resuelven; devuelven siempre `reported`. No
  actualizan estados/autorización ni satisfacen gates independientes.
  `readPlan`, `readReceipt`, `readEvidence` revalidan estructura y
  correlaciones, sin ejecutar nada.

Ficheros privados 0600, regulares y con un único hardlink al leer, límite
efectivo máximo 256 KiB por documento y 4096 entradas por root; máximo 128
decisiones por tarea. Nombre derivado de IDs validados, no de rutas de entrada.
Creación sin reemplazo mediante temporal exclusivo+fsync+hardlink y sync del
directorio. Un registro exacto reimportado es idempotente; un conflicto nunca
sobrescribe. Lock exclusivo en autoridad para serializar estas operaciones,
sin reintento automático. Si queda lock tras caída, detener y verificar que
no hay proceso trabajando antes de cualquier intervención manual. Un fallo
entre escritura de spec/policy/bundle puede dejar una entrada huérfana; el
flujo se bloquea conservadoramente y se puede reimportar exactamente la
misma entrada tras revisar el estado. No borrar registros históricos para
hacer pasar una validación. Si queda temporal/hardlink tras caída o falla
fsync, revisar manualmente el almacenamiento; no aceptar un fichero inseguro.

El modelo de seguridad presupone que los dos roots y sus padres permanecen
bajo control del operador, no son montajes hostiles ni directorios compartidos
con quien implementa. Los hashes y cadena detectan discrepancias/gaps en
registros observados, no demuestran que un administrador hostil no eliminó
el sufijo del journal o sustituyó una copia completa. No se afirma
resistencia a renombrado/montaje concurrente por el mismo UID o root; aislamiento
/protección real llegan en fases posteriores. Pruebas con directorios
descartables, no datos reales: `node --import tsx --test src/delivery-store.test.ts`
desde apps/api.

## A2.1: máquina de estados manual

`execution.ts` contiene `newExecution(bundle)`, `parseExecutionEvent` y
`reduceExecution(previous, trustedEvent)`, completamente puros. El último
estado es inmutable; se reconstruye desde eventos locales y su digest
`di:event:v1`. El reducer verifica secuencia, versión esperada, enlace al previo,
identidad de tarea/proyecto, spec/plan/policy, hora monotónica y correlación.
Repetir exactamente un ID/digest es idempotente; un ID modificado o evento
fuera de orden se rechaza. Solo acepta modo manual: no motor activo.

- draft → plan_approved (decisión explícita local) → attempt_reserved
  (referencia de autorización y reserva) → dispatched_manually (registro
  manual, no prueba de ejecución) → receipt_received (reportado) →
  validation_pending (candidato exacto y manifest/terminación corroborados).
- validating → audit_pending → auditing → review_required →
  approved_for_review requiere cada evento de evaluación de un actor
  independiente, resultado obligatorio, revisión exacta y referencias de
  terminación y saldo; el estado final **no** publica, mergea ni deploya.
  El reducer no determina si los gates pasaron: A/B posterior aportará
  evaluación verificable (B1). A2.3 solo ofrece despacho/recibo manual hasta
  validación pendiente, sin poder fabricar aprobaciones de QA.
- Un fallo no arranca corrección. La propuesta explícita referencia hallazgo,
  evaluación y progreso; no acepta desconocido, bloqueo crítico, actor autor
  ni agotamiento. Nuevo intento y autorización/reserva distintas, contadores
  acumulados, nuevo candidato y evidencias. No existe reintento por timer/import.
- cancel_requested no libera intento, unknown tampoco. Solo supervisor local
  registra prueba de terminación y conciliación para cerrar intento o quedar
  bloqueado; un recibo tardío no lo resucita. Cambiar/sustituir plan tras bloqueo
  invalida aprobaciones, conserva intentos y exige nueva decisión; vencimiento
  impide acciones nuevas pero permite cancelación/reconciliación.

El motor no escribe este journal. El canal/actor, permisos, aprobación
protegida A1.4, reservas duraderas (#74), verificador independiente (#76–79) y
prueba de terminación deberán acreditarse en el llamador confiable; un string
`local-supervisor` o un digest no prueban origen. Los eventos son contratos
internos, no API de importación de eventos del motor. El reducer no hace I/O,
ejecuciones, enforcement de cuotas ni cambios de Git; esto no acredita un
piloto. Tests: `node --import tsx --test src/delivery-execution.test.ts`
desde apps/api.

## A2.2: ledger de reservas y journal duradero

`ledger.ts` combina el reducer de estados con reservas y conciliación
de recursos a nivel de tarea. `PrivateDeliveryStore.initExecution`,
`readExecution` y `commitExecution` registran en el root privado de
autoridad un journal inmutable de inicio + eventos. Los eventos y cada
reserva/conciliación forman **una sola entrada** bajo lock exclusivo y
escritura durable de A1.4. No hay lanzamiento al iniciar, importar o
reconstruir el journal. Hasta 512 registros por ejecución; huecos, conflictos,
cambio de digest y duplicado de ID con operación diferente se rechazan.
Repetir exactamente un comando ya registrado devuelve el estado actual
sin crear otro intento/reserva. Los contadores se acumulan por taskId,
no se reinician al cambiar plan o al reabrir el store.

- Reserva antes de despacho/validación/auditoría, una sola activa, refs
  de intento/operación y generación de lease; la generación esperada
  impide un escritor obsoleto. Despacho solo explícito en lease vigente,
  sin ejecutar nada. Los máximos de solicitudes, tokens, microUSD y tiempo
  se expresan enteros seguros; se compara committed + reservas retenidas
  + peor caso nuevo contra el límite del plan. Si un techo es desconocido
  se deniega una reserva finita; no se sustituye por cero. Fixture A/B
  puede fijar cero tokens/requests/coste real. Cuotas del host y enforcement
  activo no están implementados. Límite de tiempo por intento y de tarea
  acumulado/UTC, reloj monotónico lógico: un lease vencido impide nuevo
  despacho pero no acredita parada.
- La liquidación de cada operación exige referencia exacta a generación,
  reserva y comprobación de parada/resultado. Si observación es parcial o
  no hay terminación confirmada, registrar unknown; la reserva queda
  retenida. Observaciones parciales son snapshots máximos, no doble suma;
  observado desconocido sigue nulo. Overrun impide transición normal:
  registrar evento mark-unknown con la observación, no reducir/ocultar
  importe; reconciliar posteriormente con cota observada y estado blocked.
  No se relanza, no se libera por expiración o reinicio. Un overrun ya
  conciliado sigue bloqueando reservas nuevas en esa tarea.
- El canal de autoridad se comprueba por catálogo/roster digest-pinned,
  permisos de actor, aprobación vigente para acciones nuevas y recibo
  realmente importado. Se añadió rol supervisor lógico (registro de parada),
  distinto de implementador y operador/QA/auditor según autoridad; no es
  un proceso supervisor real. El consumidor de este API debe acreditar
  hechos y origen de las decisiones, no confiar en JSON del motor.
- `readExecution` reconstruye estado/reservas sin efectos, no prueba que
  proceso remoto haya terminado. `commitExecution` no permite la
  preparación de efectos externos; A/B es manual. Los campos de coste
  son reservas y observaciones locales explícitas, no factura ni métricas
  de modelos; #80 integra telemetría por separado.

Modelo de amenaza A1.4, sin secretos/hostile same UID. Lock abandonado o
registro incompleto requiere intervención tras verificar el proceso;
no eliminar journal ni reconstruir automáticamente una operación perdida.
Pruebas con fixtures y dos procesos competidores reales en roots desechables:
`node --import tsx --test src/delivery-ledger.test.ts` desde apps/api.

## A2.3: CLI de operador

[Guía de uso y ejercicio offline FE/BE](delivery-cli.md). La CLI carga únicamente catálogo/roster del root de autoridad y planes/recibos de stdin, exige ejecución explícita y confirmación de digest para decisiones. No ejecuta motor ni permite aprobar los gates de QA/auditoría todavía.

## B1.1: inventario Git y matriz de trazabilidad

`git-manifest.ts` captura el inventario exacto de todo cambio
base→candidato, no el diff descrito por el implementador. El operador selecciona
un checkout **local descartable y standalone** asociado al ID de proyecto
aprobado, con Git en `/usr/bin/git` (Linux). Requiere HEAD exacto, ancestro
válido, algoritmo Git, árbol limpio incluso archivos ignorados, blobs
regulares y nombres de paths admitidos. Ejecuta comandos Git fijos de
solo lectura, sin shell, hooks, diff externo/textconv, lazy-fetch, protocolos
de red ni config global heredada. Rechaza worktrees enlazados, includes,
alternates, grafts, filtros de config y cambios/enlaces/submódulos no
soportados; límites de salida y tiempo. Es un verificador local conservador,
no sandbox ante un checkout/host administrado por un adversario; el
operador debe aislarlo. No usa scripts del candidato. Incluye modos y OIDs
anteriores/posteriores, renombre como eliminación+alta, base y candidato
exactos incluidas revisiones distintas con el mismo árbol. Verifica
denegaciones de policy/alcance y superficie sensible/roles. El manifest
lleva digest SHA-256 de dominio y paths relativos **privados**, no se envía
a telemetría ni se publica; el resumen solo contiene IDs y conteos.

`GateDefinitionV1.verification` fija digests de entorno, fixture e inventario
de slots y casos (IDs por gate/slot). Esto amplía el contrato A de forma
compatible: un plan antiguo sin inventario sigue siendo válido para
intercambio manual, pero el gate queda bloqueado para verificación B1.
Se exige nuevo plan/policy aprobados con oracles/inventario precalculados
para poder pasar. En cada observación evidencia se liga a task/run/intento,
plan/spec/policy, revisión/manifest, gate/slot, recipe/oracle/entorno/fixture e
inventario de casos. No se permite añadir un caso después para ocultar otro.

`quality.ts`: el operador/QA/auditor aporta **observación independiente
corroborada localmente** por canal protegido y rol/actor distinto de autor.
`corroborateLocalEvidence` y `corroborateChangeLinks` verifican referencias
y separación de autoridad y generan tokens válidos únicamente en el proceso
local; no se pueden importar por JSON ni reproducir declarando un campo
trusted. El llamador debe haber comprobado el origen, oracles/entorno,
artefacto y la referencia de corroboración; un hash por sí solo no prueba
que se ejecutó una prueba. La categoría de runner verificado por aislamiento
OS queda para fases posteriores; nunca promover un recibo del implementador.
Los tokens no son permisos ni credenciales.

`evaluateTraceability` verifica cambios→criterio/entregable, cada
criterio/gate→slots/casos y evidencias exactas. Requiere todos los slots
obligatorios/globales, casos positivos/negativos incluidos, resultado y
conteos reconciliados; missing/skipped/no ejecutado/unknown/conflictos
bloquean, ningún promedio ni suma de ejecuciones alternativas da pass.
Conserva fallos independientes incluso discrepancias, distingue reported
de corroborated, adverse y advisory de obligatorio. Devuelve resumen
versionado con digest, evidencias referenciadas y cobertura, no aprueba
ni modifica el estado/Git. Los oracles de fixtures FE/BE llegan en #77/#78,
auditoría #79, evaluación #82. No certificar el producto por los tests
estructurales.

Pruebas: `node --import tsx --test src/delivery-quality.test.ts`
desde apps/api: repos Git ficticios y commits reales descartables, manifest y
casos de ámbito, revisión, inventario, fallo/unknown y separación de origen.
Las observaciones de QA de estas pruebas son sintéticas y no un runner
independiente real.

## B1.2: fixture frontend y QA funcional/visual

`fixtures/delivery/frontend/` contiene HTML pequeño y genérico (no es el
dashboard DI) y referencia visual estática separada. El harness de Playwright
`apps/web/e2e/delivery-frontend.spec.ts` materializa base, candidato con
defecto de retry y candidato corregido en Git descartable, captura manifest
exacto antes/después, ejecuta el HTML del candidato sobre navegador real
con API sintética interceptada y bloquea otros destinos. Oracles, datos, receta
y casos están en el harness externo al candidato. Verifica loading, filtros,
empty, error/retry conservando selección, teclado/foco y 320px, y axe en
loaded/empty/error. No se afirma certificación WCAG.

Captura referencia independiente antes del candidato en Chromium, desktop y
móvil, mismo entorno/viewport/tipografía/localidad; aprobación de referencia
**sintética de fixture** (no aprobación humana de diseño del producto).
El instrumento sintético v2 usa bordes cuadrados alineados (rasterizado de esquinas redondeadas no reproducible en CI), autocontrol de dos referencias independientes antes de ejecutar candidatos; no es diseño de DI. El test estabiliza foco/hover y fuentes, abre cada viewport en contexto nuevo de tamaño final (sin redimensionar referencia ni candidato durante captura), y compara exactamente los píxeles decodificados (sin tolerancias ni máscaras) del escenario esperado, referencia y entorno
pinned; no reemplaza baseline a partir de captura candidata. Sin aprobación,
visual queda not-run. Imágenes solo en memoria de prueba, sin datos reales.
Digests del artefacto, recipe/oracle/entorno/fixture e inventario, resultados
medidos por caso, se ligan a candidato y evaluación local B1.1.

El defecto se espera como fail en retry y visual; candidato corregido debe
repetir los gates del harness y pasar funcional, visual y accesibilidad.
Los otros gates de base/perfil no realizados quedan not-run en la matriz
completa; no se declara piloto ni certificación/aislamiento de producción.
La observación local es corroboración del harness sobre fixture de código
conocido y entorno controlado, no runner seguro para código no confiable.
No ejecutar un candidato arbitrario de un agente con este harness.

Ejecutar tras instalar Chromium: `pnpm --filter @di/web exec playwright test e2e/delivery-frontend.spec.ts`.
En cloud local la descarga oficial de Chromium devuelve 403; la matriz CI
completa ejecuta el navegador real en tres versiones Node.

## B1.3: fixture backend con QA de contrato

`fixtures/delivery/backend/` define un contrato HTTP mínimo independiente
del stack del producto: GET /example/items, 101 registros ficticios ordenados,
limit default 20 y entero 1..100, errores de entrada sin llamada a almacenamiento,
respuesta mínima e invariante de privacidad, fallo de almacenamiento simulado
y recuperación. El runner de fixture inicia únicamente código conocido
descartable en proceso hijo, sin entorno heredado/credenciales, escucha en
loopback con puerto efímero y lo cierra verificando identidad; no es sandbox
para código de agentes. La fuente de datos/oracle y contador de consultas
están en el proceso padre independiente mediante IPC. No DB real ni red
externa. El candidato defectuoso acepta limit=0; se registra fail positivo
en el contrato negativo y en la invariante de no consultar almacenamiento,
se materializa otro commit exacto y se repite matriz. La duración de una
consulta local acotada (3 s fixture, no SLA de producción), ausencia de
campos internos/errores privados, status/body/cache-control y límites se
miden por el harness, no por una declaración del candidato.

Usa manifest real y observaciones normalizadas con referencias a casos
fijados y resultados HTTP actual en B1.1. Tras el fix pasan los gates de
contrato, integración y rendimiento de esta fixture; seguridad/arquitectura
y restantes gates no medidos quedan not-run, no piloto ni aceptación.
La QA de privacidad prueba proyección/error de esta fixture, no reemplaza
auditoría independiente (#79). Prueba:
`node --import tsx --test src/delivery-backend-fixture.test.ts` desde apps/api.

## B1.4: auditoría de arquitectura, seguridad y privacidad

`audit.ts` registra catálogo cerrado de controles por perfil y riesgo:
alcance, arquitectura/capas, seguridad, privacidad/renders, supply chain,
artefacto, contrato, persistencia y rendimiento cuando corresponden. Cada
control seleccionable queda ligado al gate/slot/case IDs y versión de su
catálogo; el digest del oracle de auditoría fija los controles exactos antes
del candidato. Un catálogo incompatible, no seleccionado, cobertura
incompleta o falta de autoridad no equivale a clean. Auditores usan las
corroboraciones B1.1 en el canal local confiable, distintos del autor y QA;
los tokens de confianza no son importables desde JSON.

`AuditFindingV1` liga finding a control/caso, tarea/intento, revisión,
manifest, evidenceId/digest, gravedad, confianza, potencial crítico e
impacto; fingerprint SHA-256 de control/caso/ID sujeto opaco, nunca dato
secreto ni hash de credencial. No transportar código/logs/diffs. Reportado
no se convierte en confirmación por el mero número de hallazgos; corroborar
condición exacta y evidencia negativa independiente.
`evaluateIndependentAudit` devuelve estado por control/caso, cobertura,
conteos por severidad/confianza/disposición, hallazgos bloqueantes y digest.
Duplicados exactos se deduplican; alto/crítico/unknown potencial o falta de
corroboración relevante bloquean; no combinar con métricas de tokens.

`ratifyAuditDisposition` exige operador distinto de autor y auditor:
falso positivo necesita refutación independiente exacta y slot completo
que pasa; ante evidencia confirmada contradictoria se conserva el bloqueo.
Riesgo residual solo si permitido en control advisory (no crítico/alto/unknown,
sin potencial crítico), mitigación y responsable local, caducidad; no cambia
fallo del control ni aprueba gate requerido. `historicalAuditFix` solo permite
registrar relación histórica fixed ante nuevo candidato del mismo plan,
todos gates requeridos y auditoría pasados; no muta hallazgo o aprobación
anterior y no convierte un audit-pass parcial en aprobación de entrega.

Pruebas defensivas: repos Git ficticios, manifest y OID exacto de fuente
observada; muestra estática conocida con import no permitido y proyección
de campo interno sintético, después otra revisión con esos controles
corregidos. Caso advisory no funcional con aceptación explícita expirable.
No ejecutar el código observado, no exploits, ni scanner de seguridad
general, credenciales, datos reales o servicio externo. El scope actual
no es un audit de producción ni certificación OWASP/NIST. Prueba:
`node --import tsx --test src/delivery-audit.test.ts` desde apps/api.

## B2.1: métricas importadas por tarea y agente

`metrics.ts` proyecta la importación versionada #13 en snapshots
independientes por fuente/tarea/stream (native y Go, por ejemplo).
El identificador de fuente es estable y opaco; mapear la tarea requiere
binding explícito. Sin binding queda unlinked, nunca se atribuye por fecha
o nombre. Una fuente de granularidad tarea no permite inventar uso por
agente, rol, run o intento. Un adaptador detallado debe demostrar ese
scope mediante binding explícito a la ejecución/plan y actor observado.
No se infiere identidad histórica desde el plan actual.

Los tokens separan observados/faltantes y evitan sumar reasoning otra vez;
costes en USD como decimales canónicos, distinguiendo estimación de tarifa,
cargo real y allowance. Cero observado no equivale a desconocido.
No se suman streams solapados, estimaciones y cargos, ni se presenta un
total de modelo si hay observaciones incompletas. La vista conserva
snapshots faltantes como stale; conflicto de versión bloquea la confianza.
La reconciliación exige revisión y digest previo, idempotencia exacta,
sustituye el snapshot en lugar de sumar, y no permite reasignar una fuente
a otra tarea. Importaciones no prueban control del presupuesto
(`ledgerEnforced: false`) ni aceptación humana del resultado.

Pruebas con adaptador #13 y datos sintéticos, native y Go separados,
con fuente detallada ficticia y binding explícito; sin consultas,
credenciales, persistencia real, motor o gasto. Desde apps/api:
`node --import tsx --test src/delivery-metrics.test.ts`.

## B2.2: progreso verificable y corrección manual

`progress.ts` compara observaciones independientes de candidatos Git
exactos. `observeProgress` vuelve a calcular matriz (y audit en su
etapa) desde corroboraciones locales; conserva identidades de casos,
fallos y cobertura completa del lane. Una QA fallida no dice que la
auditoría posterior se haya ejecutado. Los resultados sin artefacto,
casos sin ejecutar, contradicciones, cambios sin trazar y hallazgos
bloqueantes no permiten afirmar progreso. No se serializa autoridad.

`assessCorrection` recibe el ledger del root de autoridad, no un
reporte del implementador; exige correspondencia de todos los intentos,
plan y digests de evaluaciones, reservas liquidadas, techo conocido y
margen acumulado y temporal. Primera corrección solo desde fallo
independiente cubierto. Después, progreso = subconjunto estricto de
fallos previos del mismo lane e inventario; añadir fallos, repetir un
árbol anterior (aunque cambie commit o alterne A/B/A), perder cobertura,
cambiar lane, agotar margen o cancelar bloquea la propuesta. No se
infieren mejoras por recuentos, tiempo o coste.

El resultado es una propuesta para revisión humana o blocked, nunca
despacho. Para escribir `propose-correction` en el store protegido,
el operador debe proporcionar una propuesta no serializable recalculada
para el instante del evento. El guard bajo el lock verifica plan, intento,
candidato, assessment, versión/generación y cadena actual, y progressRef
contiene el SHA-256 completo en base32. El evento sigue requiriendo
rol operador, aprobación vigente y liquidación. Una reserva posterior
es otra decisión explícita bajo límites del plan y vuelve a comprobarse
en el ledger; cada nuevo candidato vuelve a validar. No hay CLI de
autocorrección, supervisor real ni ejecución de modelo. Si se perdió
el historial corroborado, escalar a revisión, no importarlo como autoridad.

Pruebas con repos Git descartables, casos negativos de fuente sintética,
máquina de estados y ledger reales sin inferencia; mejora, estancamiento,
regresión, alternancia, cobertura, margen, incertidumbre, cancelación,
y hallazgos audit bloqueantes. Desde apps/api:
`node --import tsx --test src/delivery-progress.test.ts src/delivery-audit.test.ts`.

## B2.3: lectura y evaluación offline

`report.ts` proyecta estado protegido y observaciones B2.1, entre
intentos y evaluación independiente. Las corroboraciones locales pueden
recalcular matriz/audit exactos; un digest histórico sin corroboración
no reconstruye una prueba. La CLI de solo lectura distingue no-run y
not-reconstructed, aceptación humana, wall/intervalos unidos,
costes y cobertura. El benchmark v1 fijado de 2 × 2 usa observaciones
ficticias reproducibles y conserva coste de fallos/cancelaciones, sin
afirmar ahorro o rendimiento real. [Comandos y protocolo](delivery-cli.md).
