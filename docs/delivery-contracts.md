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
del documento y la detección de claves duplicadas antes de parseo corresponden
a #70). Se espera un árbol JSON de datos, no objetos vivos/proxies del motor.
Los errores públicos no devuelven contenido del documento. Los schemas
individuales sirven para composición interna; el punto de entrada aplica las
cotas previas.

`assertPlanReferences(spec, plan)` comprueba identidad/versiones, referencias
AC/GT/DEL, oracles y que las puertas obligatorias sean independientes. No
comprueba los digests ni concede permisos. Un documento estructuralmente
correcto puede contener claims falsos, alcance no autorizado, incógnitas
bloqueantes o un candidato que no existe. No autoriza despacho, lectura de una
referencia, aprobación, evaluación o merge; `pass` de un recibo es reportado,
no gate verificado. La aprobación protegida y digest canónico son #70;
catálogos y política efectiva #71; I/O y control de ficheros #72.

Las pruebas usan fixtures únicamente sintéticos FE/BE (retry de filtro y rango
de limit). Los hashes de fixtures son placeholders de forma, no commits o
evidencias reales. Ejecutar `pnpm --filter @di/api test` (o desde apps/api,
`node --import tsx --test src/delivery-contracts.test.ts` para el corte).
Ver [ADR-0001](adr/0001-multiagent-architecture.md) y
[ADR-0002](adr/0002-specification-traceability.md). No se ha ejecutado un motor
ni un piloto.
