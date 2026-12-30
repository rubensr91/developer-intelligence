# #281: planificador autónomo de issues

## Corte 1: inventario normalizado y simulación

El selector determinista opera sobre una fotografía **introducida
explícitamente por el operador**, aún no obtenida automáticamente de GitHub.
No es un lock de GitHub, no inicia una sesión, no toca ramas/worktrees y no
invoca un modelo. No confunde el estado de una sesión observada con permiso o
capacidad disponible. El resultado tiene autoridad de ejecución falsa y se
puede comparar y repetir offline.

```bash
cd apps/api
node --import tsx src/issue-planner-cli.ts --help
node --import tsx src/issue-planner-cli.ts --stdin < fixture.json
node --import tsx --test src/delivery-issue-planner.test.ts
```

El contrato cerrado v1 se define en `IssuePlannerInputV1Schema`. Entrada
acotada (256 KiB, 128 issues, 128 claims, 32 agentes), un repositorio lógico
y SHA base exacta. Incluir:

- Cobertura completa/parcial/no disponible, instante de observación,
  pausa, máximo de concurrencia (1–8).
- Número, tipo, prioridad, fecha, estado, aceptación, dependencias
  explícitas, perfil y scope funcional de cada issue. Asignación GitHub al
  operador, ownership de ejecución y rama/PR son campos distintos. No se
  admiten títulos, descripciones, instrucciones, URLs ni comandos.
- Claims no reconciliados con generación, agente opcional y scope. Un claim
  vencido/desconocido **no** libera ni issue ni recursos.
- Declaraciones explícitas de capacidad verificadas con fecha, perfiles,
  elegibilidad/permiso y presupuesto. No se infiere disponibilidad del
  estado idle de OpenCode ni de un nombre. La fotografía es sólo una
  declaración de entrada, no prueba de autenticidad.

Criterios: P0/P1/P2, antigüedad y número estable. No-tarea, no backlog,
prioridad o perfil desconocidos, assignee distinto/no comprobado,
rama/owner no libres, dependencias no aceptadas y scope desconocido
se excluyen con motivo. Las observaciones de más de 120 segundos,
el inventario parcial o no disponible y pausa bloquean propuestas nuevas.
El inventario sólo debe declararse completo tras comprobar todos los
agentes/worktrees y claims del repositorio; si falta evidencia de un agente
activo, no se debe marcar completo.

Para propuestas simultáneas se excluyen prefijos que se solapan por
componentes (conservador sin diferencia de mayúsculas), recursos exclusivos
y scopes de riesgo compartido (CI, migraciones y manifiestos/lockfiles de
dependencias). La unión de scope actual y scope de un claim se reserva en
el cálculo; si alguno falta no se presume que otros cambios sean disjuntos.
Se incluyen ramas/owners no reconciliados incluso si un label no dice
in-progress. Un trabajo activo con scope desconocido bloquea otros candidatos
hasta reconciliación. El scope es el de cambio funcional, no incluye la
mera declaración transversal de evidencia; no se excluye ninguna ruta
funcional ni se autoriza ignorar conflictos al integrar. El emparejamiento
por perfil puede reasignar **propuestas in memoria** de forma determinista
para aprovechar capacidades sin perder una propuesta de prioridad superior.

La vista muestra por issue candidate/excluded, motivo, issues bloqueantes y
agente lógico. No devuelve rutas, textos ni credenciales. Candidato no es
claim: la implementación próxima debe revalidar el inventario, SHA y
permisos contra una única autoridad durable y resolver carreras antes de
crear un worktree.

## Pendiente antes de autonomía real

1. Adaptador de inventario incremental de GitHub y fuentes locales con
   cobertura y frescura verificadas; no instrucciones por títulos.
2. Claim atómico y reconciliación, reutilizando #74/ledger y las
   protecciones de diario existentes. No crear un segundo ledger de gasto.
   Dos procesos deben obtener a lo sumo un ganador, también tras expiración
   o crash; release sólo con evidencia de parada/aceptación.
3. Worktree aislado por reserva, base develop fijada, verificación de
   permisos y no tocar worktrees de terceros. No ejecución ni merge
   automático a partir del preview.
4. UI de decisión y estado. Dispatch opt-in únicamente tras #241/#250
   y controles de capacidades, aislamiento y presupuesto aprobados.

### Ejemplo de fotografía sintética

El instante debe ser nuevo para una prueba interactiva; sustituir las
fechas por UTC ISO actual sin cambiar la base ni los estados arbitrariamente.
Este ejemplo sólo sirve para simular, no para configurar un agente real.

```json
{
  "schemaVersion": 1,
  "repository": "REPO-FIXTURE",
  "base": {"algorithm": "sha1", "hash": "1111111111111111111111111111111111111111"},
  "observedAt": "2026-01-01T10:00:00.000Z",
  "coverage": "complete",
  "paused": false,
  "maxParallel": 2,
  "issues": [{
    "number": 1, "kind": "task", "status": "backlog", "priority": "P1",
    "createdAt": "2026-01-01T09:00:00.000Z", "acceptance": "not-accepted",
    "assignee": "operator", "ownership": "unclaimed", "branch": "none",
    "dependencies": [], "profileId": "PROFILE-FE",
    "scope": {"paths": ["apps/web/src/cart"], "resources": [], "exclusive": false}
  }],
  "claims": [],
  "agents": [{
    "agentId": "AGENT-FIXTURE", "profileIds": ["PROFILE-FE"],
    "observedAt": "2026-01-01T10:00:00.000Z",
    "readiness": "verified-available", "permission": "eligible", "budget": "available"
  }]
}
```

Al usar una fotografía antigua, el CLI debe responder inventory-stale, sin
propuestas y sin representar una capacidad global disponible.

## Corte 2: reserva durable en modo shadow

El almacén `ShadowIssueReservationStore` reutiliza las lecturas privadas,
escrituras inmutables y sincronización de disco de Delivery, junto al lock
de directorio Linux existente. No está conectado al MCP, API, GitHub ni a
los motores. Es un diario **shadow** de coordinación, no el ledger #74 de
presupuesto ni una autorización de trabajo real. No realizar dispatch ni
crear worktrees partiendo de esta reserva.

- Una única raíz canónica 0700, dedicada, fuera del repo/instalación y de
  los worktrees, propiedad del operador. Inicialización explícita sobre raíz
  vacía, un ID lógico de repo. No reutilizar el diario de otro repositorio.
- Bajo exclusión, releer todas las entradas privadas 0600, comprobar
  secuencia, digests y generación esperada, recalcular el selector con los
  claims activos dentro del lock y escribir una entrada inmutable. El
  inventario sigue siendo declarado: excluir de sus claims externos los
  leases del propio diario, que se incorporan dentro del lock.
- Dos competidores por el mismo head no pueden ganar los dos: uno escribe,
  el otro encuentra el lock ocupado o un head diferente. El requestId y
  digest de petición permiten comprobar un reintento exacto; el resultado
  replay devuelve el estado **actual**, nunca reactiva un lease histórico.
- Vencimiento (máximo 15 min) no libera el slot, agente o scope. La
  reconciliación exige agente, issue, generación y referencia explícita
  al evento shadow de parada o aceptación. Una referencia declarada no
  prueba parada real ni aceptación independiente. Una generación antigua
  no puede reconciliar un lease posterior.
- Límites de 128 mutaciones y 8 claims activos. Raíz cambiada, entradas
  extra/residuos, corrupción, historia con huecos, reloj regresivo o
  capacidad agotada bloquean. No se resetea, elimina ni repara el diario
  automáticamente. El hash enlazado y CAS no detectan una restauración
  completa del mismo disco sin pin externo; no son defensa frente a un
  actor con el mismo UID o una reserva en otra raíz/otra máquina.
- No se persiste el inventario completo: sólo la identidad lógica, scope,
  base, timestamps, referencias y digests. Sin prompts, logs personales
  ni tokens. Los resultados del diario no constituyen autoridad real,
  ni se emiten a otros procesos no autorizados.

La prueba de carrera usa dos procesos en un journal temporal aislado;
el test comprueba a lo sumo un ganador, luego reabre el diario. El test
puro comprueba el reductor sin requerir el binario de exclusión. Las
pruebas de almacenamiento requieren Linux con `/usr/bin/flock` verificable;
si no cumple las comprobaciones de identidad del sistema, el almacén
bloquea (no sustituir por un lock inseguro).

Para el dogfood #311, este corte usa trace-plan y self-check sobre el
candidato real; las pruebas de reservas son sintéticas. Queda pendiente
inventario real de DI en modo shadow (cobertura, decisiones excluidas y
latencia), fuente de autoridad única por repositorio/varios PCs,
reconciliación verificable, conexión al ledger de presupuesto y controles
de worktree/dispatch. No inferir ahorro de tokens, colisiones evitadas,
aceptación ni coste por tarea a partir de este test.
