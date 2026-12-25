# Reconciliación de actualización de DI (#148 / #150)

**Contrato offline, no ejecuta ninguna acción.** El usuario quiere completar el bucle entre fallo observado, corrección verificada en develop y salud del proceso realmente actualizado. El `git pull` no prueba una instalación actualizada ni un reinicio. El worker #144 informa de observaciones; no interpreta mensajes como comandos. La fase #150 define un planner puramente sintético en `apps/api/src/delivery/reconcile-policy.ts` para impedir que el futuro supervisor confunda una intención o un estado desconocido con autorización.

## Contrato de evidencia y decisiones

Config local de repo/ID/`develop`, origen HTTPS exacto; candidato SHA inmutable, observación reciente, relación fast-forward desde la última versión verificada (o instalación inicial sin procesos). CI **push** de ese SHA exacto, repositorio/branch y `.github/workflows/ci.yml`, resultado exitoso, las tres versiones Node y los ocho gates DI exitosos. Checkout limpio tanto rastreados como no rastreados; runtime y gestor fijados. No se aceptan offsets web, ramas arbitrarias, CI de PR no fusionada, credenciales ni instrucciones libres.

`propose-stage` es decisión advisory, nunca descarga o instala. Staging del SHA debe comprobar árbol, dependencias congeladas y build. El planner no autoriza detener por nombre/puerto: exige propiedad declarada del proceso, coincidencia SHA y evidencia de stop y puertos libres antes de proponer arranque. Un release activo con nuevo SHA solo se registra verificado con salud API/web/proxy y registros de ambos procesos vinculados a ese SHA. Si falla salud o se supera la ventana, pasa por rollback pendiente, stop propio confirmado, candidato anterior verificado y disponible. Un intento por candidato y un rollback como máximo; no reiniciar contadores por cambio de datos no reconciliado. Foreign/unknown, candidate mismatch, fallo de staging, rollback fallido, crash y permisos desconocidos bloquean. Cancelación solo propone detener el proceso cuya propiedad corresponde a active/candidate/previous SHA observado.

La prueba de propiedad, CI, salud, entorno, staging y presupuesto debe obtenerse **desde adaptadores reales y verificados**, no desde JSON de un comentario. `planLocalReconciliation` acepta exclusivamente `source: synthetic-fixture` y política `mode: synthetic-only`; resultado siempre `providerIdentityVerified:false`, `processOwnershipVerified:false`, `executionAuthorized:false`, sin mutación, red, shell o modelo. Las pruebas ejercitan evidencia mala, estado inválido, cancelación, rollback y reintentos, no un despliegue. Una decisión favorable no es permiso ni aprobación humana.

## Siguiente fase #151

Preparar un supervisor local explícitamente opt-in con identidad de repo fijada, verificación de CI real, clone/release aislado y `pnpm install --frozen-lockfile` con política de red/scripts, límites de tiempo y disco, sin modificar checkout original ni cron. Poseer sus propios procesos, validar health y registros SHA como #143, rollback solo al release anterior comprobado. No arrancar ni instalar en el PC sin activación local específica del operador. Dot puede arreglar código por PR/CI/merge develop autorizado e inspeccionar el diagnóstico v2; no ejecutar mensajes ni enviar secretos. El supervisor deberá distinguir proceso que él posee de otros escuchando en el puerto y estado desconocido tras crash. Activación única local, parada/revocación fácil. Mantener datos y configuración privadas fuera de releases; no se garantiza rollback de cambios de esquema/BD sin un plan separado.

### Evidencia GitHub verificable (#151, primer corte)

El comando de inspección no instala ni arranca nada. Crear fichero propio privado fuera de Git (directorio 0700, fichero 0600, ruta absoluta canónica, propietario y sin symlinks). Ejemplo **sin credenciales**, sustituir los identificadores por los del repositorio y workflow verificados:

```json
{"schemaVersion":1,"repository":"example/di","repositoryId":"12345","origin":"https://github.com/example/di.git","branch":"develop","workflowId":"67890"}
```

```bash
node .github/scripts/di-release-attestation.mjs --help
node .github/scripts/di-release-attestation.mjs --config /ruta/privada/release.json --execute
```

Solo repositorio público, origen HTTPS derivado exactamente del repo, ID estable, workflow CI por ID y ruta `.github/workflows/ci.yml`, ref `develop`, máximo 100 000 KiB de tamaño declarado por GitHub. Utiliza GET HTTPS directo al host oficial `api.github.com`, sin token, credenciales, URLs devueltas por API, redirects ni logs; 10 s por petición y 2 MB de respuesta, sin seguir paginación. Comprueba ref y ejecución exacta de CI de tipo push para SHA observado, mismo repo tanto head como base, intento exitoso sin ambigüedad, exactamente los 3 jobs de matriz, runtime/instalación y 8 gates explícitos completos y exitosos. Reconsulta el intento y la ref antes de devolver evidencia; un cambio o permiso/rate limit/fallo bloquea. Referencias oficiales: [workflow runs](https://docs.github.com/en/rest/actions/workflow-runs) y [jobs de un intento](https://docs.github.com/en/rest/actions/workflow-jobs), [referencias Git](https://docs.github.com/en/rest/git/refs).

El resultado real solo autoriza **observación** y no se toma del contenido de un mensaje. Un resultado guardado o un fixture no puede ser admitido por el control de frescura/identidad en memoria del mismo proceso; la futura fase de staging deberá obtener una evidencia nueva directamente del adaptador, verificar el checkout por SHA/ancestry y comprobar la política/permiso local. Las pruebas standalone no acceden a red ni ejecutan candidatos. Aún no se incluye aquí instalación, build, lanzamiento, stop ni rollback; #151 sigue abierta para esos cortes y el piloto.

La prueba cloud del cliente HTTPS directo no pudo completar la resolución DNS (`EAI_AGAIN` en este entorno); se contrastaron campos públicos de repo, ref, workflow y run por una lectura separada, pero **no se verificó un resultado real del inspector de extremo a extremo**. En el piloto del operador se debe ejecutar el comando read-only y comprobar la evidencia real antes de cualquier stage. El adaptador falla cerrado si DNS/HTTPS, permisos o cuota impiden comprobarlo.
