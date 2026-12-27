# #201 fase B — benchmark sintético de serialización y contexto

Este benchmark extiende el [render compacto de fase A](context-render.md)
y la [recuperación Git offline](context-retrieval.md). No cambia el algoritmo
ni usa código del usuario, IDE, red o inferencia. Ejecutarlo tras instalar las
dependencias congeladas:

```bash
cd apps/api
node --import tsx --test src/delivery-context-render-benchmark.test.ts
```

## Comparación controlada

Cuatro repositorios temporales Git con fecha de commit fija y contenidos
sintéticos: frontend y backend pequeños (9 archivos elegibles, 901 y 1099
bytes raw), y versiones mayores (83 archivos elegibles, 23889 y 25536 bytes
raw) con 24 módulos de funcionalidades, capas y pruebas, distractores
léxicos, código con etiquetas HTML, signos, Unicode y CRLF. Los archivos
generados contienen estructura de código y pruebas, no relleno para engordar
el baseline. Son ejemplos de escala moderada, **no** una muestra
representativa de repositorios de producción.

Las dos tareas de cada dominio, su objetivo, todos los requisitos y las
líneas gold manuales son idénticos entre tamaños. Cada tarea repite
retrieval y render para comprobar determinismo. Se seleccionan
explícitamente rutas `src`; un archivo fuera del alcance (42 bytes) no
participa en ningún baseline. El caso adicional parcial tiene además
un blob gold sobredimensionado (46231 bytes), que queda fuera de lo leído
y de la comparación de bytes, pero **no se elimina del denominador de
recall**.

Se miden independientemente cinco magnitudes:

- Raw elegible: suma UTF-8 de archivos admitidos y efectivamente considerados,
  calculada a partir del manifiesto conocido del fixture, no de la salida
  de retrieval.
- Raw de snippets seleccionados en el pack y raw del render. Se contrastan
  texto y rangos exactos, incluidos terminadores de línea.
- Baseline JSON ingenuo de **todos los archivos elegibles completos**:
  formato de tuplas idéntico al render compacto, mismo task ID, objetivo,
  requisitos, focus paths, etiqueta de datos no confiables y sin autoridad,
  mismo quoting/escape y LF. No añade los hashes repetidos del pack ni el
  sidecar privado. Es un baseline comparable, no un prompt de proveedor.
- JSON completo del pack, incluido LF, provenance y metadatos exactos.
- JSON del render compacto real, incluida estructura, quoting, bytes
  extra de escape y LF. El sidecar se mide aparte (serialización canónica
  más LF), no se incluye en el payload.

Presupuestos idénticos para ocho casos: 16 KiB pack y 8 KiB render. En el
caso parcial adicional, render ≤720 bytes para observar pérdida de evidencia
bajo un techo pequeño. El naive no impone un presupuesto: es una referencia
de cuánto ocuparía incluir literalmente todo el alcance admitido, no una
afirmación de que esa opción cabe en una ventana real.

Recall de líneas completas es el número de líneas gold exactas recuperadas
sobre todas las líneas gold esperadas. Una línea que no conserva todos sus
bytes y su terminador no cuenta; la prueba verifica cada span contra el
fixture original antes de contabilizarlo. Se reportan también las líneas
gold que faltan. Esto no mide comprensión del modelo ni resolución de la
tarea.

## Resultados observados reproducibles

Todos los tamaños en bytes UTF-8; recall naive / pack / render.

| Caso | Raw elegible | Raw pack | Raw render | JSON naive | JSON pack | Render | Recall |
|---|---:|---:|---:|---:|---:|---:|---|
| frontend pequeño subtotal | 901 | 609 | 609 | 1825 | 3008 | 1348 | 5/5 / 5/5 / 5/5 |
| frontend pequeño menú | 901 | 494 | 494 | 1834 | 2580 | 1200 | 4/4 / 4/4 / 4/4 |
| backend pequeño cantidad | 1099 | 654 | 654 | 1999 | 3023 | 1360 | 6/6 / 6/6 / 6/6 |
| backend pequeño envío | 1099 | 411 | 411 | 1977 | 2133 | 986 | 6/6 / 6/6 / 6/6 |
| frontend mayor subtotal | 23889 | 7178 | 5875 | 30917 | 16266 | 8142 | 5/5 / 5/5 / 5/5 |
| frontend mayor menú | 23889 | 6385 | 5809 | 30926 | 16220 | 8123 | 4/4 / 3/4 / 3/4 |
| backend mayor cantidad | 25536 | 735 | 735 | 31586 | 3420 | 1514 | 6/6 / 6/6 / 6/6 |
| backend mayor envío | 25536 | 495 | 495 | 31564 | 2541 | 1131 | 6/6 / 6/6 / 6/6 |
| **parcial** backend cantidad | 1099 | 654 | 185 | 1999 | 3023 | 683 | 6/7 / 6/7 / 2/7 |

Overhead = tamaño serializado menos raw incluido; escape extra = diferencia
frente a JSON quoting normal con LF, debida al escape adicional de
delimitadores (ya contabilizada en overhead, **no volver a sumarla**).
Omisiones por presupuesto se cuentan en cada etapa, no se confunden con
recall.

| Caso | Overhead naive | Overhead pack | Overhead render | Escape extra naive | Escape extra render | Sidecar local | Omisión pack / render |
|---|---:|---:|---:|---:|---:|---:|---|
| frontend pequeño subtotal | 924 | 2399 | 739 | 35 | 30 | 2414 | 0 / 0 |
| frontend pequeño menú | 933 | 2086 | 706 | 40 | 40 | 2089 | 0 / 0 |
| backend pequeño cantidad | 900 | 2369 | 706 | 25 | 15 | 2445 | 0 / 0 |
| backend pequeño envío | 878 | 1722 | 575 | 25 | 0 | 1792 | 0 / 0 |
| frontend mayor subtotal | 7028 | 9088 | 2267 | 1625 | 500 | 9092 | 29 / 4 |
| frontend mayor menú | 7037 | 9835 | 2314 | 1630 | 250 | 9819 | 27 / 3 |
| backend mayor cantidad | 6050 | 2685 | 779 | 415 | 40 | 2775 | 0 / 0 |
| backend mayor envío | 6028 | 2046 | 636 | 415 | 5 | 2129 | 0 / 0 |
| **parcial** backend cantidad | 900 | 2369 | 498 | 25 | 0 | 2447 | 0 / 4 |

Distribuciones ordenadas por grupo (cuatro tareas cada grupo, excluido
caso parcial):

| Grupo | JSON naive | JSON pack | Render | Render menos naive (bytes) | Recall macro render |
|---|---|---|---|---|---:|
| Pequeño | 1825, 1834, 1977, 1999 | 2133, 2580, 3008, 3023 | 986, 1200, 1348, 1360 | −991, −639, −634, −477 | 100 % |
| Mayor | 30917, 30926, 31564, 31586 | 2541, 3420, 16220, 16266 | 1131, 1514, 8123, 8142 | −30433, −30072, −22803, −22775 | 93,75 % |

## Qué aprendemos y límites

- En las cuatro tareas pequeñas, el JSON pack completo es mayor que la
  representación naive comparable. El render mejora ambos en este fixture,
  pero en tres de cuatro casos incluso el render supera los bytes raw
  elegibles: el baseline raw ignora coste de representación.
- En la tarea frontal mayor de menú, falta la línea 2 de
  `src/menu/menu.test.ts` en el **pack de entrada** y también en el render.
  No se atribuye esa pérdida al renderer, ni se afirma recall completo
  con cobertura de escaneo completa. Los distractores y el presupuesto del
  pack excluyeron evidencia necesaria. Es un caso útil para evaluar futuras
  mejoras de recuperación con foco en pruebas.
- El caso parcial pierde una línea gold por blob excedido; el render
  restringido pierde cuatro líneas gold adicionales de los dos archivos
  de validación y pruebas. Sigue conservando objetivo y requisitos
  obligatorios, pero no es suficiente para resolver la tarea con garantías.
- Los asserts de regresión exigen recall macro de líneas completas del 100 %
  en casos pequeños y ≥90 % en casos mayores, no garantías generales.
  Se comprueba que en estos ocho fixtures el render es menor que los JSON
  naive y pack. No se optimiza el algoritmo para ocultar el caso de pérdida
  ni se cuenta el sidecar como texto enviado.

No se ejecutó ningún modelo. No se estima ahorro real de tokens, coste,
tiempo, calidad ni productividad; `actualTokenSavings:null`. Un proveedor
puede tokenizar JSON, Unicode, instrucciones y datos de otra forma;
el consumo requiere evidencia real atribuida a una tarea, modelo y stream,
y la comparación real requiere autorización explícita y evidencia de
aceptación/retrabajo. Estas cifras son exclusivamente diferencias de bytes
locales reproducibles.
