# ADR-0004 — Autocorrección acotada, permisos, cancelación y escalado humano

- Fecha: 25 de diciembre de 2026.
- Issue: [#27](https://github.com/rubensr91/developer-intelligence/issues/27).
- Estado: decisión de diseño, sin implementación ni permisos de ejecución, gasto o publicación.
- Depende de [ADR-0001](0001-multiagent-architecture.md), [ADR-0002](0002-specification-traceability.md) y [ADR-0003](0003-independent-quality-gates.md). #29 completará requisitos de auditoría/aislamiento, #30 métricas, #28 UX y #31 piloto.

## 1. Objetivo

Queremos un flujo implementación → validación independiente → auditoría → corrección, repetible cuando un defecto sea corregible, sin bucles infinitos, gasto oculto, pérdida de trazabilidad ni agente que cambie las reglas para declararse exitoso. No queremos otro orquestador de subagentes; el motor externo administra su propia sesión/grafo, DI controla los límites y la aceptación del trabajo. Un fallo observado puede orientar una corrección, pero no concede permisos nuevos ni autorización de gasto.

**Decisión:** máquina de estados determinista por tarea, con intentos serializados e inmutables, reservas de recursos antes de cada acción externa, broker de permisos cerrado y registros de causa, evidencia y consumo. La fase A/B sigue siendo manual: DI valida documentos y recomienda una corrección; el operador decide y ejecuta por separado. Sin procesos de agentes lanzados por DI. La fase C/D activa solo será viable tras demostrar capacidades y aislamiento reales, no por una declaración del motor. Por defecto, no reintentar ni ejecutar automáticamente; si se aprueba un futuro modo acotado, estará sujeto a todos los controles de este ADR. Ni siquiera una entrega aceptada implica autorización de merge, publicación o despliegue.

No objetivos: volver a entrenar un modelo con errores, memoria automática de prompts, seguir una sesión indefinidamente, algoritmos de autoevaluación de calidad por LLM, modificar código del usuario sin alcance, integrar facturación o prometer control exacto de proveedores que no ofrecen límites, crear servicios remotos de ejecución, usar cuentas/suscripciones compartidas o heredar permisos de un repositorio a otra instalación.

## 2. Alternativas

| Alternativa | Beneficio | Restricción/riesgo | Decisión |
| --- | --- | --- | --- |
| Bucle del motor hasta CI verde | Rápido y autónomo | Puede consumir indefinidamente, omitir tests, mutar requisitos o fallar sin detectar bloqueo | Rechazado como control de DI; límites internos del motor complementan, no sustituyen |
| Orquestador integral propio y todos los subagentes dentro de DI | Centraliza pasos | Duplica coordinación, SDK, ejecución y costes; gran superficie de ataque | Rechazado por ADR-0001 |
| Solo timeout/reintentos fijos | Simple | No mide coste ni progreso, no resuelve ambigüedad, cancelación o retry desconocido | Insuficiente |
| Máquina de estados y ledger de límites + manual primero | Reconcilia estados y auditoría, conserva independencia del motor | Menor autonomía inicial, exige oracles y capacidades verificadas | **Elegida** |
| Motor activo / ACP + broker que confía en permiso declarado | Integración cómoda | Protocolo no aísla proceso, permite acciones fuera de callback, consumo no observable | Solo candidato C, si el control real se demuestra; no dependencia obligatoria |

## 3. Modelo de dominio y fuente de verdad

Separar el agregado `TaskExecutionV1` (tarea/plan versionado y estado derivado) de `AttemptV1` (una oportunidad autorizada de producir un candidato, con un único motor, ID opaco, base y relación con candidato anterior) y `OperationReservationV1` (permiso/límite concreto para una operación dentro del intento). Un intento puede incluir implementación, QA y auditoría, pero **cada fase se ejecuta/observa por separado**; los actores de QA/auditor no son el implementador ni pueden editar su candidato. La corrección produce un intento nuevo. Los eventos internos de subagentes pertenecen al motor y a su telemetría, no incrementan por sí mismos intentos de DI; sus consumos, concurrencia, peticiones, tiempos y permisos sí están dentro del sobre autorizado.

- Cada tarea tiene taskId, projectId, specVersion/specDigest, planDigest/policyDigest, baseCommit completo, revisión de ejecución, approvals vigentes y scope; taskId no cambia al cambiar el plan, motor, base, versión de requisitos o reiniciar DI. Cada intento registra runId, número consecutivo, plan/base, candidato previo si fue verificado, origen actor/capacidad, ventana aprobada y reserva, estado de operación (reservada, en curso, detenida, desconocida), candidato final/manifest/evidencias por digest cuando existan, motivo de salida, progreso y resultado.
- Un solo intento activo por tarea y un único escritor de un proyecto autorizado en el piloto; a lo sumo una ejecución externa por instalación de ingeniería en primera prueba activa. QA y auditoría se hacen secuencialmente sobre candidato congelado. El motor puede delegar internamente solo dentro de límites comprobados de slots/profundidad; si no puede verificarlos, no hay modo activo. No lanzar otro motor por falla ni duplicar sesión para conseguir pass.
- Contador de intentos consumido al reservar despacho, **antes** de lanzar/exportar para ejecución. Revisar preview no consume intento; autorización manual de despacho con reserva consume incluso si no llega recibo. Modo manual: la reserva refleja autorización del operador, no un mecanismo OS que impida que un usuario ejecute por fuera. Si no se sabe que no se despachó, se conserva ocupada y el intento consumido. No se resetea al reabrir, cambiar plan, adaptar motor, reimportar informe, repetir una fase o reiniciar. Si un motor se cae después de reservar, es posible perder un intento; preferimos contar conservadoramente a ejecutar dos veces.
- Operaciones distintas de implementación (p. ej. una validación de infraestructura o revisión humana) no consumen un nuevo intento de código si el candidato es idéntico, pero se reservan y cuentan en un límite separado de verificación/repeat y tiempo/recursos; no permiten cambiar código. Crear un nuevo candidato, nueva sesión de implementación o corregir un defecto cuenta como intento nuevo.
- Los permisos de plan, spec y política de ADR-0002 son condición previa. Al modificar alcance, política, base, límites, motor o receta se requiere aprobar nuevos digests según aquel ADR, sin heredar evidencias como actuales. Nueva revisión de tarea dispara evaluación nueva. Una autorización de presupuesto adicional, si permitida por política de instalación, es un incremento **explícito** de un techo acumulado (incluye todo lo anterior), no una segunda tarea con contador vacío.

## 4. Máquina de estados

Un reductor puro de dominio aplica eventos validados a snapshots. No produce efectos IO por sí mismo. La fuente de verdad es el registro local protegido, no el estado claim del motor, el último timestamp de un JSON ni los mensajes del orquestador. El motor/pipeline externo no puede imponer transición de aprobación. Se incorporan los estados propuestos en el ADR-0001 y se refinan los de validación/revisión de ADR-0002/0003.

```mermaid
flowchart TD
 D[draft] --> P[plan_approved]
 P --> S[attempt_reserved]
 S --> M[dispatched_manually]
 S -. modo activo futuro .-> I[implementing]
 M --> R[receipt_received]
 I --> R
 R --> V[validation_pending]
 V --> Q[validating]
 Q --> A[audit_pending]
 A --> U[auditing]
 U --> H[review_required]
 H --> Z[approved_for_review]
 Q --> C[correction_proposed]
 U --> C
 H --> C
 C --> S
 C --> B[blocked]
 S --> K[cancel_requested]
 I --> K
 Q --> K
 U --> K
 M --> K
 K --> X[cancelled]
 K --> O[unknown]
 O --> B
 B --> F[failed]
```

La arista C→S representa **un nuevo intento** y solo existe tras comprobar permiso/reserva/progreso y, en A/B, aprobación humana de despacho. El diagrama omite aristas transversales de invalidación, timeout y revocación por claridad; la tabla es normativa.

| Desde | Evento / guardia | A / efecto lógico |
| --- | --- | --- |
| draft | operador aprueba snapshot/plan/política/roles y entorno; requisitos sin ambigüedad | plan_approved |
| plan_approved o correction_proposed | autorización de despacho explícita vigente (modo manual); futuro activo con corrección acotada preaprobada, capacidad y controles comprobados; adquirir lease y reservar presupuesto/slot/attempt duraderos | attempt_reserved, nueva fila de intento; consumir un intento sin lanzar nada aún |
| attempt_reserved | proyección aprobada y operador confirma despacho manual, ID de correlación local; o supervisor activo acredita lanzamiento con identidad y límite | dispatched_manually o implementing; en manual DI no verifica proceso ni afirma que siga vivo |
| attempt_reserved o despacho | crash/timeouts, desconexión, resultado de lanzamiento incierto | unknown; no liberar lease/reserva ni emitir otro lanzamiento sin reconciliar |
| dispatched_manually / implementing | recibo válido y correlacionado, candidato exacto materializado y estado del ejecutor conocido; si solo reporte, guardar como tal | receipt_received; candidato congelado cuando se verifica origen/manifest; no gate pass por recibo |
| receipt_received | scope/base/política/manifest y terminación del implementador comprobados, entradas y oracles validables | validation_pending |
| validation_pending | verificador independiente autorizado y reserva de recursos válida | validating (manual se registra inicio de paso, no ejecuta DI) |
| validating | todos los gates exigidos para validación técnica aplicables pasan con evidencias independientes; gates asignados a auditoría siguen pendientes | audit_pending. Fail/unknown/not-run: no pasar automáticamente, aplicar clasificación |
| audit_pending | auditor independiente/preparación autorizados, candidato inmutable y recursos disponibles | auditing |
| auditing | auditoría requerida satisfecha, sin hallazgos críticos abiertos, todos los gates obligatorios incluidos los globales ahora verificados, límites/claims reconciliados | review_required |
| review_required | aprobación humana vinculada a candidato exacto y bundle vigente; sin pendientes ni conflictos | approved_for_review (estado de entrega, **no** publica/mergea) |
| validating/auditing/review_required | defecto reproducible, corregible dentro del scope, evidencia y causalidad suficientes, proceso/recursos previos detenidos/reconciliados, no riesgo crítico; revisión humana genera o confirma propuesta | correction_proposed, guardar intento cerrado como no aceptado; ninguna ejecución automática en A/B |
| cualquier fase antes de aceptación | cambio de scope/permisos, plan revocado, falta de oracle/independencia, política incumplida, ausencia de progreso, presupuesto/telemetría/entorno desconocidos | blocked con motivo; si proceso activo, detener/cancelar primero, conservar lease hasta confirmar terminación |
| cualquier fase activa/reservada | operador cancela, plazo duro agotado, revocación/violación de seguridad, supervisor perdido, consumo rebasa límite | cancel_requested (si no hay proceso confirmado y no se despachó, cierre conservador sin perder evento de reserva); cortar nuevos permisos/llamadas y ejecutar protocolo §8 |
| cancel_requested | terminación de todo árbol y recursos externos relevantes confirmada, cobertura financiera final reconciliada o reserva pendiente explícitamente retenida | cancelled por orden del operador o failed/blocked por timeout/política según motivo. Si quedan operaciones remotas desconocidas, estado unknown, no cancelled |
| cancel_requested / cualquier fase activa | terminación o resultado no se puede acreditar, respuesta tardía conflictiva, red perdida | unknown (ninguna aprobación/actividad nueva) |
| unknown | operador/supervisor confirma hechos de proceso/consumo, sin contradicción, cierre de reserva y revisión de motivo | blocked para decisión nueva, nunca salir por «no hay actividad reciente»; los datos históricos se conservan |
| blocked | operador resuelve dependencia, revisa y vuelve a aprobar plan (si cambia) y autoriza reanudar *solo con todos los procesos detenidos* | plan_approved (si no hay intento en curso) o etapa de evaluación pendiente sobre candidato exacto si sigue vigente; reservas/contadores no se reinician. No reset de un run desconocido |
| blocked/correction_proposed | agotamiento de política/tiempo/presupuesto definitivo, defecto persistente, operador rechaza | failed; termina esa ejecución sin aceptar |
| approved_for_review | se modifica candidato, bundle, plan, política o revocación | invalidación explícita de aceptación vigente; estado blocked/draft para nueva revisión. Registro de aprobación anterior es histórico e inmutable |

En todos los estados, el operador puede detener la tarea. Si nunca se despachó o todos los procesos y reservas están reconciliados se registra cancelled directamente; de lo contrario cancel_requested/unknown. Estados finales de un **intento** cerrado no se reabren. Estados failed/cancelled/approved_for_review de **ejecución** son terminales para esa revisión de ejecución; volver a trabajar requiere nueva decisión humana y nueva revisión, conserva taskId, historial y límites acumulados. Nunca un import, un timer, un mensaje del agente ni un restart inicia una ejecución. Un recibo tardío tras cierre se conserva como histórico si es válido, no resucita estado ni libera presupuesto. Una revocación prevalece sobre una respuesta tardía aunque indique pass.

### 4.1 Persistencia, atomicidad y recuperación

Contrato candidato de `ExecutionEventV1`: schemaVersion=1, taskId, runId si aplica, seq monotónica por agregado, eventId, eventType de catálogo cerrado, identidad/canal derivado de registro confiable, timestamp UTC, prevEventDigest, specDigest/planDigest/policyDigest, expectedStateVersion, referencias opacas y datos mínimos validados. Usar JCS SHA-256 con separación de dominio acordada en ADR-0002; digest no autentica actor. Reducer determinista con reloj inyectado para fixtures; timeout es evento de un supervisor/operador, no contenido no confiable.

- Una transición que reserva recursos tiene exclusión mutua y compare-and-set sobre stateVersion + generación de lease (fencing token interno sin autoridad externa). Escribir en un único journal/registro transaccional local **reserva + evento + consumo de contador antes de cualquier efecto**; luego proceso/acción explícita fuera de la transacción y registrar resultado/identidad. A/B solo archivos privados 0700/0600, dueño autorizado, rutas canónicas fuera de checkout, escritura atómica no reemplazar eventos, sincronización duradera del archivo/directorio según filesystem y pruebas de crash. Definir formato/locking en implementación; no simular transacción multiarchivo con varios renames sin prueba. Si no se puede garantizar atomicidad entre lease y ledger, no despachar. PostgreSQL opcional futuro con transacción y constraints, no requisito actual.
- Duplicado exacto de eventId/digest es idempotente; mismo eventId/digest conflictivo, seq perdida, reordenamiento, fork o transición fuera de estado se rechaza o se mantiene como observación histórica no autorizante; no deducir eventos faltantes. Resultados externos y evidencias pueden almacenarse aparte como reported, solo transiciones de confianza pasan por reducer. No permitir que el usuario/motor edite registro para «arreglarlo». Pérdida de ledger se considera unknown, se reconcilia con fuentes legítimas; copias locales privadas y política de retención sin borrar pendientes.
- Reservar antes de launch reduce duplicados, pero no garantiza exactly-once frente a un proceso o API externa. Si cae entre lanzamiento y registro del handle, la operación es indeterminada, lease/reserva siguen retenidos. Restart **solo** inspecciona el registro y reconcilia con el operador/supervisor por identificadores comprobados; no relanza automáticamente. Una lease expirada impide nuevas operaciones, no da prueba de que el worker anterior murió. No matar procesos por PID no correlacionado o nombre amplio, por riesgo de afectar otros trabajos. Fencing efectivo y supervisor que deniega acción con generación vieja, no mera etiqueta.
- A/B manual: exportación sin ejecutar; importar un recibo no concede permisos, no cambia aprobación, no abre URLs y no escribe artefacto externo. El estado se actualiza únicamente por acción registrada explícita del operador y validaciones. No se ofrece watchdog, cron, ejecutor de backend ni llamadas de IA por iniciar API/UI/MCP. #29 definirá protección del registro frente a proceso no confiable, no se afirma resistencia a administrador local hostil.

## 5. Política de presupuesto y límites

Todos los límites son **a nivel de tarea acumulados**, con sublímites más bajos por operación/intento y recurso. El conjunto efectivo es el más restrictivo de política de instalación, plan aprobado, capacidad del adaptador comprobada, autorización del operador y estado del ledger. Prohibido ampliar mediante un flag del motor, nuevo plan implícito o «si no hay dato uso 0». Si una dimensión exigida no se puede controlar/verificar, no habilitar modo activo.

| Límite | Semántica propuesta |
| --- | --- |
| maxAttempts | Número de despachos de implementación, incluye inicial y correcciones; por defecto de propuesta 1, nunca ejecución implícita. Piloto candidato 1–3 (inicial + hasta dos correcciones), aprobado explícitamente. |
| maxVerificationsPerCandidate / maxInfrastructureRepeats | Repeticiones de QA o auditoría sobre mismo candidato, separadas de intentos de implementación, no saltan presupuesto. Propuesta 1 matriz completa y 1 repetición de infraestructura autorizada para cada fase; no repetir falla funcional hasta verde. |
| maxTaskWallMs / maxAttemptWallMs / expiresAt | Deadline de tarea incluyendo esperas (UTC firme) y tiempo de intento/operación desde reserva (monotónico en supervisor). Propuesta de fixture 60 min de tarea y 20 min/intento, no tiempos por defecto de trabajos reales. Pausas humanas consumen ventana de expiración; medir por separado tiempo activo para métricas. Al reiniciar/desfase reloj, aplicar límite conservador y bloquear si reloj/tiempo restante no es verificable. |
| maxTokens / maxRequests | Cota total según unidad y stream único de control; incluye entrada, salida, caché y subagentes; definir alcance del contador del adaptador, truncamientos/compactions, requests, turnos y retries. Precontar/limitar cada request y subrequest; tokens observados parciales no son control. maxRequests cubre llamadas y reintentos, no solo éxitos. |
| maxCostMicroUsd | Cota adicional en USD entero seguro (microunidades), incluyendo coste marginal/consumo que se haya elegido para presupuesto. Requiere tarifas/moneda/modelo exactos y vigentes, máximo real aplicable, reserva conservadora. Suscripción/allowance es dimensión diferente, no convertirla en dinero, ni sumar precio de lista + cargo efectivo. |
| maxActiveSlots / maxDepth / maxFanOut | Límite de concurrencia y delegación dentro del sobre, un solo motor por intento; todos los descendientes comparten sobre, prohibido crear sesiones externas sin correlación. Piloto serial (1 intento por instalación), modo activo solo con capacidad verificada de imponer límites a herramientas/hijos. |
| maxCpu / memory / pids / disk / IO / output | Cuotas conjuntas a nivel de sandbox y límites reales de capturas, tamaños de doc, logs y número de eventos; no confiar en cooperación. Límite de permiso/calls, tiempo máximo de espera de aprobación; denegar/exceder detiene fase si crítica. |

Valores de ejemplo anteriores son **propuestas de fixture** para diseñar tests, no valores universales ni autorización. A/B manual conserva nulabilidad para tokens/coste desconocidos (modo manual/observación, no promesa de imponerlos); el operador confirma presupuesto externo y conoce límites de observación. En manual, cerrar una tarea sin medición completa de inferencia solo es admisible como decisión humana explícita sobre incertidumbre previamente aceptada; reflejar consumo desconocido y no acreditar que se respetó una cota no medible. No convertirla en piloto activo ni permitir nuevos despachos con operación previa indeterminada. En ejecución activa, si el modo sintético offline no realiza llamadas de inferencia, se fija explícitamente `maxRequests=0`, `maxTokens=0`, `maxCostMicroUsd=0` y se prueba que no hay red/credenciales. Para un piloto pago futuro, exigir todos los límites positivos necesarios, tarifas explícitas y mecanismo verificable antes de cualquier llamada. No establecer un valor comercial sin aprobación del operador. DI no contrata ni usa servicios de modelo en este ADR.

### 5.1 Ledger de reservas, reconciliación y controles

`BudgetPolicyV1` contiene unidades, límites acumulados, fecha de expiración, límites por intento/operación, catálogo permitido de adaptador/modelo/región/stream de control, versión y digest de tarifas si aplica, métrica de control y cobertura requerida. `OperationReservationV1`: ID opaco, taskId/runId, planDigest/policyDigest, operationId y tipo, actor/capacidad comprobada, importe máximo por dimensión, estado reserved/committed/reconciled/unknown, huella del plan, generación/expiry, referencia de resultado. No cargar tokens de métricas privadas ni precios desde texto del agente. 
   
Admisión determinista por dimensión acotada:
   
```
knownCommitted + outstandingReserved + newWorstCaseReservation <= effectiveLimit
```
   
Los sumandos son enteros seguros no negativos y unidades homogéneas; overflow o falta de inventario => blocked. Las reservas outstanding incluyen incertidumbre de ejecuciones/despachos previos; no liberarlas por timeout ni porque el proveedor no envió usage. Para tiempo, calcular margen real hasta deadline y reservar ventana que incluya cancelación/cleanup; no prometer terminar antes si el sistema no tiene control. Registrar coste incurrido conocido y una cota conservadora retenida de operación no reconciliada por separado; no presentarla como factura.
 
- Antes de intento y cada llamada futura, el controlador debe poder ver y **mediar** la acción o demostrar enforcement externo equivalente, precontar input con margen y fijar techo real output/requests/cache/subagentes y coste máximo sobre esa cota, incluyendo cualquier retry o tarifa adicional aplicable. Reservar todo el peor caso soportado; no autorizar la siguiente si no cabe. No doble reservar la misma unidad: el sobre padre reparte cuotas hijas bajo la misma reserva, no crea crédito nuevo. No sumar entrada/output/caché si el proveedor ya cuenta esos campos en total sin documentar semántica. LLM detrás de un IDE que hace llamadas internamente fuera de control es compatible con importación manual, **no** con presupuesto activo garantizado.
- Conciliar al terminar operación con evidencia de consumo normalizado del mismo stream, identity, resultado y cierre confirmado. Actualizar committed por consumo conocido, reservar íntegra la cota restante desconocida hasta conciliar; soltar solo excedente probado no consumido. Si la cota real se sobrepasa, bloquear y detener, registrar overrun y escalar: un preflight estimado no garantiza que factura nunca rebase. No esconder importe por rechazar respuesta ni eliminar eventos fallidos.
- Distinguir tres conceptos: máximos autorizados/controlados, consumo observado (lo que se conoce con cobertura), coste/tokens reales del proveedor (puede llegar tarde, desconocido). Los contadores del importador #13 son observaciones parciales, no medidor de enforcement: no suman streams nativo y Go que pueden solaparse, output incluye razonamiento, total input/output/cacheRead/cacheWrite según semántica, Go cargo/allowance/lista independientes. Usar un stream de control demostrado completo y único por dimensión o bloquear modo activo; registrar streams restantes en #30 solo como observaciones separadas. Un cero ambiguo de precio no es cero real; cambiar proveedor/modelo requiere nueva aprobación/versión de tarifa. No transferir cuentas/precios del usuario.
- Si proveedor tiene límite independiente de facturación realmente aplicado, utilizarlo como defensa adicional (no asumir que un aviso presupuestario o límite mensual es corte físico). Política de DI deniega ejecución activa con un motor que no puede limitar todas las categorías/excedentes de manera verificable. Si hay costes medidos asincrónicamente sin tope fiable, solo flujo manual con aceptación de incertidumbre o fixture sin inferencia.
- Para evitar loop de reservas, limitar cantidad total de permisos/requests/operaciones y modos de recuperación, no ejecutar fuera de plan. Consumo histórico no desaparece si se cancela, cambia política, se cambia modelo, se divide en subtareas o se reinicia. Nueva autorización humana de techo acumulado solo si política de instalación lo permite, con coste previo conocido/reserva indeterminada explícitos; no ampliar mientras queden operaciones sin terminar/conciliar. #30 concretará observabilidad y denominadores.

Ejemplo aritmético **enteramente sintético** (no tarifa real/modelo, no llamadas): techo de tarea ficticio 100.000 tokens y 100.000 microunidades USD; dos intentos máximos. Intento 1 reserva 40.000 tokens y 40.000 microunidades, consume 30.000 y 25.000 conocidos tras cierre. Intento 2 pide 60.000 y 70.000 (entraría con 90.000/95.000 acumulados). Si en el intento 1 se hubiera perdido telemetría, mantener reserva completa de 40.000 en ambas dimensiones, no acreditar 0; el intento 2 quedaría **bloqueado**, incluso si las otras dimensiones tenían saldo. En ambos casos debe existir cierre confirmado de intento anterior y ausencia de bloqueos antes de considerar corrección. Una reserva no es coste facturado. Un caso sin inferencia exige 0 requests y no permitir egreso, no una tarifa simulada.

## 6. Corrección y detección de falta de progreso

Una corrección dentro del alcance parte de un candidato anterior verificado y de un conjunto reducido de hallazgos normalizados (#26/#29), referencias a criterios y pruebas, no prompts/logs crudos. DI propone qué defecto resolver, no escribe instrucciones de shell ni deduce nuevos requisitos. El mismo plan sigue fijando base aprobada y ámbito; el candidato previo puede servir de checkpoint de trabajo solo si se verifica manifest y cadena con base, nueva sesión desechable y nuevo candidato exacto. Los cambios acumulativos se comparan contra base, no solo contra último intento, para no evadir alcance. Los gates obligatorios se repiten completamente sobre nuevo candidato, aunque el defecto fuese puntual. No reutilizar aprobaciones/evidencias como actuales. 

### 6.1 Clasificación de fallos y decisión

| Tipo / evidencia | Acción |
| --- | --- |
| Falla reproducible de lógica/contrato/UI, test negativo real, solución dentro de scope y recursos | correction_proposed, identificar AC/gate/finding, candidate digest, causa comprobada o hipótesis etiquetada, criterio que debe mejorar; manual requiere autorización del operador antes de nuevo intento |
| Infraestructura comprobada y recuperable (toolchain/fixture caída ajena al candidato) | revisión de operador, como máximo repetición autorizada del mismo gate/candidato dentro de sublímite, sin reimplementar ni ocultar fallo. Un timeout de servicio exterior no autoriza retry si resultado/consumo es desconocido |
| Fallo no reproducible/flaky, contradicción, oracle no fiable, evidencia parcial, missing capabilities, fallo desconocido | blocked + QA/operador; no retry until green, no corrección sobre una señal sin fundamento |
| Ambigüedad, cambio de recurso/API/contrato/perfil/scope, necesidad de más permisos/presupuesto, cambio de oracle | change-proposal ADR-0002, nueva aprobación de spec/plan si procede, no rebajar regla automáticamente |
| Hallazgo crítico, secreto detectado, posible fuga, vulneración de ámbito, aislamiento/capacidad no comprobados | detener/cancelar, escalar al operador/auditor, preservar evidencia redacted; no enviar secreto a motor, reproducirlo, probarlo ni realizar acciones externas no autorizadas |
| Agotamiento de intentos/plazo/presupuesto/permisos o falta de progreso persistente | failed o blocked según sea resoluble por nueva decisión permitida; informe del motivo, consumo y resultado más reciente, sin merge |

### 6.2 Señales de progreso mínimas

No medir progreso por tamaño de diff, líneas, mensajes del modelo, tokens gastados, «completado» declarado ni número de pruebas menos exigentes. Comparar únicamente candidatos con *mismo plan y política* y evidencia de QA independiente, usando:
- Manifest/tree digest (no solo commit: commits distintos con mismo árbol no son progreso funcional), alcance íntegro y revisión válida.
- Conjunto de IDs de criterios y gates obligatorios satisfechos sobre cada candidato (denominador congelado), y hallazgos verificables por gate/criterion/case/rule con fingerprint opaco estable versionado (sin logs/rutas ni stack crudo), estado/severidad definidos en #29.
- Un intento muestra progreso si elimina al menos un fallo reproducible de conjunto previo **sin introducir incumplimientos nuevos** ni perder cobertura/gates satisfechos y sin violar scope/policy. Una verificación incompleta no prueba progreso; bugs nuevos o cambio de severidad no cuentan como mejora por mera disminución de recuento. Si el primer candidato es incompleto, establecer baseline solo con cobertura comparable independiente; de lo contrario blocked.
- Detectar loop: mismo digest de árbol que un candidato previamente rechazado, o patrón de fingerprints/criterios ya visto con misma cobertura sin progreso, o alternancia A→B→A, o repetición de una falla corroborada sin mejora, o falta de candidato/evidencia en plazo. En primer caso no ejecutar otro intento de corrección solo por «he cambiado el mensaje». Para piloto, máximo dos correcciones aprobadas y **un intento consecutivo sin progreso** basta para escalar; elegir límite al aprobar plan (por defecto propuesta sin autocorrección). Si falla cambia de categoría sin cubrir ambos casos, se bloquea en vez de comparar falsos totales. No aumentar el límite porque un modelo asegura estar cerca.
- Si hay mejora insuficiente y presupuesto todavía disponible, solo se puede proponer otra corrección tras revisar los fallos restantes y verificar invariantes. En futuro activo, corrección acotada *preaprobada* por operador, sin violación ni cambio de ámbito, con límites y prueba de origen; si no se acreditan, intervención humana. Un modelo puede sugerir hipótesis, no decidir progreso o autorizar su propia nueva sesión.
- Guardar para revisión historial de intentos, fingerprints y estados, evidencia asociada, coste/tiempo y motivo; sin logs/prompt/árbol crudo. #30 diferencia corrección exitosa, intento sin progreso y tiempo/intervención humana.

Ejemplo ficticio: candidato A falla AC-02 límite inválido de la API de muestra y AC-04 privacidad. B corrige AC-02 pero introduce error AC-01, y AC-04 sigue desconocido: no se acredita progreso y se escala, no reintentar porque haya un pass más. Si B corrige AC-02 sin perder cobertura ni añadir fallo, queda AC-04 y puede proponerse segunda corrección si oracle disponible, presupuesto y límite lo permiten. Si C repite árbol de A o contradice evidencia de B sin resolver, stop. El caso exitoso requiere todos los gates QA y auditoría independientes, revisión humana; nunca merge.

## 7. Permisos cerrados y aislamiento

Este producto sigue monousuario loopback (#11), guard de API solo lectura, MCP #14 consulta limitada; no son sandbox para un motor local malicioso. La autorización del sistema de desarrollo para un proyecto no concede a un agente acceso a otro ni se hereda de acuerdos de este repositorio. DI debe separar autoridad de operador, coordinador, motor, QA, auditor y supervisor; las roles/capacidades declaradas no prueban enforcement.

`PermissionGrantV1` (futuro) local protegido: grantId, actor/rol y adaptador identificado por configuración de lanzamiento confiable, taskId/runId/projectId, specDigest/planDigest/policyDigest y candidate/base, actionId de catálogo, resourceIds acotados, destino/operación autorizados, límite de usos/bytes/tiempo, generación de lease, expiresAt, approvalId, decisión deny/allow-once/allow-scoped. No incluir credenciales o strings shell. Concesión se evalúa por el broker en la frontera donde ocurre acción, con política efectiva y control OS; expira/revoca si plan/candidato/actor cambia, si deadline/lease/revisión inválidos, intento cerrado o presupuesto sin reserva. Consumir uso de forma atómica antes de operación; replay/duplicados no amplían concesión. Resolver recurso a ID canónico y scope por operación con deny prevalente, no validar solo texto del path ni seguir symlinks. No confiar en claims del motor ni en descripciones de tool/permiso de terceros.

| Acción | Regla |
| --- | --- |
| Leer snapshot y repositorio de trabajo mínimo | Solo fuente/rutas autorizadas; excluir HOME/config/otros repos, vault, secrets, credenciales y datos reales no aprobados |
| Escribir candidato | Solo carril autorizado para implementador, workspace desechable; nunca registro, oracle, política, harness, git hooks/config, rutas fuera de scope. Config lock/CI/etc requieren autorización explícita y revisión independiente |
| QA/auditoría | Lectura de candidato y fixtures; harness/artefactos separados, sin modificar candidato ni oracle; no «aprobarse» como autor |
| Ejecutar herramienta de build/test | Solo receta de ADR-0003 fijada, verificación aislada de permisos, sin shell arbitrario desde entrada; controla también descendientes/plugins |
| Dependencias o red | Denegadas por defecto; preparación aprobada distinta con versión/integridad/destino fijos. Futuro proveedor: egreso mediante frontera de presupuesto y destino explícito si necesario, sin credenciales a código/herramientas, no red arbitraria |
| Acción crítica: publicar/push/merge/deploy, cambios de infraestructura/acceso, contactar terceros, secreto/producción, gasto nuevo o aumento de alcance | **No autorizada en A/B ni en piloto C/D de prueba.** Si un futuro RFC habilita una acción concreta, requiere nueva decisión explícita de operador, verificación de destinatario y capacidad, nunca inferida de un gate, tool result o aceptación. No hay merge automático. |

Un permiso solicitado desde un modelo puede estar influido por archivos, resultados o prompts de terceros. No ejecutar el comando o abrir URL para «ver qué hace»; presentar opción mínima por acción/target, los motivos y alcance a operador, o denegar si no se puede representar/verificar. No autoaprobar, no copiar permisos “alwaysAllow” de un IDE, ni usar root/sandbox deshabilitado. Adapters traducen solicitudes a categorías conocidas; desconocidas se deniegan. La documentación oficial [ACP Security Considerations v1](https://agentclientprotocol.com/protocol/v1/security) deja claro que el protocolo no impone aislamiento OS y las autorizaciones comunicadas dependen del cumplimiento del agente; los IDs declarados tampoco autentican proceso. Por tanto no confiar en ACP o MCP por sí solos, ni en modo “read only” nominal.

**Precondiciones para futuro modo activo:** una instancia desechable/VM/contenedor o frontera OS comprobada que limite usuario no root, montajes privados, egress, cuotas de procesos/CPU/memoria/disco/tiempo, sin sockets host ni HOME, sin envío de código/secretos no autorizado; control del supervisor separado, oracles y ledger inaccesibles al candidato, canal de datos mínimo. En Linux puede evaluarse cgroup v2 para límites de recursos y control de todo el grupo (ver [documentación del kernel](https://www.kernel.org/doc/html/latest/admin-guide/cgroup-v2.html)); por sí solo no aísla red/archivos/credenciales. Elegir y probar mecanismo real en C con fixture offline, #29 revisará riesgo y aislamiento. Si no hay capability/enforcement demostrados o quedan operaciones fuera de broker (p. ej. llamadas de modelo internas sin límite), seguir manual, no llamar herramientas «para descubrir» permisos. Autenticación/proveedor se configura por instalación y nunca forma parte de archivos del candidato, recibos o logs.

## 8. Cancelación, expiración y reconciliación de recursos

Cancelación es **protocolo supervisado**, no botón que da garantías que el motor no tiene. En A/B manual, DI puede registrar petición de cancelar y bloquear nuevos despachos, no cerrar un IDE/proceso externo: el operador termina el motor y confirma por canal local autorizado; sin confirmación y reconciliación, unknown. En C/D activo (si se aprueba), usar el adaptador para solicitar cancelación y supervisor de proceso/recursos como frontera independiente.

1. Al aceptar petición, timeout, revocación, riesgo o límite, persistir `cancel_requested` atómicamente; inadmitir nuevas operaciones/reservas/permisos y revocar grants y generación activa de lease para impedir acciones nuevas. Mantener reserva y exclusión del proyecto hasta terminación confirmada; revocar autoridad no significa liberar exclusión. Si había request externo en curso, detener admisión nueva primero; no borrar evidencia.
2. En modo activo, notificar cancelación cooperativa de la operación/sesión correlacionada; ACP v1 tiene mecanismo de [prompt turn / cancelación](https://agentclientprotocol.com/protocol/v1/prompt-turn), pero una solicitud no prueba terminación de todo hijo o coste del proveedor. Pasar una ventana breve predefinida dentro de deadline global (ejemplo fixture 5s de gracia, luego límite de limpieza aprobado). Si no termina, supervisor termina únicamente el grupo/instancia que posee y cuyo ID/metadata coinciden. No matar procesos del usuario ni otros proyectos con búsqueda por nombre; no apagar máquinas ajenas.
3. Verificar que supervisor conoce identidad de instancia/proceso y todos sus descendientes/operaciones, sin recursos activos (procesos, sesiones, puertos y escrituras) y cleanup completado con evidencia. No liberar mounts o borrar trabajo de usuario; solo limpiar workspace efímero propio, conservar manifest/evidencias mínimas. Detención local no garantiza que solicitud remota deje de facturar; si servicio remoto no puede confirmar estado/consumo, retener reserva, estado unknown y reconciliar por canal autorizado. No relanzar en otra sesión/modelo/proceso.
4. Si todo se acredita, conciliar presupuesto y cerrar cancelled/failed/blocked según motivo. Cualquier timeout de cancelación, supervisor caído, pérdida de conectividad, estado remoto ambiguo, recursos huérfanos o cleanup incompleto mantiene unknown (puede estar activo), impedir tareas que compartan proyecto/instalación. Invalidar futuras grants y rescatar solo datos mínimos autorizados. Mostrar diferencia entre cancelación solicitada y terminación confirmada.
5. Resultados tardíos tras cancelar no reactivan estado; si son corroborables pueden servir para conciliar consumo/historial. Una nueva ejecución requiere decisión humana, lease nueva y presupuesto que incluya lo anterior. No recuperar silenciosamente sesiones reusadas o background jobs.

En A/B no se crea un watcher ni automatización de cancelación de otras aplicaciones. En C un supervisor futuro necesita watchdog independiente, manejo de señales/descendientes, apagado verificado y test de crash/restart antes de usar cuenta/modelo real. Límites propuestos no garantizan nada en máquina que no pueda aplicar el control. Nunca hacer promesas de que una API remota cancelada no factura.

## 9. Escalado humano y visibilidad

Cuando no haya progreso, falta control/evidencia, se mueve requisito, hay petición de permiso, presupuesto consumido/desconocido o riesgo, el estado debe ser legible: tarea/plan, intento de N, fase, candidato y causas vinculadas a AC/gates/IDs opacos, qué se ha verificado y qué falta, presupuesto autorizado vs consumido observado/reservado/desconocido por unidad, tiempo restante conocido, estado de cancelación, cambios posibles y decisión requerida. No mostrar prompts, credenciales, rutas de usuario, logs ni datos corporativos; contenido extranjero traducido a enum/justificación mínima y escapada. No enviar a email/servicio/canal por defecto. #30 definirá vista/medición.

Opciones del operador local: detener/salvar trabajo efímero bajo política, resolver pregunta, revisar hallazgo y aprobar nuevo snapshot/plan, autorizar corrección acotada con techo acumulado, repetir verificación sobre mismo candidato si infraestructura recuperada, o rechazar definitivamente. No ofrecer «aprobar de todas maneras» un gate requerido incumplido. Una espera no implica consentimiento; timeout de aprobación no desbloquea. No confundir revisión de progreso o confirmación de recepción con aprobación de nueva operación o publicación. Propuesta de mayor presupuesto/permiso incluye diferencia exacta y nueva vigencia; nunca aconsejar saltarse seguridad. 

Para piloto #31: operador puede observar todas las fases en un único proyecto desechable de FE/BE a la vez; una corrección con defecto intencionado inocuo es suficiente para probar el contrato. Estado exitoso es candidato aprobado para revisión, PR solo si se aprueba explícitamente la publicación a proyecto de prueba y nunca merge automático. A/B seguirá ejecutable aunque ningún motor externo se instale.

## 10. Riesgos y mitigaciones

| Riesgo | Contención |
| --- | --- |
| Bucle de reintentos, actores multiplican tareas/llamadas | Intentos/requests/slots/depth/fan-out y presupuesto acumulados, evaluación de evidencia independiente, lease exclusiva, stop sin progreso |
| Reinicio, pérdida de recibo, duplicación de launch o consumo | Reserva duradera antes de efecto, idempotencia/dedup/versión de estado, unknown conserva reserva, reconciliación humana sin replay automático |
| Coste parcial, cached/reasoning duplicados, suscripción no comparable o overrun | Stream de control completo comprobado, unidad/tarifa fija, reserva conservadora, métricas parciales separadas, stop al faltar control, sin prometer factura |
| Permiso solicitado por contenido no confiable, actor suplanta rol, aprobación pasada | Catálogo deny-by-default, broker/scope, actor comprobado, granularity/expiry/lease y aprobación exactas, OS real; no autorizar por texto de agente |
| Cancelación aparentemente exitosa pero proceso/llamada sigue | stop de nuevos permisos, verificar todos los recursos/descendientes y consumo externo, unknown y bloqueo hasta conciliación |
| Agente altera criterios/oracle o esconde regresión | Digests, manifest base→candidato, QA y auditoría independientes, comparación de conjunto con denominador fijo, no progreso por suma de tests/edit distance |
| Exposición de datos desde logs o nuevos permisos | Proyección cerrada y redacción, no HOME/vault/credenciales/egress, fixtures, seguridad separada #29, ningún MCP de escritura |
| Tiempo/recursos del ordenador real agotados | Entorno desechable y cuotas, una ejecución piloto, supervisor y cleanup, no host sockets/root, si no hay mecanismo probado seguir manual |
| Estado local manipulado o recuperado parcialmente | Registro protegido, control de versión/seq/digest, reconciliar antes de operar, no afirmar tolerancia a host malicioso |
| Operador espera autonomía ilimitada | Modo manual por defecto, limites explícitos y menor de política/capacidad, información de incertidumbre, revisión humana y no merge |

## 11. Alcance, dependencia y estimación

- A: reductor de estados y contratos/eventos, reserva/contador lógico para intercambio manual, lease/observación histórica y decisión humana; **no** lanzar ni detener procesos de otros motores, ni llamadas LLM.
- B: evaluar evidencia, propuesta de corrección por reglas, detección de repetición/no progreso y reconciliación manual; añadir fixtures de errores/crash y vista local mínima. Mantener sin DB/proveedor/MCP activo. Habilitar harness solo según ADR-0003; no automatizar motor.
- C: únicamente spike opcional, offline con un proceso benigno sintético, con capacidad de cancelación y permiso denegado comprobadas, contabilidad simulada, sin ejecutar trabajo real. Antes depender de #29 y revisar política. D: piloto supervisado, con límites reales del motor/proveedor comprobados, aprobación específica del operador. Si controles no son viables, no promover modo activo. No abrir tareas de implementación a partir del RFC hasta concretar límites restantes y acordar alcance.
- #25 plan/revisión, #26 gates/oracle/proveniencia, #29 auditoría/aislamiento, #30 cobertura de consumos/benchmark, #28 UX, #31 piloto. Conservar actuales #11 seguridad, #13 métricas históricas de solo lectura y #14 MCP sin efectos. No añadir permiso, dependencia, cron, DB, registro central ni modelo a MVP por este documento.

| Corte | Esfuerzo orientativo ingeniería asistida y revisión humana |
| --- | ---: |
| A | 5–9 h (reducer/eventos, límites y reservas lógicas, idempotencia, manual) |
| B | 4–8 h (progreso, clasificación, integración QA, reconciliación e informes sintéticos) |
| C | 6–12 h (subconjunto del spike, capacidad/permiso/cancelación y enforcement fixture) |
| A+B | 9–17 h, subconjunto de las 32–58 h de ADR-0001 |

C incluido en 12–24 h del ADR-0001, no coste adicional. Los trabajos se solapan con contratos/estado de #25 y QA #26; al resolver #29/#30, reestimar total por entregables sin sumar RFCs en bruto (si no cabe, reducir A/B a manual, no reducir seguridad). No compromiso de calendario o precio, no coste de inferencia de DI en A/B/C fixture; D requiere presupuesto aprobado con medición/capacidad reales (no tarifas inventadas ni promesa de ahorro). No se financia, activa ni integra cuenta comercial por este RFC.

## 12. Criterios de aceptación para implementación futura (no ejecutados)

1. Fixtures FE y BE generan estados por eventos validados; transición inválida, evento duplicado idéntico/conflictivo, claim de pass del motor, permiso expirado y plan revocado no habilitan ejecución ni aprobación. Caso feliz con QA/auditoría completas pasa a revisión humana y luego approved_for_review sin merge.
2. Cada despacho cuenta antes de ejecución, incluyendo crash entre reserva y launch. Dos escritores concurrentes no admiten el mismo intento. Reimportar, reiniciar, reabrir o cambiar proveedor/spec no resetea contador, lease o presupuesto. Crash con lanzamiento desconocido no repite automáticamente; recuperación exige reconciliación.
3. Tests de ledger con límites exactos/overflow/número negativo, reserva atómica, cuotas padre/hijo, intentos y requests fallidos, coste parcial/desconocido, cambio de tarifa, consumo duplicado entre streams, overrun y dato tardío. Ejemplo aritmético §5.1 deniega al mantener reserva. Ningún presupuesto aprobado implica contrato pagado; fixture $0 sin red ni credenciales.
4. Comparar progresos con mismo plan, cobertura completa, conjunto de hallazgos; misma tree con commit distinto, ciclo A→B→A, cambio de oracle/denominador, nuevo fallo y tiempo agotado llevan a blocked/failed. Defecto corregible propone un intento nuevo, no ejecutar en A/B; si cambia scope o requiere permiso, nueva aprobación. Repetición de infraestructura sobre mismo candidato respeta límite; no retry hasta verde.
5. Fixture de permiso: actor/rol/acción/recursos/lease coinciden, allow-once no se reutiliza, expirado/revocado y path desconocido/escape denegados, tool result no autoriza; no crear decisiones por petición del motor. Si no hay enforcement, modo activo no disponible. C prueba aislamiento sintético y límites en supervisor/entorno autorizado sin procesos ajenos.
6. Cancelación manual no afirma proceso detenido; petición de cancelación activa futura, ACK sin terminación, timeout, crash, pérdida red, hijos aún vivos/cleanup error, consumos remotos no confirmados quedan unknown y bloquean. Confirmación verificada cierra, no libera incertidumbre; eventos tardíos no reviven tarea ni aprobación. Control de cuota y deadline incluye cierre. No matar procesos fuera de identidad correlacionada.
7. Secretos/privacidad/rutas/scope y ausencia de red/modelo para A/B/C fixture, registro local privado y protegido, docs/API/MCP no ejecutan por importar; métricas normalizadas sin logs/prompts y sin datos privados. CI completo existente Node 22/24/26, arranque sin motor/DB, nuevas pruebas offline del reductor y contratos. Piloto real #31 posterior autorizado.

**Decisión final de #27:** autocorrección solo dentro de plan aprobado, con máquina de estados, contadores y recursos acumulados, evidencia independiente, límites, revocación/cancelación de confianza y escalado humano. Mantener A/B manual y sin efectos; C/D solo con capacidades demostradas y aprobación nueva. Los siguientes RFC de la secuencia son #28 (UX/UI) y #29 (auditoría), seguidos de #30 y #31. Este RFC cierra el diseño, no la implementación ni ejecución de los controles.
