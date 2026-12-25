# CLI manual de entregas (A2.3)

La fase A del dominio de entrega es local, manual y agnóstica del IDE.
No inicia OpenCode/Codex ni ningún motor, modelo o shell; no consume APIs, no
hace peticiones de red, no toca Git ni aprueba QA/auditoría/merge. Registra
decisiones, límites, intentos, recibos reportados y la transición hasta
`validation_pending`. B1 debe aportar la matriz y evidencia independiente;
la CLI no verifica el candidato ni la realidad de un supervisor a nivel OS.
El operador registra hechos comprobados por sí mismo en canal local privado.

```bash
pnpm --silent delivery
```

Sin argumentos, `--help` o `preview` imprime ayuda y no abre el almacén. Las
mutaciones exigen `--execute` y las decisiones/operaciones el digest de
plan explícito `--confirm`. La aprobación está en un registro separado;
importar un recibo, reiniciar o pedir estado no ejecuta nada. La salida
de estado es JSON mínimo, sin documentos, comandos, rutas o credenciales.
`export-plan` escribe el plan aprobado completo (privado) a stdout solo a
petición; no enviarlo a un servicio no autorizado. En estado/lectura se usa
el lock breve de A1.4 para no leer una escritura en curso.

## Primer ejercicio descartable (sin motor, sin coste)

Desde la raíz del repo con dependencias instaladas (Node 22/24/26). El
siguiente ejemplo genera únicamente datos ficticios. El perfil frontend o
backend permite probar el mismo contrato. No confundir los hashes ficticios
con revisiones Git materializadas o pruebas reales.

```bash
umask 077
DEMO="$(mktemp -d)"
install -d -m 700 "$DEMO/data" "$DEMO/authority"
export DI_DELIVERY_DATA_DIR="$(realpath "$DEMO/data")"
export DI_DELIVERY_AUTHORITY_DIR="$(realpath "$DEMO/authority")"
pnpm --silent delivery fixture --profile frontend > "$DEMO/fixture.json"
node - "$DEMO" <<'NODE'
const fs = require('node:fs'); const p = process.argv[2];
const f = JSON.parse(fs.readFileSync(p+'/fixture.json','utf8'));
fs.writeFileSync(p+'/authority/catalog.json', JSON.stringify(f.catalog,null,2), {mode:0o600});
fs.writeFileSync(p+'/authority/roster.json', JSON.stringify(f.roster,null,2), {mode:0o600});
fs.writeFileSync(p+'/plan.json', JSON.stringify(f.draftPlan,null,2), {mode:0o600});
NODE
TASK="$(node -p "require('$DEMO/plan.json').plan.taskId")"
PLAN="$(node -p "require('$DEMO/plan.json').plan.planDigest")"
pnpm --silent delivery validate-plan < "$DEMO/plan.json"
```

Revisar el borrador privado (por ejemplo `less "$DEMO/plan.json"`). Solo
si se está de acuerdo con ese contenido:

```bash
pnpm --silent delivery import-plan --execute < "$DEMO/plan.json"
pnpm --silent delivery init --task "$TASK" --plan "$PLAN" --execute
pnpm --silent delivery approve-plan --task "$TASK" --plan "$PLAN" --actor ACTOR-3 --confirm "$PLAN" --execute
pnpm --silent delivery export-plan --task "$TASK" --plan "$PLAN" > "$DEMO/approved-plan.json"
pnpm --silent delivery reserve-attempt --task "$TASK" --actor ACTOR-3 --implementer ACTOR-0 --run RUN-DEMO-1 --requests 0 --tokens 0 --cost-microusd 0 --wall-ms 60000 --confirm "$PLAN" --execute
pnpm --silent delivery record-dispatch --task "$TASK" --actor ACTOR-3 --confirm "$PLAN" --execute
```

El último comando registra **solo** el despacho manual ficticio del
ejercicio. No arrancar un agente. Desde un acto de reserva real, si no se
puede confirmar qué ocurrió a continuación, mantener reserva y registrar
unknown; nunca relanzar al ver un journal incompleto.

Para el recibo de ejemplo (solo ficticio):

```bash
node - "$DEMO" <<'NODE'
const fs = require('node:fs'); const p = process.argv[2];
const plan = JSON.parse(fs.readFileSync(p+'/plan.json','utf8')).plan;
const now = new Date().toISOString();
const receipt = {schemaVersion:1, taskId:plan.taskId, projectId:plan.projectId,
  runId:'RUN-DEMO-1', attempt:1, specDigest:plan.specDigest, planDigest:plan.planDigest,
  policyDigest:plan.policy.digest, base:plan.base, candidate:{algorithm:'sha1',hash:'b'.repeat(40)},
  adapterId:'ADAPTER-MANUAL', adapterVersion:'1.0.0', profileId:plan.profileId,
  startedAt:now, finishedAt:now, status:'completed', evidenceIds:[], metricsRefs:[]};
fs.writeFileSync(p+'/receipt.json',JSON.stringify(receipt),{mode:0o600});
NODE
pnpm --silent delivery import-receipt --execute < "$DEMO/receipt.json"
pnpm --silent delivery status --task "$TASK"
pnpm --silent delivery record-receipt --task "$TASK" --actor ACTOR-3 --run RUN-DEMO-1 --confirm "$PLAN" --execute
MANIFEST="$(node -p "'4'.repeat(64)")"
pnpm --silent delivery record-candidate --task "$TASK" --actor ACTOR-4 --manifest-digest "$MANIFEST" --termination-ref REF-FIXTURE-STOP --settlement-ref REF-FIXTURE-SETTLE --requests 0 --tokens 0 --cost-microusd 0 --wall-ms 1000 --confirm "$PLAN" --execute
pnpm --silent delivery status --task "$TASK"
```

El estado esperado es `validation_pending`, una tentativa, reserva activa
nula y **no** QA pasado ni entrega aprobada. Los valores de presupuesto,
tiempo, candidato, manifest y pruebas de parada son exclusivamente
sintéticos de este ejercicio; no sirven para registrar un proceso real.
Para cancelar otro ejercicio tras reserva, usar `request-cancel`; solo
`confirm-stop` con hechos comprobados, o `mark-unknown` y
`reconcile-unknown` tras confirmar terminación y saldo, permiten cerrar
la reserva. Consultar ayuda para argumentos. Si el lease vence, no se
libera automáticamente. Para revocar aprobación:
`delivery revoke-plan --task "$TASK" --plan "$PLAN" --actor ACTOR-3 --confirm "$PLAN" --execute`.

## Configuración privada y seguridad

Directorios absolutos canónicos, POSIX 0700, disjuntos, propiedad del operador
fuera de cualquier checkout; catálogo/roster fijos `catalog.json` y
`roster.json` en la raíz de autoridad, regulares 0600, sin enlaces.
`DI_DELIVERY_PROJECT_ROOT` opcional para comprobar también el checkout
autorizado distinto de DI. No guardar en Git ni compartir el root de autoridad.
La CLI no ofrece edición de esos archivos ni carga paths desde documentos.
Si cambia el catálogo/roster/policy, es necesario aprobar otro plan y retener
el historial/trusted snapshots anteriores para reconciliar (no sobrescribir
registros de autoridad). No heredar credenciales del motor.

La CLI no certifica que un actor/fixture, dato de saldo, manifest o referencia
de parada sea real; asume operador confiable y control exclusivo de roots.
No es un sandbox ni un tope de facturación externa. La cobertura de métricas
observadas y los límites preasignados no equivalen a coste facturado. En caso
de fallo/lock abandonado consultar el [modelo de almacenamiento](delivery-contracts.md)
antes de actuar. Nunca borrar ledger/decisiones para desbloquear.

Pruebas: `pnpm --filter @di/api test` (o desde apps/api,
`node --import tsx --test src/delivery-cli.test.ts`). Los flujos FE/BE y
cancelación se prueban con el entry point de usuario y archivos ficticios.
