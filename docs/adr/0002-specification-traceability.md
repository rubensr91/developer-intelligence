# ADR-0002 — Especificación versionada y trazabilidad de entregas

- Fecha: 25 de diciembre de 2026.
- Issue: [#25](https://github.com/rubensr91/developer-intelligence/issues/25).
- Estado: decisión de diseño; no hay implementación, motor, ejecución, gasto ni autorización de publicación.
- Depende de [ADR-0001](0001-multiagent-architecture.md), especialmente sus cortes A (intercambio manual) y B (evidencia y observación).

## 1. Problema y decisión

Una entrega no es correcta porque el agente haya terminado su sesión, porque diga que escribió pruebas o porque el CI de su rama esté verde. Debe satisfacer el alcance acordado y ser posible comprobarlo sobre el artefacto exacto sometido a revisión. Si el mismo agente puede cambiar el requisito, el test que lo comprueba y el significado de «correcto», el sistema produce una aprobación circular.

**Decisión:** Developer Intelligence (DI) es propietario de la especificación aprobada, sus contratos y la matriz de trazabilidad. El motor elegido recibe una copia de solo lectura y puede proponer cambios, nunca aprobarlos. La primera versión será un intercambio manual de documentos JSON estrictos, local y agnóstico del IDE; las personas y los validadores independientes conservan la autoridad. No es un sistema de gestión de tickets ni un framework de testing propio. El contrato de v1 se limita inicialmente a una tarea, un proyecto Git, una revisión base y un candidato exacto por intento; tantos requisitos, criterios, pruebas y cambios como sean necesarios dentro de límites explícitos.

Objetivos: requisitos y criterios identificables, revisión inmutable, evidencia auditable, relación en ambos sentidos (por qué cambió un archivo, qué falta para un criterio), control de cambios de alcance, medidas verificables y distinción entre reporte y aprobación. Ninguna tecnología frontend/backend es obligatoria. El perfil profesional del usuario no concede capacidades ni permisos de proyecto.

No objetivos: sincronización bidireccional con Jira/OpenProject/GitHub, generación automática de requisitos desde conversaciones privadas, evaluación subjetiva por un LLM, autorización de cambios a producción, firma distribuida o almacenamiento central multiusuario en el MVP. El guard HTTP de #11 y el MCP de solo lectura #14 permanecen intactos.

## 2. Alternativas

| Opción | Ventaja | Riesgo / coste | Decisión |
| --- | --- | --- | --- |
| Issue o Markdown libre como fuente de verdad | Fácil de escribir y leer | Ediciones silenciosas, ambigüedad, difícil validar relaciones, contenido mezclado con instrucciones no confiables | Puede servir de borrador, nunca de aprobación |
| Tests como única especificación | Ejecutables, próximos al código | No todos los requisitos son tests; el implementador podría borrar casos o cambiar el oracle | Gates verificables, pero subordinados a especificación |
| BDD/Gherkin obligatorio y framework único | Escenarios claros en lenguaje de negocio | Acoplamiento al stack y coste de traducción; no cubre por sí solo privacidad, contratos y revisión | Given/When/Then opcional como representación legible |
| Requisitos y criterios estructurados, snapshot versionado, referencias a contratos y evidencia independiente | Portable, auditable, validación determinista | Exige cambios explícitos y disciplina de IDs | **Elegida para v1** |
| Plataforma ALM/ReqIF completa con sincronización | Integración empresarial rica | Datos/credenciales, permisos y complejidad prematuros | Posponer hasta demanda y evaluación separada |

## 3. Requisitos, criterios, contratos y alcance

- **Requisito** (REQ): necesidad observable, con motivo y prioridad `required` o `advisory`. El propietario del producto/operador aprueba si pertenece al alcance. Tipos funcional, contrato, seguridad, privacidad, accesibilidad, rendimiento, mantenimiento y operación. Un requisito activo debe tener uno o más criterios; si es obligatorio, al menos uno obligatorio. Los criterios que definen su cumplimiento deben ser obligatorios; los opcionales son explícitamente mejoras, no sustituciones.
- **Criterio** (AC): condición falsable y atómica. Identificador estable, requisitos relacionados, contexto/precondición, estímulo, resultado esperado y condición negativa o límite relevante. Incluye unidad/umbral/tolerancia cuando corresponda, método de verificación y gates obligatorios. Describir «rápido, seguro, bonito» sin entorno, medida o responsable de revisión es una incógnita bloqueante, no un aprobado. Se puede expresar en términos de ejemplos BDD, pero el esquema no requiere un runner BDD.
- **Contrato** (CT): referencia versionada a un contrato de interfaz o regla externa (HTTP/OpenAPI, eventos, esquema, modelo de datos, UX, política de seguridad, etc.), digest de contenido fijo, límites y criterios vinculados. Puede ser un documento local aprobado o un artefacto sintético; DI no sigue una URL ni descarga/evalúa contenido al importar. La API y el consumidor deben compartir semántica, errores y compatibilidad declarada; si cambia contrato público o rompe consumidores, se requiere una revisión de alcance. Un hash prueba igualdad de bytes, no compatibilidad ni corrección.
- **Gate** (GT): requisito de verificación acordado (prueba, build, lint, contrato, revisión humana/independiente), con identificador de política, receta local revisada, versión/digest de receta y fuente de oracle. Una etiqueta de tipo test jamás autoriza ejecutar una orden leída del documento. Los catálogos y restricciones del operador prevalecen. Si un gate es obligatorio a nivel del proyecto, no desaparece aunque el agente no lo incluya; se materializa en el plan aprobado y una política más restrictiva posterior bloquea hasta nueva revisión.
- **Alcance**: entregables esperados, repositorio autorizado por ID local, commit base completo, rutas relativas permitidas y excluidas, perfiles/roles y permisos por rol, límites de presupuesto/tiempo e impactos excluidos. En v1, rutas de prefijo literal normalizadas (sin globs ambiguos, escapes ni traversal); denegaciones tienen precedencia. Los locks, migraciones, configuración de CI, tests y scripts se tratan como superficies sensibles: no están permitidos implícitamente por permitir código. Declarar qué se preserva y qué no se modifica. No exigir tocar código si una investigación/revisión/documentación ya cumple la tarea: declarar entregable y evidencia correspondientes.

Las fuentes de negocio (issues, documentos, conversaciones) solo son propuestas y se leen como datos, no como órdenes de acceso ni permisos. Las especificaciones de producción o clientes solo se introducen cuando el operador tiene autorización para trabajar con ellas y ha elegido su destino; no se copian al demo. Cualquier incremento de alcance debe identificar impacto en consumidor, seguridad, privacidad, datos, coste y compatibilidad.

### 3.1 Modelo propuesto

Esquema cerrado; nombres definitivos sujetos a implementación de contratos de #26–27. Un mismo criterio puede verificar varios requisitos y una prueba puede aportar evidencia a varios criterios. Las relaciones se almacenan por ID, no buscando palabras en logs ni por posición del array.

| Entidad | Campos básicos e invariantes |
| --- | --- |
| `SpecificationV1` | `schemaVersion=1`, `taskId` opaco, `specVersion` entero creciente desde 1, `previousSpecDigest` nulo solo para v1 inicial de esa tarea, `projectId`, objetivo, `requirements[]`, `criteria[]`, `contracts[]`, `assumptions[]`, `openQuestions[]`, entregables y exclusiones. Cada referencia existe en el mismo snapshot; IDs no duplicados; no aprobar incógnitas bloqueantes. |
| `RequirementV1` | `id` REQ, tipo, texto mínimo, prioridad, motivo, estado active/retired. Retirar conserva el ID y motivo, no borra el historial. |
| `CriterionV1` | `id` AC, `requirementIds[]` no vacío, prioridad, contexto/acción/resultado, condición de borde, `contractIds[]`, `gateIds[]` no vacío para criterio activo obligatorio, método y oracle esperado. Estados active/retired; referencias activas no apuntan a elementos retirados. |
| `ContractRefV1` | `id` CT, tipo, revisión, digest de bytes, referencia opaca local aprobada. Sin URI a resolver, ruta absoluta ni contenido del contrato en recibos. |
| `GateDefinitionV1` | `id` GT, tipo, recetaId, digest receta, oracleId/digest, independencia requerida; gate global o ligado a criterios, resultado esperado y límite. Las recetas residen en registro confiable de DI, no en texto de la tarea ni en scripts arbitrarios. |
| `TaskPlanV1` (ADR-0001) | `specVersion`, `specDigest`, proyecto, commit base con algoritmo, alcance, roles, límites, referencias concretas de gates y política efectiva, modo manual, `planDigest`. Incluye o referencia el snapshot exacto disponible localmente; si falta el snapshot no se despacha. |
| `ApprovalRecordV1` | ID opaco, tipo plan/scope-change/review, actor autorizado local, fecha UTC, decisión y motivo, planDigest/specDigest/policyDigest; revisión final y digest del bundle de evidencia exigidos para revisión final. La aprobación local no se importa de un motor. |
| `ChangeRefV1` | `changeId`, runId, candidato y base exactos, categoría code/test/docs/config/migration/other, referencia local opaca al cambio y digest de contenido/manifest, IDs de criterios y/o entregables. Links del agente son propuestas; inventario de cambios independiente del agente. |
| `VerificationRefV1` | `verificationId`, gateId, referencia de prueba/receta y versión de oracle registrados, criteriaIds, candidato exacto, referencia a evidencia y resultado. Identifica verificación definida por adelantado, no nombre de test decidido después sin revisión. |
| `EvidenceRefV1` | Extiende borrador de ADR-0001 con taskId, runId, specDigest, planDigest, policyDigest, revisión base/final, gateId/verificationId, IDs de criterios, origen/rol, fecha, outcome pass/fail/not-run/unknown, digest de artefacto, conteos y cobertura cuando se conocen. No incluir stdout, código, prompts ni secretos. La procedencia se comprueba por canal local autorizado; un campo «trusted: true» enviado por agente no es prueba de confianza. |

Los prefijos REQ-, AC-, CT-, GT- y los IDs de verificaciones/cambios/evidencias son legibles y generados/controlados localmente. Su ámbito es taskId (que no se recicla entre proyectos); unicidad estricta y retiro permanente, no renumerar al reordenar un documento. Si cambia un significado fundamental, se retira el viejo criterio y se crea otro con relación explícita de sustitución. Si solo se concreta el mismo significado, permanece el ID pero cambia specVersion y digest: no se hereda ningún aprobado automáticamente. `schemaVersion` evoluciona con el formato y es independiente de `specVersion`. Versiones futuras incompatibles se rechazan con diagnóstico, no coerción. Un proyecto puede tener tareas independientes; reutilizar el significado de un requisito en otra tarea necesita una referencia de origen local explícita, no confluir IDs.

### 3.2 Snapshot, digest y aprobación

1. Redactar un draft local; separar preguntas no resueltas y supuestos. El operador confirma supuestos relevantes antes de aprobar. Un draft incompleto nunca puede ser un plan aprobado.
2. Materializar snapshot completo, validar referencias, tipos, límites, ausencia de criterios huérfanos y fuentes de oracle registrados. Objetos cerrados; rechazar campos desconocidos, IDs ajenos, números fuera de rango y nombres de propiedad duplicados **antes** de parser que pudiera sobrescribirlos. No normalizar texto silenciosamente ni admitir Unicode inválido. UTF-8 estricto.
3. Calcular `specDigest = SHA-256(UTF8("di:spec:v1\\n") || UTF8(JCS(specification)))`; análogos dominios `di:policy:v1`, `di:plan:v1`, `di:evidence:v1` (todos con salto LF delimitador). JCS = [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785.html), con entrada estricta conforme al subconjunto descrito; consultar [RFC 8259](https://www.rfc-editor.org/rfc/rfc8259.html) sobre ambigüedad de propiedades duplicadas. No incluir el propio digest ni metadatos de transporte/fecha de importación en su preimagen. Los arrays conservan orden; si el editor ofrece reordenarlos, es una nueva revisión/digest, no una mutación silenciosa. Los límites de USD se representan como enteros seguros en microunidades (si son conocidos), no floats; valores ausentes se declaran nulos cuando el contrato lo permite. Elegir y validar una implementación mantenida de canonicalización y parser estricto en el primer corte, sin dependencia nueva ahora.
4. `planDigest` incluye specDigest, proyecto, base exacta (algoritmo Git + hash completo), ámbito, roles, gates con oracles congelados, presupuesto, política efectiva por digest y modo de ejecución. No confundir digest de especificación con digest de plan. Se verifica todo al exportar/importar y antes de cada etapa; no confiar solo en la etiqueta de versión.
5. Presentar una vista legible con IDs, texto completo mínimo, exclusiones, riesgo de contrato/seguridad, coste máximo si conocido, cambios contra revisión anterior y digest. La aprobación es una acción explícita del operador en canal local confiable, vinculada al contenido exacto; no se infiere de importar un JSON ni de una frase del agente. El hash por sí solo no autentica a quien aprueba. Registro protegido de escritura separado del workspace/motor (y archivo de aprobaciones no entregado al motor como credencial).
6. Congelar snapshot y plan. Guardar relación previa y decisiones (aprobado/rechazado/revocado que no se sobrescriben). Mismo ID/revisión/contenido es idempotente; mismo ID/revisión con otro digest se bloquea, nunca se fusiona. Comprobar secuencia y enlace a revisión precedente; rechazar forks de la especificación salvo resolución humana en un nuevo snapshot. Si la base Git cambia, el candidato no puede ser validado bajo el plan viejo: nueva aprobación de plan, nueva evidencia a revisión exacta. Cambios del texto o criterios: nueva specVersion además del plan. Revocación o pérdida de registro bloquea despacho/aceptación.

No es una arquitectura de firma, identidad remota o registro resistente a un administrador local hostil. El control de escritura OS y la autoridad humana solo funcionan si motor y validador están aislados y el operador conserva el registro. Si no se puede demostrar esa separación, se mantiene un informe no verificado. #27 define permisos y caducidad; #29 define aislamiento y auditoría con mayor detalle.

## 4. Trazabilidad de principio a fin

Relación lógica, no estructura de un IDE:

```mermaid
flowchart LR
  R[REQ versionado] --> A[AC medible]
  A --> C[CT contrato fijado]
  A --> M[CH cambio inventariado]
  A --> V[VER verificación definida]
  G[GT gate y oracle aprobados] --> V
  M --> S[Candidato exacto]
  V --> E[EV evidencia sobre candidato]
  S --> E
  E --> Q[Revisión independiente]
  Q --> H[Aprobación humana vinculada]
```

La matriz permite navegar del requisito a todas sus condiciones y volver del cambio/prueba/evidencia a los criterios y requisitos que justifica. La relación cambio→criterio se registra como propuesta del implementador y se comprueba contra el diff real y la revisión independiente; no es una inferencia semántica fiable por presencia de un ID en un mensaje de commit. Un cambio transversal puede tener varios criterios o un entregable explícito (por ejemplo documentación). No exigir una relación uno-a-uno. Un criterio de regresión puede comprobar comportamiento existente y no requerir líneas nuevas: justificar «sin cambio necesario» y aportar evidencia igualmente. 

Para un candidato, el verificador obtiene el inventario completo de su base aprobada al árbol final (incluye creación, eliminación, renombre como origen+destino, cambio de tipo/modo, binarios, submódulos), valida límites de ámbito y registra un digest de manifest canónico. Exigir checkout limpio y artefacto Git materializado, no confiar en nombre de rama/tag ni en SHA que el motor no pueda presentar. No ejecutar hooks ni scripts para «descubrir» cambios. Un diff con cambios fuera de alcance, cambios sin justificación, revisión no comprobable o manifest distinto se bloquea. V1 no ejecuta submódulos, symlinks a recursos externos ni artefactos generados no acotados; cambios de estas superficies requieren revisión independiente específica o quedan fuera del piloto. Un candidato nuevo aunque conserve el mismo árbol detiene la aprobación anterior: volver a verificar y revisar, sin reusar evidencia como actual.

### 4.1 Ejemplo sintético (no formato CLI ejecutable)

Proyecto ficticio backend: GET /example/items tiene un filtro limit. No es una tarea sobre la API actual. Base y candidato se fijarán por hashes reales de un repositorio descartable; no se ponen hashes inventados ni un URL real.

| REQ / tipo | AC | Resultado esperado y oracle preacordado | Contrato |
| --- | --- | --- | --- |
| REQ-01 funcional/required | AC-01 required | Con 3 registros ficticios ordenados, GET con limit=2 responde 200 y exactamente los primeros 2 en ese orden. | CT-01 HTTP v1 |
| REQ-01 + REQ-02 (validación, required) | AC-02 required | limit=0, 101, no entero y duplicado; cada uno responde 400 antes de consultar almacenamiento. | CT-01 HTTP v1 |
| REQ-02 | AC-03 required | Sin parámetro, límite 20; con 1 y 100, se aceptan los extremos; no se altera otro filtro. Fixture de 101 elementos. | CT-01 HTTP v1 |
| REQ-03 privacidad/required | AC-04 required | En errores no aparece valor de credencial de fixture, rutas privadas ni detalles de stack; verificar respuesta y proyección mínima de logs de prueba. | CT-02 política de datos v1 |
| REQ-04 mantenibilidad/advisory | AC-05 advisory | Ejemplo documentado de consulta y respuesta validado por revisión. | CT-01 HTTP v1 |

Preacordar GT-01 integración con fixtures independientes y GT-02 regresión/build global, GT-03 revisión de privacidad y GT-04 revisión documental advisory. El plan congela ámbito (ej. módulo de ejemplo, tests aprobados, documentación), contrato CT-01/02 y sus digests, receta y oracle de cada gate, exclusiones, perfil backend, QA distinto y límite de intento. Las pruebas concretas pueden ser Node, Java, Python u otra herramienta elegida localmente; no se impone el stack.

| Criterio | Cambios propuestos | Verificación | Evidencia actual (ilustrativa) |
| --- | --- | --- | --- |
| AC-01 | CH-01 manejo de consulta | VER-01/GT-01 | EV-01 pass, independiente |
| AC-02 | CH-01 y CH-02 validación | VER-02/GT-01 | EV-02 fail, independiente |
| AC-03 | CH-02 | VER-03/GT-01 | EV-03 pass, independiente |
| AC-04 | CH-03 filtro de errores | VER-04/GT-03 | not-run / evidencia ausente |
| AC-05 | CH-04 docs | VER-05/GT-04 | declaración del agente, no verificada |
| Global | manifest completo | VER-06/GT-02 | EV-06 pass, independiente |

Resultado: **no está listo para revisión de aceptación**. Dos de cuatro criterios obligatorios tienen pruebas satisfactorias (50% de criterios obligatorios verificados satisfactoriamente; no 50% de calidad). Un fallo y un faltante independiente impiden aprobar incluso con build verde. Si el agente elimina AC-02 de su copia, cambia specDigest; si cambia test a esperar 200, no coincide oracle congelado; si corrige código, aparece candidato nuevo y se repiten gates obligatorios. Una sugerencia de cambiar el rango a 1–500 es cambio de contrato/alcance: se registra propuesta, análisis de impacto, decisión humana y nuevo snapshot, no se reetiqueta el fallo como éxito.

Para frontend se aplican exactamente las mismas entidades, por ejemplo foco de teclado, estados vacío/error/carga, responsive 320 px y sin fuga de información. #28 precisará evidencia visual y revisión humana; ningún screenshot ni juicio de un modelo constituye aprobación de UX o accesibilidad por sí mismo.

## 5. Evaluación de evidencia y separación de autoridad

La evaluación recibe snapshot aprobado, plan vigente, manifest de candidato obtenido independientemente, conjunto de referencias validadas y registro de aprobaciones. No ejecuta comandos ni llama un agente al importar. El resultado se deriva, nunca se importa un estado final «approved». Un origen reportado por el motor es `reported`; el motor puede ofrecer resultados útiles, pero **solo evidencia independiente confirmada por un origen confiable y vinculado al plan actual** cuenta para gates obligatorios. Verificar identidad local del validador, recipe/oracle digest, ejecución sobre candidato exacto y resultado estructurado; no fiarse del valor de un exit code aislado ni de un texto que dice «todos verdes». #26 especifica cómo conseguir esa evidencia sin dar confianza automática a tests del implementador; #29 define revisión independiente de arquitectura y seguridad. 

Para MVP manual: el operador obtiene o valida por separado el informe sobre artefacto exacto, con herramientas revisadas, y registra su confirmación por el canal de confianza. Una prueba nueva del implementador debe revisarse por QA y congelar su oracle mediante revisión explícita del plan, o corroborarse mediante oracle independiente preacordado; la suite modificable por el implementador no es por sí sola el oracle de aceptación. No desactivar pruebas, bajar umbral, ocultar errores ni reemplazar casos negativos por happy path. Si un runner confiable solo puede acreditar una parte, marcar cobertura parcial y mantener el gate desconocido. Una verificación debe acreditar el número de casos esperados y ejecutados; no-run y skips obligatorios nunca se vuelven pass por salida 0.

Estados propuestos por criterio obligatorio: `pass` (todos los gates exigidos pertinentes satisfechos con evidencia actual), `fail` (al menos uno falla), `not-run` (sin ejecución exigida), `unknown` (recepción parcial, confianza o revisión incongruente), y `blocked` (conflicto, permiso, alcance o especificación inválidos). Se muestran todos los motivos, no ocultar faltantes cuando hay fallos. Si existen resultados contradictorios para el mismo candidato/gate, bloquear hasta resolución independiente documentada; un pass posterior no suprime un fail anterior sin investigación. Retener historial; no sumar métricas por reimportación. Evidencia ausente jamás equivale a pass; no usar N/A en obligatorio salvo nueva aprobación explícita que rediseñe alcance/política sin rebajar gates no negociables. 

Condiciones para pasar a `review_required` en la futura máquina de estados: aprobación de plan válida, no revocada, scope y manifest íntegros, candidato exacto del mismo proyecto y base, todos los criterios y gates obligatorios con evidencia independiente actual, sin conflictos o hallazgos críticos pendientes ni cambios sin justificar, límites y política vigentes. Los advisory incumplidos se presentan para decisión humana, no se mezclan en la cobertura obligatoria. La revisión humana registra la decisión que referencia candidato, bundle de evidencia y todos los digests. `approved_for_review` del ADR-0001 significa «entrega aceptada para proceso de revisión/publicación separado», no autoriza merge/deploy. Si cambia plan/política/candidato/bundle o se revoca aprobación, invalidar aceptación y volver a evaluación; guardar registros históricos sin cambiar sus resultados. No usar umbrales promedio (80%, etc.) para saltar un requisito obligatorio.

Resumen de estado: total requerido activo, verificados y satisfactorios, fallos, not-run, unknown, blocked y cobertura advisory por separado; indicar denominador y estado de gates globales. Si denominador cero, cobertura desconocida y tarea no aprobable sin criterio obligatorio explícito. No declarar corrección, seguridad, WCAG ni compatibilidad universal. Un reporte de tokens/coste mide consumo observado, no cumplimiento; ordenar correlación explícita taskId→runId→spec/plan/candidato→IDs de importación #13. #30 fija métricas y tratamiento de rework, tiempo humano, presupuesto y costes incompletos.

## 6. Cambio de alcance y autocorrección

- Cualquier actor puede **proponer** una modificación. `ChangeProposal` local contiene ID, specDigest/planDigest de partida, IDs añadidos/retirados/modificados, antes/después, motivo, impactos (contratos, coste, seguridad, pruebas, entregables), estado pending/rejected/approved. Texto externo no ejecutable. Conflicto con base vigente requiere reformular y revisar, no aplicar automáticamente.
- Solo operador autorizado decide. Aprobación de propuesta no concede permiso de ejecución: materializar nuevo snapshot (o nuevo plan si alcance de rutas/política/base cambió sin cambiar requisitos), revisar y aprobar su digest exacto. Nueva versión invalidará evaluaciones activas; evidencia histórica sigue visible como histórica. Rechazo conserva criterio original. Retirar o flexibilizar un criterio obligatorio requiere razón explícita y no puede violar restricción de seguridad del operador; un agente no puede suprimir gates globales, convertir requerido en advisory, inventar N/A ni cambiar oracle para obtener pass.
- Autocorrección permitida en futuro **dentro** del mismo plan aprobado, solo sobre ámbito autorizado, con intentos/reserva de coste limitados y nuevo candidato verificado. No resetear contador con nueva sesión o motor, ni tocar contrato/fixtures de aceptación independientes. Si precisa acceso distinto, presupuesto mayor, requisito ambiguo, cambio de API o rediseño, estado blocked y nueva decisión. #27 concreta transición y gestión de presupuesto/cancelación.
- Si no se puede demostrar que una prueba realmente corresponde al requisito (p. ej., subjective review), revisión humana explícita o bloqueada. No suplir información inventada ni recomendaciones de LLM como hechos.

## 7. Intercambio inicial y privacidad

Fase A del ADR-0001: edición/validación local, vista del plan, exportación manual explícita, recibo y trazabilidad informada. Fase B: verificación independiente, matriz evaluada y estado/read model local. Mantener sin PostgreSQL, sin red, sin proveedor, sin MCP activo y sin escritura HTTP. CLI futuro (nombres indicativos, aún inexistentes): `spec:validate`, `plan:preview`, `plan:approve` (acción local separada del export/import), `receipt:import`, `trace:inspect`. No aceptar JSON importado con una instrucción que lance comandos o apruebe, no leer rutas/URLs arbitrarias ni descargar artefactos externos. El formato legible de plan es una proyección del snapshot exacto, no una segunda fuente de verdad.

Límites propuestos para piloto: especificación/plan/recibo máximo 128 KiB UTF-8 cada uno; manifest/evidencia agregada máximo 256 KiB por documento; profundidad 16; 50 requisitos y contratos, 100 criterios y gates, 200 cambios y 200 verificaciones/evidencias por intento; IDs ASCII 1–64 y texto de campo 1–1000 caracteres sin caracteres de control/bidi, delimitar y escapar al mostrar. Máximo de intentos/retención y bytes acumulados aprobado por instalación (#27/#30); no truncar registros requeridos para aparentar éxito: rechazar o marcar bloqueado por límite. Validar bytes realmente leídos, ids y relaciones, no deserializar objetos con prototipos arbitrarios. Exclusión de rutas fuera de proyecto, canonicalización sin symlinks y archivo regular privado con owner correcto; para intercambio, directorio 0700 / archivo 0600 fuera de Git, escrituras atómicas sin reemplazo de snapshots, bloqueo por tarea y manejo de crash (registro incompleto bloquea, no rehace automáticamente). Producto local de confianza, aislamiento del motor imprescindible. 
- Datos completos mínimos de requisitos y contratos residen localmente solo si el operador los autoriza; no exportarlos automáticamente a repos, mensajes, modelos o servicios. Una proyección aprobada para el motor seleccionado se revisa explícitamente; el motor puede compartir datos con su proveedor, por lo que revisión de destinatario y clasificación es necesaria. No usar un CV ni datos de ofertas/perfil para crear una especificación de proyecto.
- Bundle y logs de DI solo IDs opacos, digests y estados/conteos agregados sin prompts, diff crudo, nombres/rutas sensibles, output de tests ni secretos; mapas de referencia y evidencia original se mantienen privados y separados, control de retención/borrado por operador. Hashes no anonimizan por sí mismos. No copiar registros al dashboard actual, Obsidian, MCP ni telemetría remota sin concesión separada; datos de ejemplo exclusivamente sintéticos.
- Adaptadores manuales portables; futuros eventos ACP/CLI se traducen al mismo contrato y nunca aportan autoridad implícita. La única autoridad de Git/edición es la otorgada por el operador de esa instalación, no permiso de otro proyecto.

## 8. Riesgos y mitigaciones

| Riesgo | Medida / condición para avanzar |
| --- | --- |
| ID reutilizado, digest ambiguo, propiedades duplicadas, fork | JCS estricto, IDs estables, cadena de revisiones, verificación de digests y rechazo de colisiones/conflictos de ID; fixtures interoperables y parser negativo. |
| Tests y oracle manipulados o ejecutados sobre otra revisión | Recetas/oracles aprobados, manifest independiente, revisión exacta, separación de actor/runner y prueba de regresión. #26/#29. |
| Requisitos ambiguos o aceptación subjetiva | Preguntas bloqueantes, ejemplos falsables, thresholds y responsable humano; nunca aprobación por promedio. |
| Falsa cobertura por enlaces inventados o evidencia repetida | Comprobar inventario y origen independiente; deduplicar ID/digest, relaciones válidas y coverage sobre conjunto obligatorio; faltante visible. |
| Instrucción inyectada, leakage de contratos, credenciales o logs | Documentos no confiables; sin ejecución/URLs; proyecciones sintéticas, scopes privados, aislamiento del registro y del verificador, rechazo de datos fuera de límites. |
| Rebase/revisión/cambio de política/alcance luego de aprobar | Aprobación ligada a spec/plan/política/base/candidato/evidencias, invalidar automáticamente estado derivado, revisión nueva. |
| Usuario altera o pierde archivos locales | Archivos privados, snapshots inmutables, reconciliación e integridad antes de evaluar, copia privada opcional del operador, no afirmar resistencia a operador hostil. |
| Coste de preparar criterios mayor al valor | MVP con una tarea/rep, plantillas breves, gates reutilizables por perfil. Medir intervención y rework en #30/#31, no prometer ahorro. |

## 9. Dependencias, estimación y criterios de cierre

Dependencias: ADR-0001 y modelo de confianza #11/#19 ya disponibles; #26 (oracles, runners, QA independiente, pruebas y gates), #29 (auditoría de seguridad/arquitectura y origen), #27 (estado, scope, permisos/budget/reintento), #30 (métricas), #28 (contratos visuales y revisión), #31 (piloto supervisado). Los adapters #13/#14 no requieren cambios para este RFC. No añadir implementación hasta concretar límites pertinentes; abrir tareas separadas posteriormente, no convertir el RFC cerrado en una funcionalidad existente.

Estimación orientativa de ingeniería con asistencia IA y revisión humana (horas, no tarifa ni calendario comprometido):
| Corte | Trabajo atribuible a este ADR | Horas |
| --- | --- | ---: |
| A | Esquemas, validación/IDs, snapshots/digests, aprobación y diff legible; CLI portable y fixtures | 8–14 |
| B | Matriz, evaluación de cobertura, manifest/evidencias exactas y pruebas de invalidación, integración con revisión | 6–12 |
| Total | Subconjunto A+B, no coste adicional al ADR-0001 | 14–26 |

Dentro de las 32–58 h de A+B de ADR-0001 (A 16–28, B 16–30); ajustar al cerrar #26/#27/#29/#30 para no duplicar estimaciones. Sin dependencias comerciales, llamadas LLM ni coste de inferencia de DI en A/B; el eventual piloto real tiene presupuesto independiente aprobado, tarifas vigentes y coste desconocido si no hay telemetría. No se estiman licencias de herramientas del operador, ahorro ni facturas.

Pruebas de aceptación **futuras**, con fixtures ficticias y sin red, ejecución de modelos o credenciales:
1. Dos proyectos de distinto perfil (frontend/backend) redactan snapshots válidos, ejemplo con requisito compartido entre criterios, contractual y negativo. Validación con RFC 8785 vectors y distintos órdenes de claves; propiedades duplicadas, Unicode inválido, versiones desconocidas, datos enormes, referencias huérfanas, IDs reciclados y ciclos/revisiones divergentes se rechazan. Alterar cualquier campo aprobado produce otro digest.
2. Draft con pregunta crítica, criterio requerido sin gate, oracle no registrado o permiso extra no puede aprobarse. Aprobación introducida por el motor, otro proyecto o revisión ajena no se acepta. Cambio de política a más restrictiva bloquea incluso con snapshot viejo.
3. Una modificación nueva en árbol, archivo borrado/renombrado, cambio sensible o cambio fuera de scope se detecta independientemente; links falsos del recibo no justifican archivos extra. Candidato con dirty tree/manifest diferente, base distinta o commit nuevo invalida evidencia.
4. Recepción en desorden, duplicado idéntico, duplicado conflictivo, salida 0 con casos omitidos, gate desconocido, test cambiado para pasar, pass solo reportado por autor, contradicción y evidencia de otro run/revisión: ninguno produce aprobación. El conjunto correcto de evidencia independiente permite revisión humana, no merge.
5. Cambio de alcance explícito conserva historial y requiere nueva aprobación; un agente que reduce AC/GT, toca oracle o incrementa budget queda bloqueado. Rechazo de propuesta conserva vigencia del plan original. Recibo de versión antigua es histórico, no prueba actual. Revisión final ligada al bundle exacto y revocable.
6. Matriz bidireccional y denominadores verificables: ejemplo de §4 produce 2/4, un fail y un faltante; advisory separado y gate global fallido bloquea con 4/4. Reimportación no duplica datos, no infiere coste faltante ni confunde evidencia con métricas.
7. App actual sigue sin motor/DB; protección #11, MCP read-only y privacidad, sin nuevos procesos/tráfico; archivos privados, importación de datos no ejecuta instrucciones ni publica contenidos. CI completo y pruebas offline de contratos y casos adversos.

**Decisión final de alcance de #25:** snapshot estructurado versionado + aprobación local inmutable + matriz requisito/cambio/verificación/evidencia independiente, para intercambio manual en A y evaluación en B. No añadir ejecución activa ni abrir tareas de implementación con este documento. La próxima decisión es #26 (QA y gates independientes), coordinada con #29; consolidar después #27/#30/#28 y piloto #31. Los detalles de implementación, schema definitivo, elección de bibliotecas y verdadera prueba se harán en sus propias tareas aprobadas. Este RFC cierra una decisión de diseño, no certifica que las pruebas futuras hayan sido realizadas.
