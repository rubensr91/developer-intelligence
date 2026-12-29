# Preflight read-only de proveedor destino (#169, etapa offline)

`apps/api/src/delivery/relay-destination-preflight.ts` añade una ruta de
comprobación de solo lectura para un buzón privado de destino. Reutiliza el
adaptador GitHub App existente y el contrato del observador de historial
(`relay-conversation-history-observer.ts`); no crea un adaptador alternativo,
no lee claves fuera del PEM recibido, no consulta configuración de ejecución y
no arranca workers.

## Qué comprueba

- Identidad de GitHub App (`/app`): ID y slug configurados.
- Token de instalación frente a alcance de la instalación: solicita un token de
  instalación acotado a un único `repository_ids` y permiso
  `pull_requests:read` (Metadata: read/none); la solicitud de token es el único
  POST y se rechazan tokens emitidos con permisos mayores. El permiso
  subyacente de la instalación en GitHub puede ser más amplio: esta ruta no lo
  amplía, no certifica que la instalación carezca de escritura y no usa esa
  capacidad. El preflight read-only no requiere credencial de escritura.
- Repositorio, privacidad y alcance de instalación: un único repositorio privado
  con ID y `full_name` exactos, y lista de repositorios de una sola entrada.
- Decodificación estricta de respuestas JSON: UTF-8 válido, frontera HTTP
  exacta de 512 KiB y compatibilidad con JSON previo para campos ignorados
  (incluidas claves únicas `constructor`, `prototype` o `__proto__` sin mutar
  prototipos), rechazando claves duplicadas (incluidas claves escapadas) y
  respuestas ambiguas. Una clave de permiso duplicada contradictoria falla
  cerrada antes de comprobar identidad o permisos y nunca publica.
- Identidad del principal bot de la App (ID, login y tipo `Bot`).
- PR abierta, no fusionada, en borrador y con repositorio base/head privado
  correcto; base y head deben coincidir exactamente con las refs elegidas y ser
  distintas.
- Paginación y capacidad completas: GET de comentarios con estado HTTP 200
  exacto; se rechazan respuestas 206 o con `Content-Range`, y cualquier `Link`
  malformado o ambiguo. En comentarios se parsea de forma conservadora (rel
  entre comillas o token, mayúsculas, múltiples valores) y cualquier `Link`
  válido presente bloquea como paginación ambigua, sin interpretarlo como
  página completa. Una sola página de hasta 100 comentarios; el buzón debe
  estar vacío para acreditar capacidad completa (0 usados, 100 disponibles).
  Cualquier comentario (incluso no válido) falla cerrado.
- Tras leer los comentarios se revalidan el repositorio raíz (ID,
  privacidad/visibilidad y `full_name`) y la PR (número, abierta, no fusionada,
  borrador, refs base/head exactas y repositorios base/head privados). La
  identidad App/bot y la lista de repositorios de instalación se comprueban al
  obtener la credencial; en lecturas posteriores con credencial en memoria
  acotada a su caducidad no se vuelven a pedir, pero sí se repite la
  revalidación de buzón/PR indicada.

## Resultado y límites

La salida `relay-destination-preflight` declara `state:"observed"`, la fuente
`reportedSource` (`synthetic-http-fixture` en pruebas de transporte o
`github-provider-observation` en wire real), `readOnly:true`,
`executionAuthorized:false`, `automaticActivation:false` y
`writeCapabilityVerified:false`. La credencial usada es
`installation-read-only`; por tanto no afirma permiso de envío, no autoriza
publicar comentarios, no activa la rotación ni sustituye la verificación real
del proveedor. No expone token, IDs crudos ni mensajes.

La verificación de esta etapa es offline con fixtures HTTP de transporte
sintéticos y clave RSA de prueba: cubre la frontera HTTP (estado 200 exacto de
comentarios, rango parcial, `Link` malformado/ambiguo y paginación), identidad
App/instalación/repositorio/PR, refs, borrador, privacidad, capacidad,
credenciales más amplias o malformadas, claves de permiso duplicadas
contradictorias en JSON HTTP sintético, cambio de privacidad y fallo de
transporte, siempre sin POST de mensajes. No se ha consultado GitHub real, no
se han usado credenciales ni se ha tocado runtime, claves, buzones o PRs
privadas. Cualquier preflight real o activación operativa requiere
consentimiento explícito del operador en un flujo separado; el preflight
read-only no exige credencial de escritura ni concede activación automática.
