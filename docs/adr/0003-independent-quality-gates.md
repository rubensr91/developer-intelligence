# ADR-0003 — QA independiente y quality gates reproducibles

- Fecha: 25 de diciembre de 2026.
- Issue: [#26](https://github.com/rubensr91/developer-intelligence/issues/26).
- Estado: decisión de diseño; no está implementado el módulo QA, no se ha ejecutado ningún agente, ni se ha concedido acceso a proyectos, gasto o publicación.
- Depende de [ADR-0001](0001-multiagent-architecture.md) y [ADR-0002](0002-specification-traceability.md). El ADR-0002 define qué debe cumplirse y la autoridad de aprobación; este ADR define cómo verificarlo. #29 ampliará la revisión y auditoría de arquitectura/seguridad; #27 definirá el ciclo de ejecución/corrección y permisos.

## 1. Objetivo y límites

Cada entrega debe ser verificable sin depender de que el motor de IA afirme que terminó o que sus propios tests están verdes. El implementador puede programar y añadir pruebas de regresión, pero no controla el oracle de aceptación (la regla y datos contra los que se compara el comportamiento). QA debe comprobar el candidato exacto con oracles y política acordados antes de validar, de forma independiente, y producir evidencia estructurada y reproducible. Una revisión de código útil por parte de otro modelo no acredita, por sí sola, la ejecución de pruebas.

**Decisión:** conservar las herramientas de pruebas nativas del proyecto y añadir una capa de contratos, recetas y evaluación de gates agnósticos de proveedor, IDE y stack. Recibos manuales primero (A), corroboración independiente manual y luego runner aislado mínimo (B); no ejecutar shell desde HTTP/MCP ni orquestar un segundo grafo de agentes. Un perfil define qué controles se requieren y cómo verificarlos, no habilita permisos. La capa de DI calcula el estado a partir de evidencia, no importa un «approved». La aceptación final siempre requiere revisión humana según ADR-0002 y no autoriza merge/deploy. 

No objetivos: testear aplicaciones ajenas, simular ataques sobre infraestructuras reales, sustituir el QA funcional humano, certificar cumplimiento normativo, añadir un pipeline universal que ejecute cualquier comando, imponer pnpm/Playwright a otras tecnologías, enviar código o logs a servicios de IA, usar credenciales reales, realizar benchmarks en producción ni publicar artefactos.

## 2. Opciones consideradas

| Alternativa | Beneficio | Problema | Alcance |
| --- | --- | --- | --- |
| Autoevaluación del implementador | Rápida; útil para feedback temprano | Puede omitir tests, falsear estados o rebajar condiciones | Solo reporte de autor no independiente |
| Segundo LLM revisa texto/código | Puede detectar casos no contemplados | Variabilidad, costes, inyección y sin ejecución comprobable; distinta etiqueta de rol no prueba aislamiento | Opcional futuro como propuesta de hallazgos, nunca gate suficiente |
| Confiar en CI verde del candidato | Reutiliza infraestructura instalada | El candidato puede cambiar workflow, configuración, dependencias, suite e informes. El SHA del merge de prueba puede no ser el SHA head | Evidencia complementaria, no prueba universal de aceptación |
| Runner universal y framework QA propio | Flexibilidad | Superficie de ejecución enorme, acopla orquestación, vulnera límites de ADR-0001 | Descartada |
| Gates versionados + herramientas nativas + oracles independientes y verificador local | Comparabilidad de estado y trazabilidad, aislamiento explícito, reutiliza tests de stack | Requiere preacordar cobertura, mantener recetas y separar autoridad | **Elegida; manual primero** |

## 3. Niveles de confianza y responsabilidades

| Actor | Responsabilidad | No permitido |
| --- | --- | --- |
| Operador / dueño de política | Aprobar alcance, gates, umbrales, oracles, receta y candidato; autorizar recursos/límites | No recibir aprobación implícita de un informe; aceptación crítica explícita |
| Implementador | Realizar cambios de código en su carril, añadir tests y reportar resultados para feedback | Cambiar oracle/política/verificador/aprobación, editar el registro de confianza o decidir waivers |
| QA independiente | Revisar casos/fixtures y oracles, verificar candidato, repetir comprobaciones y registrar resultados | Editar código candidato, modificar reglas para que pase, aprobar su propia entrega, ejecutar órdenes de logs/documentos |
| Runner/verificador confiable | Materializar revisión exacta, comparar manifest, aislar, medir e interpretar evidencia contra reglas fijadas | Conceder permisos, enviar datos a terceros o hacer cambios de negocio |
| Auditor independiente (#29) | Revisar contratos/arquitectura/seguridad y riesgos, corroborar findings de herramientas | Dar por verdadero un hallazgo sin contexto, autorizar merge ni relajar un gate |
| DI (dominio) | Validar esquema, digests, identidades locales, decisión, relaciones y cobertura; mantener historial | Lanzar un proceso a partir de contenido de recibo, resolver URLs/paths de evidencia arbitrarios o aceptar claims del motor |

Distinción de confianza:

- **Reported:** salida del implementador, CI no verificado, resumen del motor o informe importado de un archivo accesible a la tarea. Se muestra como observación; no habilita gate requerido.
- **Corroborado localmente:** un operador/QA autorizado distinto del implementador verifica el resultado a través de un canal protegido y confirma que receta, oracle, candidato y aislamiento coinciden. En A/B manual se registra una atestación local vinculada al resultado exacto, con comprobación explícita de estos atributos. No basta marcar una casilla «es independiente», copiar el JSON del agente, ver un texto de consola o comprobar un hash.
- **Verificado por runner:** resultado producido por una frontera de control confiable: ejecutable/receta y versión fijados, evidencia observada separadamente del candidato, persistencia privada del supervisor y validación de artefacto exacto. Solo disponible tras implementar y probar el aislamiento. El nombre del usuario, cuenta de servicio o campo de confianza del JSON no prueban origen. Un hash protege integridad del objeto, no autoridad de su productor.

Roles de IA distintos pero misma área escribible, mismas credenciales u oráculos controlables por implementador **no** son QA independiente. Un operador puede revisar manualmente el resultado con oracle bajo su control, pero no validar su propio cambio como independiente. Si solo existe un rol/entorno, se etiqueta «reported» y bloquea la aceptación. No se afirma resistencia ante administrador local/host comprometido; el aislamiento y canal son condiciones de confianza. La identidad y autenticación fuerte futuras necesitan nueva revisión de #29, no simular firmas.

## 4. Catálogo de gates y perfiles

Política efectiva = controles base de instalación + perfil(s) aprobados + gates de criterios de ADR-0002 + requisitos de riesgo por superficies afectadas. Unión de obligaciones por ID/versión/contexto; configuraciones incompatibles, ausencia de capacidad, cobertura desconocida o receta no aprobada bloquean, no se elige el perfil menos exigente. El catálogo marca aplicabilidad antes de aprobar el plan (no después de ver resultados), y congela la matriz exacta de plataformas/versiones/entornos. Un cambio transversal satisface todos los perfiles implicados. No imponer porcentajes de cobertura o tiempos universales; usar umbral por criterio, riesgo y baseline medido bajo el mismo entorno. Si no existen baseline ni medida fiable, no inventar números; definirlos antes de aprobar un gate numérico.

Cada `GateDefinitionV1` contiene ID/versión, tipo, requerido/advisory, criterio(s) y/o global, propósito, condición de aplicabilidad declarativa cerrada, `recipeId` y digest, `oracleId` y digest, entorno/matriz versionada, inventario esperado o regla determinista de descubrimiento mínimo y casos obligatorios, límite de duración y recursos, política de evidencia/cobertura y resultado esperado. Estos campos forman parte del plan y política del ADR-0002, no de los permisos escritos por el agente. Todas las combinaciones requeridas de matriz se enumeran antes de validar; no comunicar «pasó en Node 24» como si probara el resto.

### 4.1 Controles por tipo

| Gate | Qué comprobar | Evidencia mínima y frontera |
| --- | --- | --- |
| Integrity/scope | Snapshot/plan/política/base/candidato exactos, árbol limpio, manifest independiente + límites de cambio. Revisión de superficies sensibles (tests/CI/config/lock/receta/migraciones/dependencias) | Lista local verificada y digest; conflicto o contenido fuera de scope bloquea antes de ejecutar |
| Build/package/typecheck | Instalación lockfile/frozen o equivalente, versiones efectivas, compilación y artefacto esperado (no vacíos), entorno limpio | Estado real, artefacto digest si aplica, snapshot de versiones; no confundir build con criterio funcional |
| Lint/static | Ejecutar herramienta/configuración fijada, rutas y reglas aplicables, sin exclusiones nuevas no aprobadas | Conteos por regla/severidad y cobertura analizada; validar que no se deshabilitó la regla, fuente o conjunto |
| Unit | Lógica y ramas negativas, límites/errores, caso de regresión reproducible | IDs esperados/detectados/ejecutados, resultado por caso, oracles preacordados; pruebas in-process del candidato son regresión, necesitan corroboración adicional |
| Integration/contract | Fronteras reales entre módulos, contrato API/evento, status/campos/errores/autorización, persistencia y rollback | Casos sintéticos con oracle externo, fixtures/contrato digest, servicio/DB desechable y sin secretos |
| E2E/smoke | Recorrido del usuario o cliente real, por interfaz pública local, comportamiento positivo/negativo y error; probar artefacto compilado cuando se entrega ese artefacto | Casos fijos, instrumento externo y estado observado, plataforma y versión; mocks solo de dependencias externas distinguidos de integración real |
| Security/privacy | Escaneo de secretos (árbol + rango), dependencias y reglas estáticas cuando se declara, auth/aislamiento y minimización de datos con casos negativos | Detector/reglas/base de advisories y alcance fijados; omitidos, datos parciales y hallazgos explícitos; solo sintético/local; #29 define clasificación y triage |
| Architecture | Reglas de dependencias/capas, contratos públicos, migraciones, compatibilidad del stack; revisión humana de impactos | Regla automatizada o lista de revisión versionada, evidencias referenciadas, hallazgos; #29 profundiza |
| Accessibility | Comprobación automática en estados y rutas elegidas, teclado/foco/semántica/navegación, revisión humana de criterios relevantes | Versión de motor/perfil, cobertura por estado y criterios manuales; cero hallazgos automáticos no certifica WCAG |
| Performance/reliability | Solo cuando requisito/impacto lo exige: carga y dataset sintético fijos, métricas/umbral, degradación, cancelación, recursos | Condiciones CPU/RAM/carga/warmup/muestra, medida y dispersión, unidades, comparabilidad; sin prueba de carga en servicios reales |
| Docs/review | Contratos y operación documentados, decisiones y limitaciones, QA/auditoría/validación humana (incluida UX subjetiva) | Checklist preaprobado, perfil/revisor independiente y candidato exacto; sin portapapeles de datos privados |

### 4.2 Composición por perfil, ejemplos declarativos (no comandos)

| Perfil | Gates adicionales típicos, si afecta esa superficie |
| --- | --- |
| Base de todo proyecto | Integridad/alcance, secretos/privacidad adecuados al formato, revisión de cambios y criterios obligatorios del plan; cualquier cambio ejecutable: build/typecheck o equivalente, lint/análisis estático y suite de regresión acordada |
| Frontend web | Unit/componentes, E2E con navegador real, estados loading/error/empty/partial/retry, responsive, teclado y axe/revisión humana; compatibilidad del navegador y contrato cliente-servidor |
| Backend/API | Unit, HTTP real, contrato/schemas/errores, auth/autorización/rate limit según requisitos, integración con servicios sintéticos; si cambia persistencia, migración y repetición/rollback con base desechable |
| Full stack | Unión frontend/backend y al menos un recorrido real cliente→API→DB cuando existe, sin degradar a mocks del propio sistema |
| Mobile | Build plataforma declarada, unidad/componentes, flujo emulador autorizado, conectividad/estado y accesibilidad pertinente; hardware/plataformas no disponibles = desconocido |
| Data/plataforma/DevOps | Validación de esquema/config y invariantes, fixture pipeline/DAG, dry-run en copia aislada, reproducibilidad y compatibilidad; no aplicar infra, recursos externos ni credenciales; revisión de artefactos |
| Documentación solamente | Base, enlaces internos y coherencia de documentación, validación de ejemplos si prometen comportamiento; exclusión de tests runtime únicamente si plan aprobó cambios exclusivamente no ejecutables y el manifest lo comprueba; una CI existente más estricta se conserva |

Ejemplos de herramientas candidatas: Node test runner/Jest, pytest, JUnit, herramientas de test de Go, Playwright y axe para web, validadores de esquema y herramientas nativas equivalentes. Solo capacidades instaladas, verificación de versión y receta explícitas. Ninguna biblioteca nueva ni dependencia de un proveedor se incorpora en este RFC. #28 desarrolla contraste/layout, design tokens, snapshots visuales y revisión subjetiva. La [guía W3C WAI de evaluación](https://www.w3.org/WAI/test-evaluate/) explica la necesidad de evaluación humana además de automatización; se documentará versión y nivel WCAG objetivo acordados, no se inferirán desde una herramienta.

### 4.3 Caso actual de Developer Intelligence (referencia, no independencia certificada)

A fecha de la decisión, el CI existente de este repositorio usa `.github/workflows/ci.yml`: Node 22.22.3/24.24.0/26.15.1, pnpm 10.28.0, frozen install; `pnpm check:secrets` y Gitleaks fijado con rango de historial, tests scanner, lint, test API + typecheck Angular, build, PostgreSQL 17/Compose sintético y cleanup, smoke web/API, E2E Chromium. El último CI de #25 validó 89 tests API, 7 scanner, 6 PostgreSQL y 26 E2E por versión, con pruebas axe y teclado en la suite web previa. Son comprobaciones existentes, no una instalación del módulo QA.

El catálogo de este stack podría tomar esos controles como regresión inicial, conservando el workflow original sin cambios. Habrá que añadir oracles de aceptación externos y revisión de reglas de CI/config/lock si se verifica trabajo de un implementador no confiable. No trivializar un fallo ni inferir cobertura de flujos reales de ofertas/modelos porque fixtures pasaron. PostgreSQL se arranca solo en una fixture autorizada y aislada; no montar Docker socket del host dentro del entorno candidato. Se mantiene la instalación base de inteligencia profesional sin ningún QA runner ni credencial.

El [escaneo de secretos existente](../security-secrets.md) es heurístico: binarios/oversize/codificaciones omitidas, archivos/refs fuera de rango y reglas parciales tienen límites. Ausencias declaradas no se tratan como prueba de que todo está limpio. Si el ámbito aprobado incluye un tipo omitido, se necesita verificación adicional o estado unknown/blocked. Hallazgo potencial privado al operador; no recuperar/probar credencial ni incluirla en evidencia. #29 establecerá revisión de falsos positivos y requisitos por riesgo.

## 5. Recetas, oracles y frontera de ejecución

Separar lo que se **prueba** (candidato) de lo que **decide** (harness/oracle). La capa confiable debe controlar montaje de artefacto y datos, entrada, observaciones y persistencia de informe. Un ejecutable de build o test puede ejecutar código del candidato/dep en el mismo proceso; incluso un script del package.json congelado no constituye una frontera por sí solo. La receta debe especificar el contexto de confianza y el supervisor debe observar si falla, sin conceder al código acceso al control o a los resultados persistidos. 

- Registro local aprobado de `RecipeV1`: ID/revisión, digest, runner y herramienta binaria previamente instalada y verificada por versión y digest, parámetros tipados/enumerados, perfiles/compatibilidad, directorio de trabajo dentro del scratch, política ambiental/red, inputs fijos, recursos/timeout, gate/oracle esperado. Se usa una plantilla fija por stack; no interpolar shell, rutas absolutas desde entrada, nombres de tests como argumentos sin validación ni ejecutar scripts que provienen del recibo. Resolver IDs únicamente en registro de instalación autorizado por operador. El comando definitivo y superficie efectiva se revisan de forma explícita antes de ejecutar un candidato; si cambian, recuperar nueva aprobación de plan. Descargar dependencias/herramientas es una etapa separada aprobada, con versión/integridad y origen permitido; no egress abierto en la validación.
- Oracle independiente: suite/expectativas y fixtures sintéticos en área distinta protegida de escritura, digest referenciado por plan; incluye versión, inventario de IDs por slot y resultados esperados, inputs, límites y criterios. Los tests del implementador complementan la regresión; si fallan pueden bloquear, pero su éxito por sí solo no prueba oracle. Nuevas pruebas de aceptación se revisan por QA y, si añaden/cambian oracle, se crea nuevo plan aprobado antes de ejecutarlas. Una prueba que no distingue un comportamiento incorrecto no es un oracle suficiente: probar en fixture que al introducir una regresión benigna conocida el caso falla, y que un candidato correcto pasa, para los ejemplos críticos del piloto. No «mejorar» el umbral tras ver fallo.
- Candidato en checkout/snapshot desechable y limpio de commit hash completo, manifest independiente de base aprobada. No hooks, submódulos ni LFS externos no autorizados; no seguir symlinks fuera del recurso. Conservar código de entrada en solo lectura si es posible, scratch separado para build, y registrar digest de artefacto generado que se ejecuta. Si el build necesita copia escribible, aislarla; comprobar que fuente y fixture aprobados no cambiaron y que el artefacto es el observado. Un candidato nuevo necesita nueva evidencia, incluso mismo tree distinto commit.
- Para ejecución activa futura, exigir aislamiento real a nivel OS/VM/contenedor con usuario no root y cuotas de CPU/RAM/disco/tiempo/pids, proceso/grupo terminado y verificado, mounts mínimos y egress denegado por defecto. Sin HOME, credenciales, agentes SSH, sockets host, DB real, vault, otros repositorios, servicios de metadata o recursos fuera de ámbito. Mantener el supervisor, registro DI, oracles y spool de resultados fuera del sandbox candidato. Un contenedor con host mounts/socket de control o un flag «sandbox=true» no prueba aislamiento. Si recurso no puede limitarse o se pierde supervisión, no ejecutar automáticamente; manual no es vía para saltarse aprobación o restricciones. #27/#29 concretarán broker y verificación del entorno antes de automatizar.
- Controles de aceptación funcional preferentemente **black-box**: harness independiente y de confianza observa la API o UI local del artefacto, en espacio de control distinto, con canal de datos mínimo y sin que candidato escriba harness, fixtures, informe ni configuración de navegador. El harness trata HTML, eventos, respuestas y logs como datos no confiables y no sigue instrucciones ni egress. Tests in-process de código/dep no confiable se consideran observaciones de regresión hasta corroboración externa o manual independiente; un XML/JSON producido dentro de sandbox candidato no es transcripción confiable por sí mismo.
- Herramientas estáticas deben leer fuente como datos, configuración/reglas aprobadas fuera del candidato cuando sea posible; plugins/transformadores que ejecutan código se tratan como ejecución no confiable. Validar toolchain efectiva desde controlador, no confiar en nombre/versión impreso por script candidato. Caches no comprueban integridad por sí mismos; aislar y no compartir cache escribible de candidato con supervisor ni otro proyecto. 
- Datos de prueba: reloj, zona UTC, semilla, locale, orden, fixtures, matriz y límites fijos cuando influyan; base desechable, puertos loopback aislados, sin acceso a APIs reales. Contrato verificable y resultado retornado estructurado. Asegurar cleanup y contabilizar fallo de cleanup como bloqueante/unknown, no «pass». No garantizar determinismo de plataformas que no se han probado.

### 5.1 CI externo (solo futuro adaptador)

CI remoto es una fuente opcional de observaciones; el plan distingue candidato head, base, y eventual merge de prueba/artefacto de CI. [GitHub Events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows) documenta que el evento pull_request normalmente prueba el commit de merge simulado; no convertir su resultado en pass del head sin comprobar revisión ejecutada. Si se desea aceptar un merge de prueba, deberá estar autorizado como candidato separado con base/head y SHA exactos, evidencia ligada al artefacto y revisión nuevamente. El MVP inicial no integra un conector CI ni abre repos de terceros.

Antes de admitir evidencia, verificar evento, repo autorizado, run/job/attempt identificables por canal de confianza, SHA realmente checkout y artefacto ejecutado, workflow y receta/oracle pinned en origen confiable, matriz completa, resultado terminal de cada gate y cualquier skip/cancel. No fiarse de nombres de checks, URLs proporcionadas por agente o estado global verde cuando un gate no aparece. Si el propio workflow checkea y ejecuta candidato con scripts mutables, evaluarlo como regresión no como gate independiente. Confirmar que no hay política degradada o artefactos mutables compartidos. Referencia segura: [GitHub secure use](https://docs.github.com/en/actions/reference/security/secure-use) y [uso seguro de pull_request_target](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target). No ejecutar código ni descargar/ejecutar artefactos de PR no confiable en flujo privilegiado, sin secretos ni permisos de escritura, con acciones/pipelines fijados y separación de confianza. El producto no automatizará merge/deploy, ni elevará permisos de CI.

## 6. Contrato de evidencia y estado derivado

Complementa `EvidenceRefV1` / `VerificationRefV1` de ADR-0002 con un registro por gate, slot de matriz y ejecución. Todos son candidatos a esquema cerrado, no formatos implementados.

| Grupo | Campos e invariantes |
| --- | --- |
| Identidad | `schemaVersion=1`, taskId, runId, verificationId, evidenceId, gateId y slotId, specDigest, planDigest, policyDigest, projectId, base/candidate commit con algoritmo, manifestDigest. ID de evento estable y secuencia de intento; rechazo de versión/correlación inválida |
| Receta y oracle | ID/revisión y digest aprobados, entorno/matriz digest, fixture digest, inventario esperado (o digest del conjunto), versión observada de herramienta, artefacto ejecutado digest si aplica |
| Resultado | outcome pass/fail/not-run/unknown, motivos de enum (completed, assertion-failed, policy-violation, skipped, missing-results, timeout, cancelled, infrastructure-error, evidence-mismatch, unsupported, cleanup-error, conflicting-results, unverified-origin u otro explícito de catálogo); start/end UTC válidos y duración medida monotónica si conocida; exitStatus observado o null, sin usarlo como único criterio |
| Cobertura | expected/selected/executed/passed/failed/skipped/unknown (enteros acotados, nulo si no medible), casos obligatorios vinculados por ID, métricas criterio con unidad/umbral/método si aplica, cobertura de archivos/reglas y omitidos; conteos deben reconciliarse con inventario, sin inventar casos ni resultados |
| Proveniencia | `sourceClass` reported/corroborated-local/verified-runner **derivada** del canal protegido de DI, referencia opaca del supervisor y versión, timestamp del registro confiable, digest de bundle canónico (JCS dominios ADR-0002), ID de origen real local; no identidad declarada por JSON del candidato |
| Reproducción | IDs de receta/oracle/entorno y digest de artefacto, datos sintéticos versionados, referencia privada opaca de resultado normalizado y limitaciones. No incluir comando libre, stdout/stderr, inputs de producción, credenciales, diff ni captura sin revisión. |

El registro de resultados se ensambla y escribe por el verificador fuera del alcance del candidato; si se importa desde un fichero arbitrario entra como reported independientemente de sourceClass declarado. Un canal confiable debe producir atestación local separada del workspace y asociada a evidencia exacta. La evidencia no transporta permisos ni datos a terceros. El almacenamiento será local con controles ya elegidos en ADR-0002 (rutas privadas canónicas fuera de Git, usuario propietario, 0700/0600, escritura atómica, bloqueo, ningún symlink), límites por bytes/elementos/profundidad; no resolver referencias opacas a partir de strings arbitrarios. Los registros de observaciones y aprobación son independientes. No cargar reportes XML/HTML arbitrarios sin parser seguro (DTD/entidades deshabilitados, tamaño real máximo, esquemas/contadores cerrados) y datos se muestran escapados. 
   
**Semántica fail-closed:**

| Observación | Resultado para esa ejecución |
| --- | --- |
| Todos los slots/casos requeridos identificados ejecutados, oráculo satisfecho, origen confiable, evidencia/alcance/revisión/receta exactas y sin faltantes | pass |
| Fallo comprobado de aserción, medida fuera de umbral, desviación de alcance/política | fail; desviación crítica además blocked para entrega |
| Gate seleccionado pero no ejecutado, skip precondición faltante sin autorización de cambiar criterio | not-run |
| Timeout, cancelación a mitad, crash, error de tooling/parseo, artefacto no disponible, limpieza incompleta, caso requerido faltante no explicado, versión distinta, origen no confiable, salida contradicha | unknown o blocked si integridad/permiso/conflicto; conservar motivo y resultado parcial, no enmascarar aserción fallida conocida |
| Gate no aplicable, decidido antes de plan por política aprobada | Excluido del conjunto requerido con motivo verificable; no se registra como pass ni se cuenta en cobertura |

`pass` es un resultado de verificación, no aprobación. Resultado reportado pass del motor nunca satisface gate requerido de aceptación; resultado negativo reportado es señal para indagar, no se descarta para esconder problemas. El evaluador requiere todos los casos y slots obligatorios del inventario y los gates globales, y evidencia independiente actual de candidato exacto. Puede existir una salida 0 con cero tests, tests deshabilitados, cancelación de un job o cobertura parcial: no pass. Para unit/integration/E2E, identidad de casos conocidos y mínimo esperado importan más que contar líneas; cobertura de código es diagnóstico separado, si hay umbral de cobertura debe estar preaprobado y proteger configuración/denominador. Gate obligatorio con cero casos no es aprobado (excepto gates de otro tipo con medida propia, como build/artifact).

No sumar dos ejecuciones alternativas hasta completar un gate (un caso relevante fallido no se sustituye por otro pass). Múltiples informes de un gate/slot/ejecución dedup por ID+digest, conflicto de ID bloquea. Resultado posterior en otra fecha o retry no sobrescribe fallo para mismo candidato; flakiness se registra con historial y resuelve con análisis y verificación independiente contra oracle y entorno intactos. Una repetición de infraestructura requiere permiso/límite #27 y razón explícita; no `retry until green`. En piloto manual, repetir solo si operador confirma nueva ejecución, y no reusar evidencias del anterior candidato. 

## 7. Flujo de QA y ejemplo

1. **Antes de trabajar:** revisar criterios, perfil/alcance y gates obligatorios, fixtures de aceptación y pruebas negativas. Fijar receta/oracle e inventario, presupuesto/capacidades, aprobar plan. Si caso ambiguo o no medible, bloquear y resolver con operador.
2. **Implementación:** motor genera candidato y tests propios. Sus resultados son feedback. Recibo reportado se importa sin evaluación de autoridad ni ejecución.
3. **Preparación de QA:** confirmar plan vigente, alcance y candidato limpio, extraer manifest de forma independiente, aprobar recursos para evaluación. Gate integridad/secrets antes de ejecución. Si entorno no disponible, not-run/unknown, nunca omisión silenciosa.
4. **Validación:** ejecutar manualmente harness autorizado en entorno desechable (futura fase activa solo después de #27/#29); primero controles baratos/confiables y luego integración/E2E/riesgo, matriz completa. Mantener evidencia de fail y marcar gates no ejecutados si se detiene por fallo; no usar fail-fast para presentar cobertura completa.
5. **Evaluación:** registrar resultados normalizados y los casos/plataformas; status por AC y gate global del ADR-0002. Un resultado no vinculado al plan y artefacto exactos no cuenta. Un fallo obliga a corregir o revisar alcance según #27; hallazgo de seguridad se escala privadamente al auditor/operador, no se envía al motor el material sensible.
6. **Revisión:** QA presenta falta de cobertura y fallo reproducible mínimo (sin código sensible), arquitectura/seguridad acreditadas según #29 y revisión final humana vinculada al candidato/bundle. Si hay cambio nuevo, todos los gates requeridos se evalúan de nuevo. No merge ni deploy.

Ejemplo ficticio backend compatible con ADR-0002: filtro limit de una API de muestra. QA conserva fixtures de 3 y 101 elementos, casos esperados 1, 100, sin parámetro, límite 0/101/decimal/duplicado, contrato CT-01 y ausencia de fuga de información CT-02. El candidato sirve HTTP solo en sandbox. Harness externo llama a la API directamente y comprueba status, cuerpos y ausencia de consultas indebidas mediante un stub/contador confiable (si no puede observarlo, unknown). Pruebas que se proponen desde el candidato pueden mostrar 20 pass; no reemplazan el oracle. Ejemplo de matriz:

| Gate | Slot/oracle | Resultado independiente ilustrativo |
| --- | --- | --- |
| GT-INTEGRITY | candidato exacto y manifest | pass |
| GT-UNIT | suite nativa, sin corroboración de casos críticos | reported pass, no evidencia suficiente |
| GT-CONTRACT | CT-01 (casos incluidos los negativos) | fail: limit=0 no rechazado |
| GT-PRIVACY | CT-02, respuesta y observación logs controlada | unknown: captura de logs no disponible |
| GT-BUILD | artefacto y toolchain fijados | pass |
| GT-REVIEW | QA + auditor | not-run |

No aceptar: build verde y 20 tests unitarios del motor no compensan fallo de contrato, privacidad desconocida y revisión ausente. Si implementación corrige el filtro, nuevo candidato y repetición de los gates. Si reduce límites de CT-01 o cambia casos esperados, proposal de alcance y aprobación nueva. En frontend, un ejemplo análogo verifica estados/loading-error-empty con API fixture, recorrido teclado, foco, 320 px y axe en browser real; una captura bonita o número de violaciones 0 no sustituye teclado/manual. Ambos se prueban con fixtures locales, sin LLM, sin datos personales y sin llamadas a APIs reales en el piloto de validación técnica.

## 8. Riesgos y mitigación

| Riesgo | Contención y condición de aceptación |
| --- | --- |
| Autovalidación, agente cambia test/CI/oracle o crea reporte falso | Receta/oracle congelados y protegidos, inventario independiente, canal de evidencia separado; CI del candidato solo regresión cuando no se demuestra origen |
| Suplantación hallazgo/resultado, SHA branch/tag o merge virtual distinto | Registro local autenticado por operador/supervisor, revisión y artefacto exactos, manifest, dedup y hash; no confiar en claims del motor |
| Ejecución arbitraria en build/test/dependencia/plugin | Entorno desechable aislado, sin red/credenciales/mounts, receta explícita, supervisor fuera; no pruebas en servicios ajenos |
| Scripts vacíos, filtros/exclusiones, skip, test flaky, timeout | Inventario y reglas fijados, resultado no-run/unknown, historial de contradicciones, prerrequisitos, never retry until green |
| Mala calidad del propio oracle (casos fáciles o falsos positivos) | Pasos esperados y pruebas negativas revisados, demostrar fixture de regresión conocida, QA/auditoría humana, cambio de oracle requiere revisión |
| Datos privados en logs, capturas, artifacts, JUnit o stdout | Fixtures sintéticas, límite de captura, proyección estructurada/redacción y registro privado; outputs crudos no importados ni compartidos; sin proveedor IA |
| Herramienta de análisis incompleta o advisories desactualizados | Versiones, fecha/cobertura/limitaciones, base verificada/permitida si se requiere, unknown explícito; #29 triage, no certificar ausencia de vulnerabilidades |
| Medición no reproducible por entorno/versiones | Matriz y artefacto fijos, versiones reales, reloj/semilla/dataset/recursos; no extrapolar ni comparar mediciones no equivalentes |
| Complejidad/coste excesivo para tareas chicas | Gates aplicables preaprobados por perfil/riesgo, etapas baratas primero, sin añadir runners automáticos hasta demostrar necesidad; nunca relajar gate requerido por ahorro |

No se contemplan excepciones unilaterales de QA ni waivers del agente; medidas no aplicables deben justificarse antes de plan y no sobreescribir política no negociable. Una excepción legítima a criterio/umbral pasa por cambio de ámbito, aprobación humana nueva y queda auditada como decisión, no como prueba superada. El operador puede detener tarea sin aceptar. La política de seguridad y hallazgos críticos no se eliminan por revisar presupuesto.

## 9. Dependencias, alcance y coste estimado

**A (intercambio manual):** perfil cerrado de gates, registro de recetas/oracles y cobertura esperada, contratos de evidencia y validación de recibos no confiables; ningún proceso se lanza por importar/exportar. **B (validación independiente):** protocolo de revisión manual con origen confiable y matriz, harness externos mínimos sobre fixtures desechables y pruebas de regresión, sin motor activo ni uso de modelos. Runner automatizado solo tras demostrar aislamiento y límites con #27/#29; no prometer verificación activa para cualquier stack. Primero un perfil frontend y otro backend ficticios; no añadir multitud de toolchains ni soporte CI remoto en la primera entrega. Un futuro adaptador CI es opcional, fuera del alcance A/B inicial.

| Corte | Esfuerzo atribuible, horas de ingeniería asistida y revisión humana |
| --- | ---: |
| A | 4–6 (catálogo perfiles/gates, evidencia e inventario normalizado y límites) |
| B | 8–14 (validación manual/independiente, oracles y pruebas fixtures FE/BE, matriz/reconciliación y controles de procedencia) |
| Total | 12–20 (subconjunto, no suma adicional a ADR-0001) |

Estimación orientativa, no compromiso de calendario o factura. Comparte contratos y matriz de #25 (14–26 h como subconjunto), por lo que hay que descontar solapamientos y revisar con #27/#29/#30 para mantener el total A+B estimado de 32–58 h hasta reestimación. Las afirmaciones de independencia activa se posponen si no caben en este corte; cualquier ampliación a runner automático, VM, matrices grandes, otros stacks o integración CI se estima y autoriza por separado. Sin coste de inferencia de DI en A/B; el uso de herramientas externas por operador se controla por su autorización y recursos. No introducir modelos de pago, herramientas SaaS ni nuevas cuentas. El piloto multiagente #31 necesita su propio presupuesto y malla de permisos; #30 define medición de tokens, coste conocido/parcial, duración, rework e intervención.

Dependencias: ADR-0002 define IDs, snapshots, aprobación y criterios; #29 determina perfiles de auditoría, severidad y confianza; #27 máquina de estados, permisos, límites de tiempo/tokens/coste, cancelación; #28 valida UX/UI y accesibilidad manual/visual; #30 correlaciona evidencia con métricas sin inferencias; #31 prueba supervisada. #11 guard local, #19 escáner existente y #13 importador de métricas se conservan; MCP #14 no se convierte en herramienta de ejecución. Ningún cambio en UI/API, dependencias, workflows ni licencias mediante este ADR.

## 10. Criterios de aceptación para la futura implementación (no ejecutados)

- Validar catálogos FE y BE sintéticos con perfiles y uniones, gates globales, matriz e inventario; gate ausente, tipo/versión/receta/oracle desconocidos, perfil no aplicable declarado por el motor o conflicto de políticas bloquean. Scope doc-only con archivo ejecutable inesperado bloquea.
- Recibo de autor o XML/JSON dentro del workspace nunca cuenta como independencia, aunque contenga pass, UUID de supervisor o exit 0. Evidencia por canal protegido con digests correctos e inventario completo cuenta; intento de modificación desde sandbox verificado denegado, si no puede verificarse confiar solo en reporte. El operador registra deliberadamente revisión manual local con candidato exacto.
- Fixture BE correcta y variante con regresión lógica inocua detectada por oracle independiente en integración. Fixture FE correcta y variante de navegación/error/accesibilidad detectada por harness; tests nativos pasan como feedback, no sustituyen oracle. Sin llamadas reales a proveedores, secretos o sistemas de producción.
- Cambio de configuración de test, exclusión, runner/oracle alterado, workflow distinto, commit base/head/merge de prueba discrepante, dirty tree, artefacto diferente, manifest inválido, o suite del candidato con 0 casos no produce pass requerido.
- Gates con fail, skips, timeout, cancelación, infraestructura, caso obligatorio faltante, slot faltante, discrepancia de conteos, archivo/modo omitido, fallo cleanup y resultados contradictorios conservan motivos/estados, jamás «todo verde». Repetición conserva referencias e historial; duplicado idéntico no multiplica resultados; distinto digest con mismo ID bloquea. Sin relanzamiento automático al importar un recibo.
- Entorno futuro aislado: fixtures comprueban límites de lectura/escritura, ausencia de credenciales/red/host sockets y terminación; sin capacidad comprobada no lanzar. Capturas e informes de fixture limitados y normalizados, sin contenido crudo ni instrucciones externas, sin herramienta de escritura en MCP/HTTP.
- Con todos los gates obligatorios y evidencia actual independiente, pasar a revisión humana, no merge. Cambio de plan/política/oracle/candidato/bundle invalida aceptación. Un gate global obligatorio fallido bloquea con 100% criterios aprobados.
- Mantener CI actual completo Node 22/24/26, pruebas futuras offline de contratos y SDK/runner si procede, arranque sin motor, DB o configuración QA. Ningún piloto de datos reales hasta decisión explícita.

**Decisión final de #26:** adoptar catálogo de gates por perfil y riesgo, oracles y recetas versionados, evidencia independiente vinculada a candidato exacto, separación de control y ejecución, y evaluación fail-closed. A primero, B manual y verificable; no ejecución automática ni sistema de QA instalado todavía. Abrir implementación solo después de resolver límites de #27/#29, métricas y UX correspondientes. El siguiente RFC de la secuencia es #27 (autocorrección acotada), coordinado con #29. Este documento cierra la decisión de diseño, no la prueba futura del sistema.
