# Nodo local de pins SQLite por instalación (#169)

`apps/api/src/delivery/pin-node.ts` implementa un nodo local de pins con SQLite
(`node:sqlite`, sin dependencias nuevas) y una CLI de operador
(`apps/api/src/pin-node-cli.ts`). Es una pieza **local y aislada**: no se conecta
a `di-up`, MCP, relay, buzones ni a la API de DI, y no arranca solo. Su única
superficie HTTP es loopback y reducida a lectura y CAS del pin propio.

## Estado, instalación y rutas privadas

La instalación se resuelve por entorno del usuario, nunca por rutas fijas de
otra máquina ni del repositorio:

- Si `XDG_STATE_HOME` está definido y es absoluto: `$XDG_STATE_HOME/di-pin-node`.
- Si no, con `HOME` absoluto: `$HOME/.local/state/di-pin-node`.

El directorio de estado debe ser privado `0700` y propiedad del operador; la
base `pin-node.sqlite3` se crea regular `0600` sin enlaces. Un directorio
público, un symlink o permisos más amplios bloquean la apertura. El operador
puede indicar otro directorio absoluto con `--state-dir`; se aplican las mismas
comprobaciones. `umask 077` es recomendable en la sesión del operador. No
copiar la BD a Git, logs, chat, backups compartidos ni servicios no confiables.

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

`revoke` marca la instalación como revocada en la BD y añade auditoría; no hay
API remota de revocación. La revocación se comprueba en cada petición HTTP, por
lo que una petición posterior con esa credencial recibe `403 revoked` y no lee
ni modifica el pin:

```bash
pnpm --silent pin:node revoke --id INST-FICTICIA-B
```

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
  `{selectionDigest, sequence, head}` con rol `reader` o `writer`.
- `POST /v1/installations/:id/pin/cas`: actualización CAS del pin propio, solo
  rol `writer`.

La identidad y el rol se derivan de la credencial. Un ID ajeno, aunque exista,
devuelve `403` sin exponer datos; credencial ausente/inválida devuelve `401`;
una instalación revocada devuelve `403 revoked`. No hay rutas de terminal,
shell, ejecución, datos de DI ni buzones: el resto responde `404`, y los
cuerpos y errores son JSON acotado sin trazas, rutas ni credenciales.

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
  `applied:false, idempotent:true` y el mismo pin, sin volver a escribir.
- Una transición aceptada actualiza el pin y añade una fila a la auditoría
  append-only (`enroll`, `revoke`, `pin.cas`) en la misma transacción SQLite.
- Ante una respuesta incierta, reconciliar leyendo el pin propio con `GET` o
  reintentando exactamente la misma petición; no se inventa un rollback.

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
Las pruebas de `apps/api/src/delivery-pin-node.test.ts` levantan un servidor
loopback efímero con fixtures temporales y cubren alta/revocación por rol,
dos instalaciones, ACL cruzada, CAS concurrente, conflictos, idempotencia,
persistencia tras reinicio, reconciliación por lectura y rechazo de entradas
inválidas/no autenticadas.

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
- No demuestra activación real de épocas, de #241 ni de #250, ni sustituye
  los gates de esos trabajos. Tampoco autentica personas dentro del mismo
  UID del operador, no protege frente a un proceso hostil con ese UID, y no
  está pensado para SQLite compartido por NFS ni para escritura multi-host.
- El nodo no ejecuta comandos, no lanza agentes, no lee datos de DI ni
  buzones, no contacta red externa y no modifica la configuración de `di-up`
  ni de OpenCode. Su uso actual es local y de contrato/pruebas.
