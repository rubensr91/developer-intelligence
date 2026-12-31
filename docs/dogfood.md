# Dogfooding: DI verifica sus propios cambios (#126)

Desde ahora cada entrega de DI declara **antes de editar** el alcance de la
tarea en un manifiesto independiente `.github/di-scopes/TASK-DI-<issue>/DEL-<id-unico>.json` (#315): ID de issue, base Git exacta, prefijos
literales permitidos (incluido el propio archivo) y concesiones explícitas
para superficies sensibles (por ejemplo `.github`, cada test o package.json).
No se genera la lista a partir del diff. Una declaración heredada, una base
movida, un árbol sucio o un cambio fuera de alcance bloquea la comprobación.
Al actualizar develop, revisar y actualizar la declaración de la tarea.

La CLI usa el manifiesto Git y los digests reales de DI (#76, #69–70), con
una especificación de integridad, plan de solo lectura y presupuesto expirado
y cero. No hay roster autorizado, ejecución, aprobación ni actor inventado.
La declaración está dentro del candidato y **no equivale a aprobación
independiente**; revisar especialmente los cambios de CI y de alcance.

## Checklist por entrega (#311)

DI se utiliza primero en el desarrollo de DI cuando sea aplicable y seguro.
Antes de editar, registrar para cada issue/PR:

- Issue, SHA base exacto, versión o revisión de DI realmente utilizada,
  alcance y criterios verificables. Identificar un baseline comparable y
  su fuente; si no existe, indicar que no está disponible.
- Capacidades DI aplicables, cuáles se usarán y cuáles no, con motivo y
  controles. Empezar en solo lectura o shadow cuando falte autorización o
  capacidad: inventariar datos reales y contrastar decisiones con el
  operador, sin seleccionar ni ejecutar automáticamente.
- Plan de pruebas, evidencia de calidad y alcance, revisión independiente y
  aceptación real. Un fixture o test sintético no es un piloto real; CI verde
  tampoco es aceptación funcional ni medición de productividad.
- Campos observables, su fuente y vínculo explícito con tarea, intento y
  revisión cuando exista. Registrar también campos no observados como
  desconocidos o `null`, no como cero. No inferir identidad por rama o título.

Al finalizar, añadir a la PR los resultados realmente observados y los
pendientes, incluidos bloqueos y fallos. Separar tests, revisión de evidencia
CI de la revisión exacta y aceptación humana; identificar quién revisó
independientemente solo si consta. Comparar impacto únicamente contra un
baseline comparable y con denominador y cobertura explícitos. Sin medición
real no declarar ahorro ni causalidad.

Reutilizar [importación de métricas](metrics-import.md) y trazabilidad
existente: streams independientes no se suman, razonamiento ya incluido en
output no se vuelve a contar y coste estimado, precio, cargo y allowance son
distintos. No almacenar prompts, código, secretos ni datos personales en
evidencia pública. Exportación, ejecución, transferencia, inferencia y gasto
requieren sus permisos y controles propios; este checklist no los autoriza.

### Informe comparativo offline (#311)

`pnpm --silent delivery dogfood-comparison < comparacion.json` reutiliza el
contrato emparejado de #198: misma tarea, base, criterios, entorno, ventana y
stream declarados; rechaza duplicados y pares incompatibles. Es una proyección
sin escritura ni red. La entrada es una declaración privada no verificada;
no aporta autoridad, aceptación independiente ni causalidad.

Para cada dimensión completa, muestra número de tareas declaradas aceptadas,
denominador total, mínimo, máximo y mediana racional exacta por brazo. Cada
valor por tarea incluye todos sus intentos observados, también los fallidos o
cancelados; streams y dimensiones de dinero no se mezclan. No presenta
distribuciones si la comparación es incompleta o incompatible. Denominador
cero produce mediana `null`.

La recomendación es orientativa y basada solo en declaraciones: `disable`
si un candidato pierde aceptación frente a su pareja; `adjust` cuando empeoran coste o tiempo
por tarea aceptada; `maintain` solo cuando ambos están disponibles y no
empeoran; `insufficient-evidence` en otro caso. No ejecuta acciones. Una
revisión humana debe comprobar alcance, calidad, origen, tarifas y
comparabilidad antes de tomar decisiones; no es una medición de ahorro real.

## Manifiestos independientes (#315)

Cada entrega nueva reserva su identificador de archivo, que es diferente
incluso si dos agentes trabajan en cortes separados de la misma issue:

```bash
SCOPE_FILE=.github/di-scopes/TASK-DI-315/DEL-FIXTURE-ABC123.json
pnpm --silent delivery trace-plan < "$SCOPE_FILE"
```

El ejemplo es ilustrativo: usa un ID único y declara esa ruta literal en
`allowedPrefixes`, con `.github` como concesión sensible. Los formatos son
`TASK-DI-<número positivo>` y `DEL-<ASCII mayúsculas, dígitos, _ o ->`.
No reutilizar el identificador de una entrega ya integrada. La declaración
conserva el mismo esquema, plan, digests y garantías de alcance. No se
genera a partir del diff. Sigue siendo un plan candidato sin autoridad.

El verificador obtiene el **único** archivo de declaración del diff Git
exacto (sin detección de renombres), comprueba que es una adición para las
entregas nuevas, y que coincide con la ruta literal y la issue dentro del
manifiesto. En PR debe pertenecer también al head que origina el merge de
prueba. No se permite añadir varios, editar o borrar históricos, hacer
renombres, mezclar nuevos y legado, ni usar rutas ambiguas/mal formadas.
Una vez integrada, la declaración nueva se considera histórica e inmutable.
Una push de varias entregas que resulte ambigua se bloquea, no escoge una
por conveniencia.

Puede convivir el manifiesto fijo legado de las PR abiertas durante la
transición: no se elimina ni se incluye en el diff de una entrega nueva.
Una PR legada debe modificar únicamente su declaración legada en cuanto
a manifiestos se refiere. El fichero legado no es fallback ante un
manifiesto nuevo inválido. El self-check mantiene el SHA base exacto y los
controles sobre el árbol materializado; si develop avanza, renovar **sólo**
el manifiesto de esa rama y repetir CI. No se garantiza integración de
código que realmente se solape.

Si una PR se fusionó con un manifiesto desactualizado y falló CI en
`develop`, reejecutar ese run conserva los mismos SHA y vuelve a comprobar
la misma discrepancia. Para recuperar CI, abrir una entrega nueva desde
el `develop` actual con su propio manifiesto. Antes de fusionarla,
comprobar que la PR sigue al día con `develop` y que pasan todos los
checks requeridos. El nuevo run verifica su propia revisión; el fallo
anterior queda registrado.

El perfil reducido de CI reconoce una declaración nueva únicamente si
es una adición inequívoca en el diff materializado. La versión primaria
sigue haciendo todos los gates incluido self-check; cambios de pipeline,
dos declaraciones, nombre inválido, edición/eliminación histórica y push
a develop mantienen el perfil full. No se modifica la forma de artifacts
ni la attestation de release: el plan y el manifest digest ya vinculan la
ruta y el blob. La retirada definitiva del legado requiere verificar los
supervisores instalados. Las pruebas Git con dos ramas y los casos
negativos son evidencia sintética; el siguiente paso es usar dos PR reales
de DI, medir los conflictos observados y validar los releases.

## Probar un cambio real antes de abrir PR

Después de preparar el commit y con dependencias instaladas (usar una copia
limpia separada para que node_modules no contamine el manifiesto):

```bash
BASE="$(git rev-parse HEAD^)"
CANDIDATE="$(git rev-parse HEAD)"
CHECKOUT="$(mktemp -d)"
git clone --local --no-hardlinks --no-checkout . "$CHECKOUT/repo"
git -C "$CHECKOUT/repo" checkout --detach "$CANDIDATE"
pnpm --silent delivery self-check --checkout "$CHECKOUT/repo" \
  --base "$BASE" --candidate "$CANDIDATE" --head "$CANDIDATE"
```

Para una tarea de varios commits asignar la base declarada al BASE, no
necesariamente HEAD^; comprobar que el candidato desciende de ella.
Eliminar la copia temporal al terminar. No ejecutar código de otra persona
desde un repositorio no confiable.

## Integración continua

CI crea una copia independiente y limpia de la revisión realmente probada:
para PR el merge de prueba con SHA de base y head exactos; para push a
develop, el commit real. El control de alcance se ejecuta antes del lint,
build y pruebas habituales. Por cada Node 22/24/26, los artifacts
`di-dogfood-*` contienen el manifiesto y resultado observado de secretos,
alcance, lint, test, build, PostgreSQL, smoke y navegador. Un resultado
ausente/skipped/unknown nunca cuenta como aprobado. Las pruebas de CI
siguen siendo obligatorias y la identidad de la revisión se conserva.
Los artifacts son de este repositorio público, no contienen prompts,
credenciales, rutas de máquina, ni datos del IDE.

No confundir esta integración con una evaluación de productividad de IA:
tokens y coste quedan null hasta poder importar observaciones reales
vinculadas al intento (#13, #80). CI no es QA/auditor independiente y no
certifica una entrega humana. No lanzamos modelos ni agentes. El próximo
paso será usar también los planes de trabajo privados por issue y conectar
el adaptador local para tener consumo real y feedback en el panel.

La primera ejecución sobre el repositorio detectó una incompatibilidad real:
las plantillas de Obsidian incluyen espacios internos en sus rutas. El
contrato ahora admite espacios ASCII internos literales; sigue rechazando
prefijos absolutos, componentes con espacios iniciales/finales, traversal,
globs, caracteres de shell y rutas Git internas. Se añadió una regresión
que comprueba cambios de archivos reales con esas rutas.

## Requisitos y trazabilidad real (#128)

Cada entrega declara también `trace` en la misma declaración **antes de
editar**: requisitos, criterios, resultados esperados, checks CI (del
catálogo fijo) y prefijos literales de cambio. El ejemplo real es
`TASK-DI-128`. Los criterios deben cubrir todo el alcance y las rutas
materializadas; los checks se anclan a gates, inventario de tres runtimes y
oracles de resultado CI (no a una prueba funcional independiente).
La especificación y el plan se sellan con los contratos existentes.

Antes de implementar:

```bash
pnpm --silent delivery trace-plan < "$SCOPE_FILE"
```

El plan de observación tiene autoridad ninguna y presupuesto expirado.
No es importable como plan autorizado de ejecución. Si se desea un plan
real, el operador local crea un catálogo/roster confiables y una política
explícita, con gate recipes, oracles e inventarios iguales a los del
borrador más los gates obligatorios de su perfil. Mantener roles distintos.
El operador prepara un JSON privado
`{ "scope": {...}, "policy": {...}, "profileId": "PROFILE-...", "roleIds": [...] }`
y ejecuta, con roots de autoridad configurados:

```bash
pnpm --silent delivery trace-prepare < private-policy-input.json > private-draft.json
```

Se valida el catálogo, roster y política antes de emitir un borrador
importable. No se importa ni aprueba automáticamente. El flujo normal
[CLI de entregas](delivery-cli.md) permite revisión y aprobación explícita,
registro manual de hechos y candidato. No registrar intentos ficticios
como si hubieran sucedido; si no existe un verificador distinto, conservar
la revisión como no realizada. No hay motor ni gasto autorizados.

### Informe de entrega

`trace-report` recibe un JSON con `manifest` (salida íntegra de self-check),
`observations` (result.json de los tres runtimes de la **misma** revisión)
y opcionalmente `prior` (pares manifest/observations de candidatos previos del
mismo plan y base). Rechaza identidades, plan/manifest digests o observaciones
conflictivas. Las filas de checks pasan solamente con los tres runtimes;
los checks fallidos, no ejecutados y desconocidos se conservan. Se registra
el ID de cada cambio con sus criterios declarados. Los criterios tienen
resultado observado de gates, **no aceptación funcional independiente**.
Cada CI publica `trace.json` parcial por runtime; combinar los tres artifacts
en local para coverage completo:

```bash
pnpm --silent delivery trace-report < trace-input.json > trace-report.json
```

Rework es solo candidatos observados y fallos previos realmente aportados;
sin historial, queda desconocido. Tokens/coste son null. No equivale a
tiempo ahorrado ni a coste de un modelo.

### Corroboración local (B1)

Un verificador identificado puede revisar los archivos de CI obtenidos por
un canal de confianza, conservar una referencia privada de esa revisión y
usar el plan realmente aprobado y el ledger protegido. DI recaptura la
revisión Git exacta de ese plan, exige el mismo spec, árboles, cambios y
oracles de CI. No se compara un plan ficticio por un digest parecido.
La operación examina la evidencia de **un resultado de paso CI** por slot,
no certifica todas las aserciones de un test ni el cumplimiento funcional.

Entrada privada de revisión: `{"trace": {...trace-input}, "authority":
{"actorId":"ACTOR-...","roleId":"ROLE-...","proofRef":"REF-...","at":"ISO UTC"},
"selected":[{"check":"test","runtime":"24.24.0"}],"confirmLinks":true}`.
La hora corresponde a la revisión efectivamente realizada, no a la ejecución
del runner. El digest de artefacto corresponde al registro de la observación;
el revisor debe haber comprobado origen e integridad antes de confirmar.
El proofRef referencia la prueba local, no es una credencial. Seleccionar
solo los checks revisados; secretos requieren auditor, no QA. confirmLinks
registra revisión de vínculos declarados y requiere rol QA.

```bash
pnpm --silent delivery trace-review --task TASK-DI-128 --checkout /abs/clean-candidate < review-input.json
# Examinar y confirmar exactamente reviewDigest de la vista anterior.
pnpm --silent delivery trace-review --task TASK-DI-128 --checkout /abs/clean-candidate --confirm DIGEST < review-input.json
```

Se usa el mismo almacén y control de autoridad local que A/B; el implementador
y quien aprobó el plan no pueden corroborar su propio trabajo. B1 verifica
la correlación y produce una matriz en memoria, no un permiso, un registro
de aceptación ni un token de confianza serializable. No modifica ledger,
ni crea un actor, ni sustituye la revisión independiente de requisitos.
La frontera confiable es el operador/UID local, no una autenticación por
persona dentro del mismo UID. No se proporciona una identidad ficticia para
el trabajo real de #128.


## Perfiles de validación CI (#303)

La matriz mantiene los tres majors soportados, pero no obliga a repetir todo
el trabajo en cada PR. Node 26 es el runtime primario y siempre ejecuta los
gates completos. Los otros runtimes siempre instalan el lockfile frozen,
compilan y ejecutan el smoke. Sólo las PR del mismo repositorio con diff Git
exacto, verificable y conocido reciben un perfil reducido:

- `compatibility`: documentación, presentación no protegida y módulos
  expresamente establecidos en el primer corte #304.
- `context`: cambios cerrados a la familia Context Gateway y su adaptador
  MCP. Ejecuta las siete suites explícitas del gateway en **cada** runtime
  compatible, incluyendo IO sellado, seguridad, digest, cursor, AST, búsqueda,
  compactación de salida, caché y stdio. No necesita repetir PostgreSQL,
  Playwright completo ni las pruebas de release/relay ajenas al cambio: todas
  se mantienen en el primario. El perfil no admite cambios del servidor MCP
  compartido, el lector privado compartido, Context Pack, aplicación, base de
  datos, seguridad general, dependencias, configuración CI/release ni rutas
  desconocidas. Si un test declarado falta, falla el comando.
- `full`: falta evidencia del diff, cambios críticos/no reconocidos, forks,
  runtime primario, **cualquier push a develop**. Un cambio de pipeline (como
  este) se valida completo en los tres runners.

No se cambia el contrato de attestation de release: los supervisores instalados
siguen exigiendo las ocho observaciones completas en cada runtime del push
exacto. Los checks omitidos del perfil reducido constan como `not-run`; el
resultado de la suite enfocada no se registra como gate `test` completo.

Medición de referencia: en la PR #306 (run 52783465288), el intervalo entre el
primer y último timestamp de los logs de cada job fue aproximadamente 8,0 min
(22), 6,4 min (24) y 6,0 min (26): suma 20,4 minutos de actividad de runners,
no minutos facturados ni tiempo de cola. El perfil `context` habría
seleccionado las pruebas de contexto para los dos primeros; se debe medir
la próxima PR elegible con el mismo método antes de afirmar ahorro real.

## Visualización local de un informe (#311)

La consola permite seleccionar manualmente un JSON de informe emparejado,
hasta 256 KiB. El navegador lo valida y proyecta solo campos acotados, sin
enviarlo al servidor ni persistirlo. El botón de borrado elimina la vista de
memoria; cerrar o recargar también la descarta. La información es declarada y
no verificada: no acredita aceptación independiente ni causalidad. La vista
no ejecuta recomendaciones ni obtiene fuentes automáticamente.
