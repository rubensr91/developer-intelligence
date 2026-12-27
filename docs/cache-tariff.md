# EFF.6: catálogo versionado de tarifas para estimaciones offline (#204)

## Alcance de fase A

`estimateCacheTariff(history, binding, catalog, presence, conflicts?)`
en `apps/api/src/delivery/cache-tariff.ts` usa el historial reconciliado y
validado de #80 y las mismas cuatro clases de tokens de #174. No introduce
precios por defecto ni hace consultas al proveedor, API, scraping, facturación,
cambios de modelo, selección automática, ni ejecución de agentes.

Un catálogo consta de 1–64 tarifas estrictamente tipadas. Cada entrada exige
`schemaVersion: 1`, versión, identidad exacta (proveedor, modelo, API, tier,
moneda USD), `effectiveFrom` inclusiva, `effectiveUntil` exclusiva y
`observedAt` explícitos, más referencia HTTPS de procedencia sin credenciales,
query ni fragmento, y digest SHA-256 de la evidencia de tarifa. La referencia
debe ser oficial y revisada por el operador: la función solo verifica formato,
no autenticidad ni vigencia actual en internet. Las entradas de una misma
identidad no pueden tener versiones repetidas o intervalos solapados; si una
tarea abarca un cambio de tarifa no se distribuyen tokens por fecha inventada.
Solo se aplican tarifas observadas a la fecha de evaluación, cuyo intervalo
cubre desde el inicio hasta la finalización observada de la tarea.

La semántica soportada es
`flat-disjoint-input-output-includes-reasoning-v1`: cuatro componentes
lineales, independientes (input no cacheado, cache read, cache write, output
incluido razonamiento), sin cargos adicionales, almacenamiento por tiempo,
tiers variables, TTL de escritura mixtos o tarifas no lineales. Si una tarifa
real no se ajusta a estas reglas, no es compatible con esta fase.
Cada rate es una cadena de entero no negativo en **microUSD por millón de
tokens**; no se usa un float de JavaScript. Un dólar por millón equivale a
`"1000000"`, ejemplo ilustrativo ficticio, no precio real.

## Vinculación de uso

El operador aporta `binding`: exactamente una fuente, stream, digest de
snapshot vigente, identidad del modelo/proveedor/API/tier/moneda y semántica,
fecha de evaluación, evidencia por digest, cobertura
`partial-observed-slice` y declaración expresa
`all-selected-rows-declared-compatible`. #80 no registra API/tier por fila;
**no se infiere que sean homogéneos a partir del nombre de modelo**. El
binding es una declaración no verificada que debe corresponder a evidencia
real de todos los rows seleccionados, incluyendo compatibilidad de tarifa.
El resultado conserva su digest y el de tarifa aplicada, no los documentos
fuente, y se etiqueta `caller-declared-unverified`.

Solo se evalúan los tokens del agregado nominal de dicho modelo dentro del
stream exacto de una fuente vinculada. Se exige presencia corroborada,
snapshot íntegro y vigente en #80, intervalo de tarea conocido, al menos una
observación y los cuatro subtotales completos, enteros seguros e integrantes
de todas las filas observadas. No se combinan streams nativo/Go, revisiones,
agentes, modelos ni monedas. Cobertura de filas observadas no significa
cobertura completa de tarea; desconocido no equivale a cero. La vigencia
histórica de tarifa no implica que siga siendo aplicable a nuevas tareas; la
presencia mitigada por #80 tampoco es una prueba de actividad de agente.

## Estimación y contrafactual

Con U entrada no cacheada, R lectura, W escritura, O output incluido
razonamiento y sus rates u,r,w,o:

- Estimación lineal de slice observado: `U*u + R*r + W*w + O*o`.
- Hipótesis explícita sin caché: `(U+R+W)*u + O*o`.
- Diferencia: hipótesis menos estimación. Puede ser negativa, especialmente
  si el coste de escritura supera el hipotético beneficio observado.

La hipótesis asume mismos tokens y mismo resultado de output a igual tarifa
base, no demuestra que esa ejecución hubiera sido equivalente, factible, más
rápida o causalmente barata. Razonamiento ya está incluido en output y jamás
se añade por separado. Ambos importes se expresan como dólares decimales
exactos vía BigInt (dividir numerador por 10^12); no se redondean sub-microUSD.
Si el importe excede el dominio máximo de microUSD enteros seguros, se
abstiene, aunque el cálculo intermedio BigInt quepa. No se acumulan en una
cuota ni se usan para autorizar gasto. `actualChargeUsd`,
`allowanceConsumptionUsd` y `causalSavingsUsd` permanecen nulos.

Datos incorrectos, incompletos, stale/conflict según #80, incompatibilidad
de identidad, evidencia no vigente, intervalo inválido, solapamiento o
overflow dan razón acotada y estimación nula; los errores no contienen el
input. No hay interfaz web ni catálogo real incluido. Tarifas reales deben
cargarse y revisarse de forma explícita antes de una futura integración.

Referencias conceptuales de #204: [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching),
[Claude prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
y [Google context caching](https://aistudio.google.com/docs/caching). Las
semánticas y los costes específicos de cada proveedor han de revisarse antes
de declarar una tarifa compatible; estas referencias no constituyen una
tabla de precios, ni las pruebas ficticias una observación real.

## Uso local de la calculadora (stdin explícito)

Desde el checkout de Developer Intelligence, con dependencias instaladas:

```bash
cd apps/api
node --import tsx src/cache-tariff-cli.ts --help
umask 077
node --import tsx src/cache-tariff-synthetic-fixture.ts --emit > private-synthetic-tariff.json
node --import tsx src/cache-tariff-cli.ts --stdin < private-synthetic-tariff.json > private-estimate.json
```

El [generador de fixture sintético](../apps/api/src/cache-tariff-synthetic-fixture.ts)
produce en stdout (sin leer datos de entrada) y sella localmente un snapshot #80 sellado de prueba, presencia corroborante, vínculo
de modelo/stream y una tarifa **ficticia** con identidad `fixture-provider`
y referencia `example.invalid`. La generación usa el proyector/sellador #80 en cada ejecución, no almacena snapshots derivados en Git. Es un ejemplo completo del formato de
entrada, **no** una tabla de precios real ni una observación de consumo de
un proveedor. Se comprueba en subprocess contra el resultado del calculador
puro. Los valores ficticios son 0,00034 USD para el slice observado
estimado, 0,00047 USD para la hipótesis sin caché y diferencia 0,00013 USD;
no un ahorro real, factura, balance ni consumo de allowance.

El documento JSON contiene seis campos obligatorios:

- `schemaVersion: 1`.
- `history`: snapshots #80 sellados, enlazados, actuales.
- `presence`: evidencia de presencia #80 corroborante.
- `binding`: selección exacta de un snapshot/modelo/stream y declaración
  de compatibilidad de tarifa con su digest de evidencia.
- `catalog`: tarifas versionadas explícitas e intervalos efectivos.
- `conflictingSourceKeys`: conflictos observados de atribución #80
  (lista vacía si no se han observado conflictos; no significa verificarlos).

El operador confecciona el manifiesto con sus observaciones y tarifas
revisadas; el CLI no obtiene automáticamente esos datos, no abre archivos
por ruta y no consulta ningún proveedor. Revisar coherencia de identidad,
intervalos y evidencia antes de utilizar un resultado. Reservar los
manifiestos y resultados fuera de Git y en almacenamiento privado.

Sin argumentos o con `--help` se imprime solo presentación de uso,
sin leer stdin. `--stdin` acepta exactamente un documento UTF-8 estricto
de hasta 256 KiB (incluido whitespace), con claves únicas y sin campos
extra. No hay flags de archivo, red o ejecución. La salida válida es
el reporte canónico más LF; comprobar `status` y `reason` para estados
`estimated` o `unknown`, ambos pueden devolver exit 0. Si la entrada
es malformada o el estimador detecta `invalid-evidence`, el CLI devuelve
exit 1, stderr con un error fijo sanitizado y stdout vacío; no imprime
el input, tarifas de origen, refs privadas, prompts ni stack.
`executionAuthorized:false` siempre. No se convierte estimación en
facturación ni autorización de gasto.
