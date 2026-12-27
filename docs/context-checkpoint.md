# CTX.3 fase A: checkpoint manual verificable (#175)

El núcleo `buildContextCheckpoint(input)` crea un documento local acotado
a partir de notas **expresas del operador**, sin leer un repo ni conversación,
ni compactar con un modelo. `inspectContextCheckpoint(checkpoint, expected)`
requiere el ID de tarea y revisión Git esperados; una revisión diferente
(algoritmo o hash) o tarea ajena se rechaza sin devolver el checkpoint como
vigente. No consulta Git: el operador obtiene y confirma su revisión local
por un canal de confianza. La salida siempre contiene
`trust: caller-declared-unverified`, `reviewStatus: required` y
`executionAuthorized: false`.

Entrada v1 (JSON privado):

- `taskId`, `revision` ({algorithm,hash}, SHA completo), `maxOutputBytes`
  (256–65536), `objective`.
- `requirements` (al menos uno, {id:REQ-…,text}), `restrictions`
  ({id:RES-…,text}), `decisions` ({id:DEC-…,text,evidenceIds}),
  `failures` ({id:FAIL-…,text,evidenceIds}), `openQuestions`
  ({id:Q-…,text}).
- `evidence` contiene únicamente {id:EV-…,reference:REF-…,kind,
  revision,contentSha256}; kind pertenece a test/build/review/artifact/other.
  Cada referencia opaca es única y coincide con la revisión de la tarea; no
  se admiten rutas, URLs ni contenido bruto de evidencia en estos campos.
  El digest es una declaración del operador, no se abre el artefacto ni se
  verifica que prueba el hecho.
- `nextStep`: {text,requirementIds,evidenceIds}. Las referencias deben
  existir, sin duplicados. Las decisiones/fallos sin evidencia pueden
  declararse con lista vacía, no equivalen a evidencia de lo afirmado.

Los arrays se mantienen completos y ordenados como se declararon, sin
reescritura ni eliminación de requisitos, hechos, fallos o preguntas. Si
no cabe la salida JSON canónica completa (incluido LF) en el presupuesto
UTF-8, se bloquea, nunca se trunca. `checkpointDigest` sella todo el
payload mediante digest de dominio evidence; al inspeccionar se recalcula y
se rechazan cambios. No es una firma ni autenticación: un autor podría
crear otro documento con un nuevo digest. El operador debe revisar
explícitamente contenido y evidencias antes de utilizarlo en un relevo.
Una coincidencia de SHA declarada tampoco certifica Git ni el estado de
ejecución.

## CLI local (opcional, stdin y stdout privados)

Desde la raíz, tras instalar dependencias:

```bash
cd apps/api
node --import tsx src/context-checkpoint-cli.ts --help
node --import tsx src/context-checkpoint-cli.ts --build < /ruta/privada/checkpoint-input.json > /ruta/privada/checkpoint.json
node --import tsx src/context-checkpoint-cli.ts --inspect < /ruta/privada/inspection-input.json
```

La entrada de inspección es `{"checkpoint": {…documento v1…}, "expected":
{"taskId":"TASK-…","revision":{"algorithm":"sha1","hash":"…"}}}`.
El CLI no crea ni lee archivos por sí mismo salvo el stdin explícito y no
interpreta instrucciones de contenido. Los errores son códigos cerrados
sin eco del texto. No copiar los JSON privados a Git, telemetría ni
mensajes externos. Los límites de tamaño y filtros conservadores rechazan
algunas credenciales obvias y caracteres de control; no pretenden detectar
todos los secretos. Solo proporcionar notas revisadas y datos necesarios.
No hay llamada a proveedor, gasto, auto-compacción, sesión remota,
publicación, control de agente ni historial raw en este módulo.

El enfoque es complementario al pack selectivo #172: aquel selecciona
fragmentos de contexto con un presupuesto; el checkpoint conserva una
nota manual de relevo completa y exige validar su revisión esperada. No
representa el contexto efectivo ni mide ahorro real de tokens.
[OpenCode compaction](https://opencode.ai/docs/compaction/) documenta
compactación de sesión; la implementación de esta fase no la invoca.
[OWASP Prompt Injection](https://genai.owasp.org/llm2026/llm012026-prompt-injection/)
motiva mantener texto recuperado/declarado como datos no confiables y sin
autoridad.
