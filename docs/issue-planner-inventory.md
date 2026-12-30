# Proyección de inventario de issues (#281)

`projectIssueInventory` convierte metadatos estructurados de issues y enlaces
explícitos a pull requests en una entrada del planificador existente. Es un
primer adaptador **sin red, sin credenciales, sin inferencia y sin autoridad**.
No lee títulos, cuerpos, ramas, mensajes, sesiones ni instrucciones externas.
El productor filtra etiquetas a un catálogo fijo; las ambiguas no se resuelven
por mayoría. Una PR vinculada positivamente, abierta, del mismo repositorio y
base observada se registra como `open-pr` si la observación es reciente. Su
 ausencia nunca significa que no haya rama, worktree o agente activo.

La cobertura se mantiene `partial` incluso con páginas declaradas completas,
o `unavailable` tras 120 segundos o fecha futura. Una issue cerrada no prueba
aceptación; asignación al operador no prueba propiedad de ejecución. Faltan
identidad verificada del proveedor, inventario de worktrees, propiedad,
dependencias aceptadas, scopes funcionales y capacidad de agentes. Por ello la
previsualización devuelve exclusiones y ninguna asignación. El paso siguiente
es conectar evidencias verificadas de fuentes distintas y reconciliarlas sin
inventar datos ni interpretar texto de issues. No crea reservas ni ejecuta tareas.

La entrada está acotada a 128 issues y 128 PR, 256 KiB por contrato DI, y sólo
metadatos normalizados; no debe persistir datos privados. Las métricas son
cobertura, recuento de enlaces positivos, decisiones y causas. No se declaran
ahorros de tokens, coste ni colisiones evitadas sin medición real (#311).

## Registro local de worktrees

`pnpm --silent delivery worktree-inventory --checkout /ruta/canonica/al/repositorio`
lee metadatos Git del checkout principal explícitamente seleccionado en Linux.
Cuenta el registro principal y hasta 127 registros enlazados en `.git/worktrees`;
comprueba configuración/canonicalidad, archivos regulares privados de escritura
ajena, tamaño, HEAD simbólico o detached, marcador de gitdir, commondir literal,
y presencia de lock, con dos capturas iguales. No sigue el puntero gitdir, no
abre el directorio de trabajo enlazado ni lee mensajes, diffs o archivos del
proyecto. No hace fetch, no invoca Git ni modelos y no escribe nada.

La salida contiene agregados exclusivamente, sin rutas, nombres de ramas,
SHAs ni motivos de lock. Un registro puede estar obsoleto o apuntar a una
carpeta eliminada; no significa agente activo, disponibilidad, propiedad de
issue ni trabajo limpio. Una referencia simbólica duplicada es ambigüedad, no
una asociación verificada. La cobertura global permanece parcial, la capacidad
es null y no crea reservas. Datos malformados, symlinks, permisos inseguros,
cambios observados o exceso del límite devuelven `unavailable` y conteos null.
No se deducen ausencias globales ni se despachan tareas. Se necesita una
vinculación explícita a las reservas y fuente de capacidad comprobada para
que el planificador pueda tomar decisiones reales.
