# Preflight read-only de proveedor destino (#169, etapa offline)

`apps/api/src/delivery/relay-destination-preflight.ts` añade una ruta de
comprobación de solo lectura para un buzón privado de destino. Reutiliza el
adaptador GitHub App existente y el contrato del observador de historial
(`relay-conversation-history-observer.ts`); no crea un adaptador alternativo,
no lee claves fuera del PEM recibido, no consulta configuración de ejecución y
no arranca workers.

## Qué comprueba

- Identidad de GitHub App (`/app`): ID y slug configurados.
- Credencial de instalación: solicita un token limitado a un único
  `repository_ids` con permiso `pull_requests:read` (Metadata: read/none). La
  solicitud de token es el único POST; rechaza permisos más amplios.
- Repositorio, privacidad y alcance de instalación: un único repositorio privado
  con ID y `full_name` exactos, y lista de repositorios de una sola entrada.
- Identidad del principal bot de la App (ID, login y tipo `Bot`).
- PR abierta, no fusionada, en borrador y con repositorio base/head privado
  correcto; base y head deben coincidir exactamente con las refs elegidas y ser
  distintas.
- Paginación y capacidad completas: una sola página de hasta 100 comentarios,
  sin `next`; el buzón debe estar vacío para acreditar capacidad completa
  (0 usados, 100 disponibles). Cualquier comentario (incluso no válido) o una
  respuesta con más páginas falla cerrado.
- Las comprobaciones de privacidad/identidad se repiten después de leer los
  comentarios.

## Resultado y límites

La salida `relay-destination-preflight` declara `state:"observed"`, la fuente
`reportedSource` (`synthetic-http-fixture` en pruebas de transporte o
`github-provider-observation` en wire real), `readOnly:true`,
`executionAuthorized:false`, `automaticActivation:false` y
`writeCapabilityVerified:false`. La credencial usada es
`installation-read-only`; por tanto no afirma permiso de envío, no autoriza
publicar comentarios, no activa la rotación ni sustituye la verificación real
del proveedor. No expone token, IDs crudos ni mensajes.

La verificación de esta etapa es offline con fixtures de transporte sintéticos
y clave RSA de prueba: cubre identidad App/instalación/repositorio/PR, refs,
borrador, privacidad, paginación/capacidad, credenciales más amplias o
malformadas, cambio de privacidad y fallo de transporte, siempre sin POST de
mensajes. No se ha consultado GitHub real, no se han usado credenciales ni se
ha tocado runtime, claves, buzones o PRs privadas. Cualquier preflight real o
activación operativa requiere consentimiento explícito del operador y un flujo
separado con credencial de escritura; esta ruta no lo concede.
