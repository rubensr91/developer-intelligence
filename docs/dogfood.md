# Dogfooding: DI verifica sus propios cambios (#126)

Desde ahora cada entrega de DI declara **antes de editar** el alcance de la
tarea en `.github/di-change-scope.json`: ID de issue, base Git exacta, prefijos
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
