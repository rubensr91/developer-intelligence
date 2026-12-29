# Nodo local de pins SQLite por instalación (#169)

`apps/api/src/delivery/pin-node.ts` implementa un nodo local de pins con SQLite
(`node:sqlite`, sin dependencias nuevas) y una CLI de operador
(`apps/api/src/pin-node-cli.ts`). Es una pieza **local y aislada**: no se conecta
a `di-up`, relay, buzones ni a la API de DI, y no arranca solo. Su única
superficie HTTP es loopback y reducida a lectura y CAS del pin propio. El MCP
stdio existente puede leer el pin mediante una herramienta opt-in propia
(`pin_node_status`), configurada solo por el operador con origen loopback
literal y credencial `reader` privada; ver [mcp.md](mcp.md#estado-del-nodo-local-de-pins-169).

## Estado, instalación y rutas privadas

La instalación se resuelve por entorno del usuario, nunca por rutas fijas de
otra máquina ni del repositorio:

- Si `XDG_STATE_HOME` está definido y es absoluto: `$XDG_STATE_HOME/di-pin-node`.
- Si no, con `HOME` absoluto: `$HOME/.local/state/di-pin-node`.

El directorio de estado debe ser privado `0700` y propiedad del operador; la
base `pin-node.sqlite3` se crea regular `0600` sin enlaces. El operador puede
indicar otro directorio absoluto con `--state-dir`; se aplican las mismas
comprobaciones. `umask 077` es recomendable en la sesión del operador. No
copiar la BD a Git, logs, chat, backups compartidos ni servicios no confiables.

Las rutas se anclan validando la cadena de ancestros componente a componente:
sin symlinks, directorios del operador o de root, sin escritura para
grupo/otros salvo directorios sticky de root como `/tmp` (que sí se admiten
para fixtures seguros). Si el directorio de estado no existe, se crean sus
componentes faltantes **de uno en uno y sin `mkdir` recursivo**, validando el
ancestro antes de descender y solo bajo un padre ya confiable del operador o
un directorio sticky de root; si un ancestro no es confiable se rechaza antes
de crear cualquier componente. Así se conserva el alta por defecto con
`HOME`/`XDG_STATE_HOME` sin efectos laterales fuera de la ruta validada. El
directorio de credenciales debe existir ya como `0700` del operador y el
archivo se crea con `O_EXCL` y `O_NOFOLLOW`. La BD la crea/abre SQLite bajo
el directorio de estado ya validado `0700`, con `umask` temporal `077` para que
un archivo nuevo nazca `0600` antes de cualquier `PRAGMA`, esquema u operación;
no se mantiene ningún descriptor independiente sobre el archivo SQLite, para no
liberar al cerrarlo locks POSIX de otras conexiones del mismo proceso. Se
valida la identidad `dev/ino` antes y después de abrir SQLite y con `lstat` en
cada operación. Si la BD o su ruta cambian en caliente el nodo falla cerrado
con `503 unavailable` y queda bloqueado en ese proceso: **restaurar la BD solo
con el nodo detenido**, nunca sustituirla o renombrarla con el proceso en
marcha. La identidad de la BD no se reabre automáticamente; reiniciar el nodo
tras detenerlo es la única recuperación.

No existe API de administración HTTP. El alta y la revocación son locales:

```bash
umask 077
STATE="${XDG_STATE_HOME:-$HOME/.local/state}/di-pin-node"
CREDS="$HOME/.local/state/di-pin-operator-credentials"
mkdir -p -m 700 "$CREDS" "${XDG_STATE_HOME:-$HOME/.local/state}"
pnpm --silent pin:node enroll \
  --id INST-FICTICIA-A --role writer \
  --selection-digest aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  --credential-file "$CREDS/inst-ficticia-a.json"
```

`enroll` genera una credencial aleatoria independiente por instalación, la
escribe en un archivo nuevo exclusivo `0600` (nunca por argumentos, stdout,
logs ni URL), y guarda en SQLite solo su digest SHA-256 no secreto junto al
`selectionDigest` inmutable y el pin inicial `{sequence:0, head:null}`. El
archivo de credencial no debe compartirse ni reutilizarse entre instalaciones.
Repetir el alta de un ID existente (incluso revocado) se rechaza.

### Grant reader delegado (#169)

Una instalación con rol `writer` puede delegar lectura sobre **su mismo pin**
con un grant `reader` revocable; no se crea otra instalación ni otro pin:

```bash
pnpm --silent pin:node grant-reader \
  --id INST-FICTICIA-A \
  --credential-file "$CREDS/inst-ficticia-a-reader.json"
pnpm --silent pin:node revoke-reader \
  --id INST-FICTICIA-A \
  --credential-file "$CREDS/inst-ficticia-a-reader.json"
```

`grant-reader` solo acepta una instalación `writer` existente y no revocada,
genera una credencial aleatoria independiente, la escribe en un archivo nuevo
exclusivo `0600` sin imprimir el token en la salida y guarda solo su digest en
la tabla aditiva `credential_grants` (rol forzado `reader`) junto a auditoría
`grant_audit`. Los digests de credenciales son únicos entre instalaciones y
grants, incluso revocados: tanto `enroll` como `grant-reader` comprueban
dentro de la misma transacción `BEGIN IMMEDIATE` que el digest no esté
reservado en ninguna de las dos tablas antes de insertar, y rechazan la
reutilización cruzada sin modificar pines ni auditoría. Repetir el alta sobre
un ID inexistente, no writer o revocado se rechaza sin dejar archivo. La credencial del writer sigue siendo la única que
permite `POST .../pin/cas`; el grant nunca puede CAS ni consultar otro pin.
`revoke-reader` lee la credencial privada del archivo indicado, revoca solo ese
grant (`alreadyRevoked` idempotente) y no altera ni revoca al writer. Si se
revoca la instalación con `revoke`, tanto su credencial `writer` como todos
sus grants `reader` quedan inválidos (`403 revoked`). La tabla
`credential_grants` y `grant_audit` se crean de forma aditiva al abrir una base
de #286 existente: instalaciones, pines, auditoría y credenciales previas se
conservan, y los grants persisten al cerrar y reabrir el nodo.

`revoke` marca la instalación como revocada en la BD y añade auditoría; no hay
API remota de revocación. La revocación se comprueba en cada petición HTTP y se
revalida dentro de la transacción CAS, por lo que una petición posterior (o en
vuelo) con esa credencial recibe `403 revoked` y no lee ni modifica el pin:

```bash
pnpm --silent pin:node revoke --id INST-FICTICIA-B
```

## Lectura opcional desde MCP (#169)

El servidor MCP estándar `apps/api/src/mcp-cli.ts --serve` solo registra
`pin_node_status` si el operador define a la vez
`DI_MCP_PIN_NODE_ORIGIN` (origen literal `http://127.0.0.1:<puerto>` o
`http://[::1]:<puerto>`) y `DI_MCP_PIN_NODE_CREDENTIAL_FILE` (ruta absoluta
privada fuera del repo a una credencial `reader` creada por `pin:node enroll
--role reader` o, preferiblemente, un grant `grant-reader` sobre la
instalación `writer`). El rol debe ser `reader`; `writer` se rechaza
fail-closed. El fichero de credencial exige directorio padre `0700` exacto,
fichero `0600` exacto de un enlace, sin symlinks y cadena de ancestros
confiable sin escritura de grupo/otros (salvo sticky de root como `/tmp`),
aplicado solo a esta credencial de pin; no endurece las demás concesiones MCP.
No acepta argumentos del cliente, no expone alta/revocación/CAS/shell, hace
solo `GET` loopback sin redirect/proxy/fallback, revalida el fichero privado en
cada consulta y devuelve únicamente estado verificado y secuencia sanos; si el
nodo cae, la credencial se revoca o pierde privacidad, o la respuesta es
inválida o sobredimensionada, falla cerrado sin caché. Loopback no autentica
criptográficamente al proceso que escucha: el operador debe controlar en
exclusiva el puerto, el proceso y cualquier túnel privado, y usar una
credencial `reader` dedicada. `verified` significa respuesta validada del
endpoint previamente confiado, no identidad del servidor, TLS, antirrollback ni
autoridad de activación. Configuración detallada, alta y revocación en
[mcp.md](mcp.md#estado-del-nodo-local-de-pins-169).

## Servicio loopback

```bash
pnpm --silent pin:node serve
```

Escucha por defecto en `127.0.0.1:8787` (admite `::1` con `--host`). Cualquier
otra dirección, incluida `0.0.0.0` o una interfaz pública, se rechaza. El
proceso es explícito y en primer plano; no instala servicio, cron ni
autoarranque. Solo expone dos rutas autenticadas por `Authorization: Bearer`
con la credencial de una instalación:

- `GET /v1/installations/:id/pin`: lectura del pin propio
  `{selectionDigest, sequence, head}` con rol efectivo de la credencial
  (`writer` para la credencial de instalación o `reader` para un grant
  delegado); ambos ven el mismo pin de la instalación y nunca el de otra.
- `POST /v1/installations/:id/pin/cas`: actualización CAS del pin propio, solo
  con la credencial `writer` de la instalación; ningún grant `reader` puede
  CAS.

La identidad y el rol se derivan de la credencial. Un ID ajeno, aunque exista,
devuelve `403` sin exponer datos; credencial ausente/inválida devuelve `401`;
una instalación revocada devuelve `403 revoked`. En `POST .../pin/cas` la
autorización de credencial, ID y rol `writer` ocurre **antes** de leer o
parsear el cuerpo y antes de tomar el lock de escritura; la autenticación se
revalida dentro de la transacción para cubrir una revocación concurrente. No
hay rutas de terminal, shell, ejecución, datos de DI ni buzones: el resto
responde `404`, y los cuerpos y errores son JSON acotado sin trazas, rutas ni
credenciales.

Contrato CAS (JSON estricto, cuerpo máximo 4 KiB):

```json
{
  "schemaVersion": 1,
  "expected": { "sequence": 0, "head": null },
  "selectionDigest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "next": { "sequence": 1, "head": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
}
```

- `expected` debe coincidir exactamente con el pin actual y `selectionDigest`
  es inmutable: un valor distinto se rechaza con `409`.
- `next.sequence` debe ser exactamente `expected.sequence + 1`. Un salto o un
  retroceso se rechaza con `409` (`sequence-gap`, `sequence-rollback`).
- Un duplicado con otro `head` para la misma secuencia se rechaza con
  `409 conflicting-duplicate`; un `expected.head` que no coincide con la
  secuencia actual se rechaza con `409 head-mismatch`.
- Repetir **exactamente** una transición ya aplicada devuelve `200` con
  `applied:false, idempotent:true` y el pin actual **solo mientras ese pin
  actual siga coincidiendo con `next`** (misma secuencia y `head`). Si el pin
  ya avanzó, reintentar una transición histórica devuelve `409 stale-history`
  con el pin vigente en `current`, sin modificar nada y nunca presentando el
  `head` antiguo como actual; el mismo comportamiento se mantiene tras
  reiniciar el nodo. Para reconciliar tras una respuesta incierta, leer el pin
  con `GET` y decidir; no se inventa un rollback.
- Una transición aceptada actualiza el pin y añade una fila a la auditoría
  append-only (`enroll`, `revoke`, `pin.cas`) en la misma transacción SQLite.
- Ante una respuesta incierta, reconciliar leyendo el pin propio con `GET` o
  reintentando exactamente la misma petición mientras siga siendo el head
  vigente; si ya avanzó, el `409 stale-history` incluye el pin actual.

## Demostración con dos instalaciones ficticias

Las siguientes credenciales, IDs y digests son ficticios; no usarlos como
credenciales reales ni copiarlos a Git.

```bash
umask 077
STATE="${XDG_STATE_HOME:-$HOME/.local/state}/di-pin-node"
CREDS="$HOME/.local/state/di-pin-operator-credentials"
mkdir -p -m 700 "$CREDS" "${XDG_STATE_HOME:-$HOME/.local/state}"
pnpm --silent pin:node enroll --id INST-FICTICIA-A --role writer \
  --selection-digest aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
  --credential-file "$CREDS/inst-ficticia-a.json"
pnpm --silent pin:node enroll --id INST-FICTICIA-B --role reader \
  --selection-digest bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb \
  --credential-file "$CREDS/inst-ficticia-b.json"
# En otra terminal, con el mismo entorno de estado:
pnpm --silent pin:node serve
```

Un cliente ficticio lee su credencial de su archivo privado (nunca de
argumentos ni URL) y la envía como `Authorization: Bearer` solo a
`127.0.0.1`; lo mismo aplica a un segundo cliente con su propia credencial.
Para delegar lectura sobre el pin de `INST-FICTICIA-A` se usa
`grant-reader` con un archivo nuevo y `revoke-reader` para retirar solo ese
acceso; el writer de `INST-FICTICIA-A` sigue operando. Las pruebas de
`apps/api/src/delivery-pin-node.test.ts` levantan un servidor loopback efímero
con fixtures temporales y cubren alta/revocación por rol, grant reader
delegado con pin compartido y rol efectivo, revocación separada de grant e
instalación, aislamiento entre tenants, migración aditiva desde esquema #286
y persistencia de grants, dos instalaciones, ACL cruzada, CAS concurrente,
conflictos, idempotencia mientras el head sigue vigente, `409 stale-history`
tras reapertura, persistencia, reconciliación por lectura, autorización previa
al cuerpo, revalidación de revocación, sustitución en caliente de la BD,
`SQLITE_BUSY` acotado, apertura fría concurrente con un único ganador,
ancestros/symlinks y rechazo de entradas inválidas/no autenticadas. La CLI se ejecuta con el
launcher real (`pnpm --silent pin:node`) que incluye
`--disable-warning=ExperimentalWarning` para que Node 22 no contamine la salida
JSON con el aviso experimental de `node:sqlite`.

## Acceso desde otros PCs y límites honestos

- Para usar el nodo desde otro PC no abrir la BD ni publicar el puerto. El
  único acceso admitido es un túnel privado del operador (por ejemplo
  reenvío SSH local) o una terminación TLS autenticada bajo control del
  operador delante del nodo; en ambos casos la credencial de la instalación
  sigue siendo obligatoria y la BD SQLite permanece privada en el disco local.
- El nodo no es autoridad antirrollback del PC: si la base SQLite y el estado
  del cliente se revierten **conjuntamente** en la misma máquina o disco, el
  nodo no puede detectarlo. Para antirrollback real hace falta un almacén
  externo independiente, durable y monotónico; este nodo no lo promete.
- `node:sqlite` es síncrono y la API de `node:fs` de Node 22/24/26 no ofrece
  `openat` relativo a un descriptor de directorio. La protección de rutas es
  por anclaje de identidad (`dev/ino`), `O_NOFOLLOW`/`O_EXCL`, cadena de
  ancestros confiable y comparación de `fstat`/`lstat` antes y después; cubre
  sustituciones y symlinks normales, pero un proceso hostil con el mismo UID
  (o root) puede competir en ventanas estrechas o modificar la BD directamente.
  El límite de confianza es el UID/operador local y su disco; no hay sandbox
  adicional, no se admite NFS/SQLite multi-host y no se promete defensa frente
  a un operador o kernel comprometidos. Para no bloquear el event loop HTTP,
  `busy_timeout` está acotado a 250 ms: un `SQLITE_BUSY` o error de SQLite se
  traduce en `503 unavailable` fail-closed sin escritura parcial ni cola larga;
  el cliente reconcilia por `GET` o reintento exacto, sin reintentos internos.
- El HTTP es solo loopback y sin TLS/autenticación de transporte propia; no
  hay rate limiting ni API de administración. El operador debe controlar la
  sesión, el archivo de credenciales `0600` y cualquier túnel/TLS delante.
- No demuestra activación real de épocas, de #241 ni de #250, ni sustituye
  los gates de esos trabajos. Tampoco autentica personas dentro del mismo
  UID del operador, no protege frente a un proceso hostil con ese UID, y no
  está pensado para SQLite compartido por NFS ni para escritura multi-host.
- El nodo no ejecuta comandos, no lanza agentes, no lee datos de DI ni
  buzones, no contacta red externa y no modifica la configuración de `di-up`
  ni de OpenCode. Su uso actual es local y de contrato/pruebas.
- La lectura MCP por loopback no autentica criptográficamente al proceso que
  escucha en el puerto configurado: el operador debe controlar en exclusiva el
  puerto, el proceso y cualquier túnel privado, usar una credencial `reader`
  dedicada (nunca el `writer` ni una credencial compartida) y aplicar la
  validación estricta de ruta (`0700`/`0600` exactos, cadena de ancestros sin
  symlinks ni escritura de grupo/otros salvo sticky de root) solo a esa
  credencial de pin. `verified` en MCP significa respuesta validada del
  endpoint previamente confiado, no identidad del servidor, TLS, antirrollback
  ni autoridad de activación.
