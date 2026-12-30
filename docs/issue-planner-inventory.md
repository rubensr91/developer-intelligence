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
