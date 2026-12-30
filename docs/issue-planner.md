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
