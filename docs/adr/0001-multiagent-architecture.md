# ADR-0001 — Arquitectura multiagente independiente del IDE

- Fecha: 25 de diciembre de 2026.
- Issue: [#24](https://github.com/rubensr91/developer-intelligence/issues/24).
- Estado: decisión de diseño para la siguiente fase; **no equivale a implementación, autorización para ejecutar agentes, ni aprobación de gastos o publicación**.
- Contexto: MVP autohospedado de inteligencia profesional ya operativo. El usuario utiliza OpenCode, pero el sistema debe servir a un desarrollador frontend, backend, full stack, QA, diseño, seguridad o plataforma, independientemente del IDE o proveedor.

## 1. Problema y objetivos

Developer Intelligence ya dispone de radar tecnológico, ofertas autorizadas, análisis de habilidades, informes, exportación local, importación de métricas v1 (#13) y un MCP de consulta local (#14). No posee un ejecutor de tareas de programación. Los motores de agentes existentes tienen su propio ciclo de sesiones, herramientas, delegaciones, permisos y selección de modelos. Duplicarlos significaría competir con ellos, mantener integraciones frágiles y perder trazabilidad.

La fase de ingeniería debe permitir:

1. Definir qué entrega se pretende, qué criterios deben verificarse y qué recursos están autorizados, antes de delegar.
2. Elegir perfiles técnicos y capacidades según la tarea, no según la marca del IDE.
3. Delegar en un motor instalado y autorizado por el operador, sin imponer dependencias privadas ni cuentas concretas.
4. Recoger evidencias reproducibles y métricas por tarea/attempt, distinguir observación de aprobación y permitir revisión independiente.
5. Escalar fallos, costes desconocidos o peticiones de permiso a una persona. No permitir que el agente modifique las reglas para aprobar su propia entrega.

No objetivos: implementar un IDE, chat LLM, mensajería entre subagentes, un motor de edición/shell propio, un marketplace de agentes, un servicio SaaS multiusuario ni ejecución desatendida. No contratar modelos, conectar cuentas, enviar código o habilitar fuentes por este ADR.

## 2. Alternativas evaluadas

| Alternativa | Beneficio | Restricción/riesgo | Decisión |
| --- | --- | --- | --- |
| A. Orquestador integral propio sobre APIs LLM | Control total sobre plan, prompts y herramientas | Reimplementa sesiones, delegación, ejecución, recuperación, facturación, permisos y sandbox; gran superficie de ataque y dependencia de modelos. | Descartada para este producto. |
| B. Dependencia directa de un IDE o de su API privada | MVP rápido para una sola configuración | Bloquea otros IDEs, cambios de versión rompen el producto; acopla el entorno del usuario y puede duplicar su orquestador. | Descartada como núcleo; adaptadores específicos opcionales y versionados sí. |
| C. Solo MCP | Ya tenemos servidor de consulta y estándar de herramientas/contexto | Un MCP no es un protocolo de control de sesiones de agentes; convertirlo en puerta a shell, archivos y merges rompería la frontera de #14. | Mantener MCP read-only; jamás usarlo como ejecutor genérico. |
| D. Solo ACP | Estándar de sesiones, turnos, actualizaciones, capacidades, cancelación y peticiones de permiso | No todos los motores implementan las mismas capacidades/versiones; no proporciona un sandbox ni garantía de presupuesto, de identidad o ejecución. | Preferido como transporte de un futuro adaptador activo, no como contrato interno ni requisito del MVP. |
| E. Control de entregas independiente + adaptadores | Reutiliza una sola orquestación del motor, permite intercambio manual, pruebas deterministas y control de qué evidencia se acepta | Requiere un contrato de intercambio, compatibilidad y pruebas por adaptador; menor automatización inicial. | **Elegida.** |

MCP conecta herramientas y contenido al agente. ACP (Agent Client Protocol) conecta un cliente con el agente y sus sesiones. Son complementarios. [Overview ACP v1](https://agentclientprotocol.com/protocol/v1/overview) y [seguridad ACP](https://agentclientprotocol.com/protocol/v1/security). ACP documenta que el proceso conserva sus permisos del sistema operativo y que las peticiones de permiso dependen de que el agente cumpla la decisión; por tanto, un cliente ACP no debe considerarse una frontera de aislamiento. La negociación tampoco prueba por sí sola que una capacidad esté correctamente ejecutada.

## 3. Decisión: capa de control local, no otro motor de agentes

Mantener el monolito modular de Developer Intelligence. Añadir, cuando se aprueben las tareas de implementación, un contexto de dominio separado para entrega de software. El control de entregas establece la especificación, asigna responsabilidades y decide la aceptación a partir de evidencias; **el motor elegido controla su sesión y su grafo interno de agentes**. No reimplementar herramientas, buzones, contextos de conversación, ejecución de modelos o subagentes internos.

```mermaid
flowchart TD
  U[Operador y revisión humana] --> D[Developer Intelligence: especificación, política, registro]
  R[Catálogo de roles y capacidades] --> D
  D --> P[Plan exportado y recibo importado: MVP manual]
  P --> E[Motor externo autorizado]
  D -. futura ejecución explícita .-> A[Adaptador local / ACP si es compatible]
  A -. sesión aislada .-> E
  E --> W[Workspace desechable y acotado]
  W --> Q[Validación independiente y evidencias]
  Q --> D
  E --> M[Adaptador de métricas v1]
  M --> D
  D --> V[Vista de estado y métricas]
  D --> C[MCP de consulta: sin ejecución]
```

| Componente | Dueño y responsabilidad |
| --- | --- |
| Dominio de entrega | Developer Intelligence. Plan versionado, ID de tarea, criterios, perfil/roles, presupuesto, estado y relación evidencia→requisito. Sin importar SDK de IDE. |
| Registro local de capacidades | Declaraciones de adaptadores/roles permitidos, versión, perfil técnico, capacidades requeridas y comprobadas, proyecto autorizado y límites. No catálogo de ejecutables descargados automáticamente. |
| Adaptador manual | Exportar plan legible y mínimo; el operador elige y ejecuta su motor por separado; importar recibo y métricas explícitamente. Ninguna llamada a modelos, shell ni otro proceso desde DI. |
| Adaptador activo futuro | Proceso CLI separado y opt-in, vinculado a un motor instalado explícitamente. Transportes ACP v1 si admite el subconjunto requerido; adaptador CLI/SDK cuando corresponda. Nunca recibe una línea de shell del navegador o de un documento. Un intento tiene un solo motor y un único dueño. |
| Motor externo | Ejecuta sus agentes, razonamiento, herramientas, contexto y comunicación entre roles según su propia configuración y restricciones. OpenCode ya ofrece agentes primarios/subagentes y límites de permisos; configuraciones opcionales como myopencode añaden colaboración interna. DI no copia ni gestiona esa configuración. |
| Validación independiente | Runner/operador confiable, distinto de quien implementó. Comprueba artefacto exacto, comandos permitidos y requisitos; registra resultados verificables, sin confiar en el texto del agente. Detalle de #26 y #29. |
| Observabilidad | Reutiliza `MetricsImportV1`/`TaskMetricsV1` existentes para los datos observados por tarea, con seguimiento de cobertura y evidencia; #30 define extensiones. |
| UI / MCP | Presentan resúmenes normalizados. La API actual sigue protegida como solo lectura (#11) y el MCP (#14) conserva únicamente sus consultas existentes. No añadir endpoints activos ni herramientas de escritura por este RFC. |

El backend actual, radar, ofertas, perfiles de aprendizaje, modelo de informes y Obsidian continúan funcionando aun cuando no exista motor de programación ni configuración de ingeniería. El nuevo módulo no debe añadir dependencias obligatorias de motores o proveedores, ni iniciar tareas al arrancar la API, al consultar el dashboard o recibir una notificación.

### 3.1 Integraciones y evidencia inicial (no soporte implementado)

| Motor | Superficie documentada que se investigará | Estado para DI |
| --- | --- | --- |
| OpenCode V2 | [ACP](https://opencode.ai/docs/cli/acp/): proceso local por stdio, capacidades, sesiones y cancelación; [agentes](https://opencode.ai/docs/agents/), [permisos](https://opencode.ai/docs/permissions/). También CLI con salida estructurada y API pública de su versión. | Primer candidato de adaptador activo; #13 ya importa métricas locales de myopencode, no ejecuta motor. ACP documentado, **no se ha probado su ejecución**. |
| Codex | [Modo no interactivo](https://learn.chatgpt.com/docs/non-interactive-mode), CLI con eventos JSONL y sandbox. | Candidato, sin adaptador implementado ni pruebas. |
| Claude Code | [CLI](https://code.claude.com/docs/en/cli-reference), modo no interactivo, formatos estructurados y permisos. | Candidato, sin adaptador implementado ni pruebas. |
| Gemini CLI / sucesor compatible de Google | [Modo ACP](https://geminicli.com/docs/cli/acp-mode/) y [headless](https://geminicli.com/docs/cli/headless/) documentados; revisar la [transición a Antigravity](https://geminicli.com/) y disponibilidad/licencia efectiva antes de elegir binario o versión. | Candidato, sin adaptador implementado ni pruebas; la transición del producto refuerza la independencia del motor. |
| Cursor y otros agentes/IDEs | Evaluar protocolo/CLI/SDK realmente disponible, términos del servicio y capacidades por versión. | No confirmados; siempre podrán participar manualmente si exportan un recibo válido. |

ACP sería cliente→agente como proceso independiente, nunca desde un navegador. OpenCode ACP documenta un servidor privado y mensajes JSON-RPC locales; la sesión carga la configuración del proyecto y las capacidades anunciadas. Un futuro spike probará negociación, permiso denegado, sesión descartable y cancelación con una fixture, sin login ni modelos reales hasta autorización. No utilizar auto-approve, bypass de permisos o acceso remoto público; los scripts/herramientas del proyecto también pueden ser no confiables. No reutilizar una suscripción/cuenta del usuario para ofrecerla a terceros; comprobar licencia y modalidad de uso por adaptador.

## 4. Perfiles técnicos y permisos

Separar tres dimensiones: **rol** (responsabilidad), **perfil tecnológico** (stack y verificaciones) y **capacidad del adaptador** (lo que puede ejercer, comprobado en esa instalación y versión). Un rol no implica un proveedor, un modelo o un nivel de permisos. Un mismo agente puede soportar varios perfiles, pero no puede ser el aprobador de su propia entrega.

| Perfil/rol | Trabajo permitido propuesto | Evidencia esperada | Límite |
| --- | --- | --- | --- |
| Coordinador/planificador | Leer especificación y preparar plan/trabajos, identificar incógnitas | Criterios versionados y lista de entregables | No validar su cambio ni editar/ejecutar por defecto |
| Especialista frontend | UI/cliente según stack declarado (Angular, React, Vue u otro) | Diff acotado, typecheck, pruebas de componentes | Solo rutas del carril y comandos aprobados |
| Especialista backend | Contratos HTTP, persistencia, dominio según stack | Diff, tests unitarios/integración, contrato | No migrar DB real, no acceder a secretos o infraestructura |
| Full stack / mobile / data / plataforma | Combinar capacidades declaradas y rutas autorizadas | Pruebas del stack y límites de integración | Excluir carriles que no aplican; no ampliar alcance por etiqueta |
| DevOps | Proponer CI/CD, infraestructura y comandos reproducibles | Configuración/diff y diagnóstico sintético | No deploy, producción, acceso cloud o credenciales |
| Diseño UX/UI | Propuesta visual, accesibilidad, estados, responsive | Artefacto local y criterios verificables | No publicar diseños ni decidir cuestiones subjetivas sin revisión humana |
| QA independiente | Validaciones de aceptación obligatorias sobre revisión exacta | Códigos de salida, recuentos, prueba reproducible, referencias | No relajar pruebas, umbrales o requisitos; no editar cambio |
| Arquitectura / seguridad | Auditar contratos, dependencias, límites y riesgos | Hallazgos severidad/evidencia y revisión de falsos positivos | Sin pruebas ofensivas, secretos ni ejecución arbitraria; no merge |

Los perfiles de tecnología serán configuración por instalación (p. ej. `frontend-typescript`, `backend-node`, `backend-jvm`, `qa-browser`), no listas fijas de personas ni preferencias heredadas del perfil profesional. Selección determinista inicial: intersectar requisitos del trabajo, capacidades registradas y concedidas, y motor comprobado; si falta una capacidad crítica, estado `blocked`, no fallback silencioso. No seleccionar un modelo por nombre inventado ni por una etiqueta marketing; el operador confirma motor/modelo y presupuesto. El adaptador debe distinguir **documentada**, **probada**, **no disponible/desconocida**, y **restricción efectivamente aplicada**. Solo una capacidad probada y explícitamente concedida habilita una acción futura; una autodeclaración del motor nunca concede permisos. 

Los roles tienen ámbitos explícitos de lectura/escritura y verificación, con una revisión de Git en el plan. El alcance se representa mediante IDs y rutas relativas canónicas de un proyecto autorizado, nunca rutas/argumentos de un cliente no confiable. No construir comandos a partir de texto de un agente, issue, nombre de rama o recurso; los futuros comandos de verificación provienen de plantillas locales de ejecutable/argumentos revisadas por el operador. Los hooks y reglas de un motor (incluidos controles por rutas o prefijos) no son un sandbox: los complementa aislamiento a nivel de sistema operativo, credenciales acotadas y política de proceso. Nunca ejecutar con root, acceso completo al HOME o credenciales de un repo distinto.

## 5. Contratos candidatos versionados (borrador, todavía no código)

Evitar que objetos de un IDE se filtren al núcleo. Los nombres siguientes son un bosquejo para #25–27, a concretar mediante schemas cerrados y pruebas antes de implementar:

| Contrato | Campos mínimos / semántica |
| --- | --- |
| `TaskPlanV1` | `schemaVersion`, `taskId` opaco, `specVersion` y digest, proyecto local autorizado por ID, commit base exacto, requisitos/criterios de aceptación con IDs estables, entregables, perfiles/roles requeridos, ámbitos, límites y gates obligatorios. Texto estrictamente mínimo y local; no exportar secretos ni datos del cliente. El plan aprobado es inmutable; cambiar alcance produce revisión y aprobación nuevas. |
| `EngineCapabilitiesV1` | ID/versión adaptador y versión del motor verificada, capacidades declaradas y probadas con fecha (plan/manual, ejecución, aislamiento, evidencia, telemetría, cancelación, concurrencia), limitaciones, estado de configuración. No admitir capacidades desconocidas como disponibles. |
| `RunReceiptV1` | `runId`, `taskId`, `specDigest`, intento, adaptador/versión, revisión base/final observada, timestamps, estado, descriptor de perfil, IDs de evidencia, métricas disponibles o desconocidas. El recibo no concede permisos ni certifica aprobación. No líneas de comandos, logs completos, prompts, diffs, código ni identificadores de sesión crudos. |
| `EvidenceRefV1` | ID, tipo (test/build/lint/contrato/revisión), origen probado, revisión exacta, ID de criterios, timestamp, estado `pass/fail/not-run/unknown`, digest de evidencia y conteos; referencia local opaca, no ruta arbitraria ni contenido de terceros. |
| Métricas | Reutilizar contrato de #13; no sumar streams nativo/Go, distinguir coste parcial/desconocido y usar correlación local explícita taskId→runId→ID de observación. Identificadores de importación son opacos; la coincidencia temporal por sí sola no prueba atribución. No doble conteo de reimportaciones. |

Ejemplo **sintético conceptual**, no un formato implementado ni permisos reales:

```json
{
  "schemaVersion": 1,
  "taskId": "example-task-001",
  "specVersion": 1,
  "projectId": "example-sandbox",
  "baseCommit": "<commit-fijado>",
  "criteria": [
    { "id": "AC-1", "description": "Un endpoint de ejemplo responde 200", "verification": "integration-test" },
    { "id": "AC-2", "description": "Una entrada inválida se rechaza", "verification": "integration-test" }
  ],
  "profile": "backend-example",
  "roles": ["implementer", "qa"],
  "requiredGates": ["build", "tests", "independent-review"],
  "execution": "manual",
  "budget": { "maxAttempts": 1, "maxWallMinutes": 20, "maxTokens": null, "maxCostUsd": null }
}
```

Un límite monetario o de tokens desconocido en este ejemplo no autoriza ejecución automática ni facturación; el modo manual requiere decisión explícita del operador. En futuras ejecuciones activas, reservar presupuesto conocido antes de cada intento y no continuar automáticamente si no se puede estimar o limitar de forma confiable. Los límites finales y estados concretos se definen en #27 y #30.

Intercambio y almacenamiento: CLI explícita de export/import (ruta elegida por operador), archivos JSON schema-versioned y limitados en bytes/elementos, validación de IDs, fechas, límites, enum y campos cerrados, archivos privados fuera de Git (directorios 700, archivos 600 POSIX, sin symlinks). Nada se instala ni se persiste implícitamente. Una misma combinación plan/revisión/run o evento se importa idempotentemente por ID y digest; conflicto de contenido para el mismo ID se rechaza. Si hay desorden, pérdida de eventos o fallo, mantener cobertura incompleta y escalar; no reconstruir como éxito. MVP no necesita DB propia ni modifica tablas existentes; si justifica persistencia posterior, añadir almacenamiento separado vía interfaz de dominio y migraciones, sin forzar PostgreSQL para los usuarios actuales.

## 6. Flujo de entrega y límites

Propuesta de fases (no implementación):

```
draft -> plan_approved -> dispatched_manually -> receipt_received
      -> validation_pending -> review_required -> approved_for_review
                             -> blocked / failed / cancelled / unknown
```

- El operador revisa requisitos, criterios, commit, ámbitos, motor/perfiles y presupuesto antes de aprobar el digest de un plan. No hay despacho por un evento del radar ni por entrada extraída de una PR.
- Se exporta el plan a un workspace seguro, el usuario invoca el motor externo que prefiera. El motor es responsable de delegar internamente. A la vuelta se importa un recibo validado y se asocia a la revisión resultado exacta mediante el vínculo local. Modo manual y actor humano constan como tales.
- El implementador aporta propuestas/evidencias, pero el resultado que declara queda `unverified` hasta que verificaciones independientes lo confirman. QA obtiene revisión/base exacta en workspace independiente de solo lectura y runner permitido, con permisos separados. Aprobación significa que una persona tiene evidencias suficientes para revisar, no que exista autorización de merge. Si cambió el SHA final, invalidar los gates y la aprobación anterior.
- El piloto inicial debe poder cerrar una tarea sintética sin ninguna invocación LLM. No se autoaprueban operaciones críticas, no se hace push, merge, despliegue, contratación, acceso a recursos privados ni escritura fuera del ámbito. Si se autoriza publicación de una PR futura, debe ser rama de trabajo y destino aprobado por el operador; fusión humana aparte. Permisos particulares de esta conversación o repositorio **no se heredan por el producto**.
- Fallos de formato, motor no instalado, capacidad no comprobada, resultado incompatible, evidencia faltante, budget desconocido, timeout, crash o aprobación vencida cierran operaciones en estado no exitoso y requieren nueva decisión. No reintentar por defecto. #27 decidirá corrección acotada y recuperación. Si un adaptador activo futuro cancela una sesión, la cancelación es solicitud, no confirmación: comprobar terminación del proceso y no iniciar otro mientras el anterior pueda operar; si no se confirma, bloquear.
- El adaptador activo futuro requiere sonda de compatibilidad versionada, proceso de vida acotada, una nueva sesión y workspace desechable por intento, entornos sin credenciales heredadas innecesarias, denegar egress desde herramientas de código y permitir solo el tráfico explícito que necesite el proveedor autenticado. No permitir rutas de HOME, montajes u otros proyectos, filesystem arbitrario, plugins de repositorios no confiables ni MCP de ejecución. El broker de permisos (#27) debe correlacionar actor, acción, revisión, objetivo y caducidad; denegar si no coincide o si no se puede aislar y controlar. No lanzar un binario desconocido para descubrir capacidades.

## 7. Seguridad, riesgos y mitigaciones

| Riesgo | Mitigación propuesta / condición de salida |
| --- | --- |
| Duplicar el orquestador o delegaciones recursivas | Un único motor por intento; DI solo controla etapas externas y aceptación. Limitar fan-out, profundidad y slots; motor decide su coordinación interna. Si no puede demostrar límites, ejecución manual. |
| Falsa sensación de permisos | ACP/MCP/roles son protocolos, no sandbox. Recursos canónicos, aislamiento OS/worktree, usuario de mínimos privilegios, sin tokens de push ni permisos de producción; las aprobaciones no sustituyen capacidad de control. |
| Prompt injection a través de fuentes, issues, repositorios, agentes y logs | Datos como datos; no obedecer instrucciones extraídas ni permitir que definan ejecutables, permisos o canales de datos. Proyección cerrada y escapes, no resultados crudos. |
| Agente que cambia tests/requisitos para pasar | Digest de especificación y gates inmutable, validación confiable independiente sobre commit exacto; fail/not-run/unknown obligatorio bloquea. #25–26 y #29. |
| Coste inesperado, suscripción no equivalente a factura | Preflight y reserva de presupuesto, límites de tiempo/tokens/intentos, cancelar/escalar si no se conoce o no se puede hacer respetar, totales observados y parciales; no sumar streams. #27/30. |
| Rutas, symlinks, automatizaciones y credenciales | Solo proyecto de prueba aprobado, archivos sensibles fuera del workspace y del entorno; no montar vault o configuración global por defecto; no secretos en Git, DB, navegador, logs o prompts. No doble lectura de sesiones privadas. |
| Versiones/proveedores cambian protocolos o precio | Probar versión exacta/capacidades, fallar cerrado ante campos inesperados, adaptadores opcionales con compatibilidad documentada, sin versiones inventadas de modelos ni precios por defecto. |
| Resultados perdidos, duplicados, crash | IDs estables, correlación, dedup por digest, registro mínimo de cambios de estado y escritura atómica/bloqueo; reconciliación manual, sin relanzar cuando se desconoce el resultado. |
| Riesgos laborales/de datos y atribución errónea | No almacenar datos corporativos o clientes en fixtures; planificación con repositorio desechable, datos sintéticos, controles de privacidad y aprobación de fuentes/proveedores por instalación. No publicar métricas sin consentimiento. |
| UI/API pública o multiusuario accidental | API actual loopback/monousuario, endpoint read-only y permisos #11. No añadir POST, ejecución o servicios remotos sin nueva revisión de seguridad. |

## 8. Coste y dependencias

Estimación de trabajo de ingeniería orientativa para un MVP pequeño con ayuda IA y revisión humana, no compromiso de calendario ni coste facturable:

| Corte | Alcance | Horas de ingeniería estimadas |
| --- | --- | ---: |
| A — Intercambio manual | Contrato/validación del plan y recibo, registro de capacidades local, fixtures, dedup/estado, CLI, documentación. Requiere acuerdos de #25 y esquema de evidencias de #26. | 16–28 |
| B — Evidencia y observación | Gates independientes con pruebas sintéticas, correlación del importador #13, resumen local básico y pruebas de regresión; depende de #26, #29 y #30. | 16–30 |
| C — Spike adaptador ACP | Negociar capacidades con OpenCode, sesión aislada sintética, permiso denegado/cancelación y prueba offline; no lanzar trabajo real. Requiere política #27 y revisión #29. | 12–24 |
| D — Piloto supervisado #31 | Una tarea frontend y una backend con criterios, ejecución y QA/auditoría, umbrales y presupuesto aprobados; no merge. | 12–24 |

Total orientativo de los cortes A+B (primera entrega utilizable y sin agente automático): 32–58 h; con spike y piloto supervisado: 56–106 h. No incluye una versión SaaS, soporte de todos los motores, despliegues, ni integración de tickets empresariales. Revisar tras el primer corte, una vez cuantificados esfuerzo y rework. Dependencias ya disponibles: Nest/Angular, Node 22/24/26 compatibles, pnpm fijado, métricas v1, CI y guard local. Nuevas dependencias solo tras elección y prueba del transporte; no añadir ningún SDK/servicio a este RFC.

Coste de IA del MVP A: **0 USD de llamadas de DI**; el operador ejecuta herramientas externas por su cuenta. Para C, el smoke de protocolo sin prompt no implica inferencia ni coste de modelo. D requiere presupuesto explícito independiente con límites, tarifas/documentación vigentes del proveedor y bloqueo ante ausencia de controles; no se presupone que una cuota cubra la API. Una fórmula preliminar de coste estimado por proveedor (no facturación): coste de entrada no cacheada + salida + lecturas/escrituras de caché según tarifas, dividido por sus unidades; reconciliar consumo observado sin sumar razonamiento o streams superpuestos. Mantener carga, coste y allowance observados separados, valores desconocidos `null`, subtotales etiquetados. #30 concretará denominadores, benchmarks y métricas de intervención humana. No estimar ahorro ni facturas sin datos reales autorizados.

## 9. Propuesta de entrega incremental y aceptación

**Decisión de alcance:** primer MVP de ingeniería = A (intercambio portable manual) seguido de B (evidencia y métricas). Ni C ni D se habilitan o implementan por defecto; son propuestas separadas que dependen de aprobar seguridad, requisitos, métricas y presupuesto. No se abre un frente de ejecución mientras el MVP actual no siga pasando su CI. La opción manual debe seguir disponible aunque un motor futuro quede instalado.

Pruebas de aceptación de la futura implementación A:

- Instancia sin motor, DB, perfil, proveedor ni credenciales: radar/dashboard arrancan y operan igual, sin llamadas nuevas.
- Dos proyectos ficticios (frontend/backend con criterios identificables) generan un plan válido con versiones, perfiles y límites. El mismo plan es entendible por dos motores diferentes sin integrar su runtime.
- Entradas con tags desconocidos, campos extra, rutas fuera del proyecto, tamaño excesivo, IDs duplicados, perfil/capacidad desconocidos, hashes o revisiones incompatibles se rechazan con error genérico; no hay scripts ni herramientas ejecutados por importación.
- Recibo ficticio válido queda como observado, no aprobado; recibos duplicados no incrementan métricas, recibos conflictivos bloquean. Fallo, cancelación o ausencia del motor permanecen explícitos.
- Un requisito obligatorio sin gate independiente (o evidencia de otro SHA) nunca produce aprobación. El implementador no puede cambiar scope, aprobarse o publicar desde el dominio.
- Datos privados y texto de terceros ausentes en logs/salida/persistencia; ninguna credencial, prompt, diff, ruta absoluta o identificador crudo se publica. No red ni ejecución al consultar MCP.
- CI mantiene frozen install, lint, test, build, PostgreSQL sintético y E2E; se añade suite offline de contratos y datos sintéticos con casos negativos. No depender de la disponibilidad de los motores ni del proveedor.

### Orden de decisiones siguientes (RFCs existentes)

1. [#25](https://github.com/rubensr91/developer-intelligence/issues/25): especificación/criterios versionados y trazabilidad (define plan).
2. [#26](https://github.com/rubensr91/developer-intelligence/issues/26) / [#29](https://github.com/rubensr91/developer-intelligence/issues/29): QA/auditoría independientes y contrato de evidencia.
3. [#27](https://github.com/rubensr91/developer-intelligence/issues/27): máquina de estados, límites, corrección y permisos (prerrequisito de ejecución activa).
4. [#30](https://github.com/rubensr91/developer-intelligence/issues/30): medición, evaluación reproducible y futura vista de productividad; manual puede empezar antes de ejecución automática.
5. [#28](https://github.com/rubensr91/developer-intelligence/issues/28): perfiles de diseño y validación visual como capacidad opcional, integrada cuando haya criterios/evidencias.
6. [#31](https://github.com/rubensr91/developer-intelligence/issues/31): piloto real supervisado del sistema con tareas sintéticas y límites; no habilitarlo en producción con el ADR.

Se da por resuelto #24 como decisión y propuesta de alcance: alternativas, perfiles, integración agnóstica, responsabilidades, riesgos, dependencias, estimación y criterios. Abrir tareas de implementación solo tras concretar y aprobar los límites relevantes de los RFC siguientes. Cualquier ejecución de agentes, acceso a repositorios/datos reales, gasto, cambio de permisos, comunicación externa o publicación necesita autorización específica del operador.

Fuentes de diseño: [MCP de DI](../mcp.md), [importación de métricas](../metrics-import.md), [seguridad](../security.md), [arquitectura actual](../architecture.md), y documentación oficial ACP/OpenCode/Codex/Claude/Gemini enlazada anteriormente. No se han ejecutado agentes, sesiones ACP, modelos ni pruebas de permisos de esos clientes en este RFC; las capacidades son hipótesis documentadas para el spike posterior.
