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
catálogos y política efectiva #71; I/O y control de ficheros #72.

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
