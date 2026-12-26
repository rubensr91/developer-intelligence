# Contrato de proyección histórica del relay (#160, primer corte)

Esta parte **solo proyecta un ledger de mensajes previamente validado**, sin red, GitHub App, fichero de configuración, API ni frontend. Se prepara en worktree independiente mientras se coordina el alcance con el agente local; no pretende ser una conexión activa. Las tres fases posteriores (obtener evidencia real de proveedor, snapshot privado opt-in y endpoint HTTP guardado) necesitan integración separada y una decisión local explícita de qué historial se puede leer. No se entrega ningún mensaje al agente, ni se solicita inferencia.

## Forma de datos para el visor

`RelayConversationHistory` contiene:

- `schemaVersion:1`, `source:"validated-history-projection"`, `checkedAt` (UTC ISO), `ignored` (número de comentarios no admitidos por la fase de transporte), `historyLimit:100`.
- `readOnly:true`, `providerIdentityVerified:false`, `executionAuthorized:false`. Este módulo no certifica el estado del proveedor, la conexión ni ejecución.
- `entries`: máximo 100, ordenada por timestamp de creación del proveedor, con ID de protocolo (no ID de comentario) único, `protocolVersion` 1/2, `direction` dot-to-agent/agent-to-dot, `sentAt`, `providerAt`, `expiresAt`, `freshness` within-ttl/expired. Un mensaje within-ttl significa que su TTL no venció en la observación: no acredita lectura por el agente.
- `acknowledgedBy` y `answeredBy` (ID de mensaje o null), calculadas de correlaciones válidas del ledger, no de texto.
- `payload.kind` distingue heartbeat, status, question, response, ack, error, diagnostic-request, diagnostic-result, diagnostic-status. Las preguntas/respuestas incluyen `text` (texto permitido o null), `textOmitted` (si se oculta por riesgo) y la respuesta tiene `replyTo`. ACK y respuestas diagnósticas también llevan `replyTo`. El estado y el error son códigos cerrados.
- Los resultados/avisos diagnósticos incluyen `expectedServices` (servicios esperados por el operador en esa observación) y `diagnostics` con `observedAt`, compatibilidad de Node, SHA/limpieza del checkout, estado del lockfile, lista acotada de dependencias con problemas, `health` (api/web/proxy) y `services` para cada proceso (status del registro, SHA de release, stage y ready/null). Un registro histórico no demuestra proceso activo.

No incluye credenciales, PEM, configuración, rutas, IDs de proveedor, binding interno, logs, recuento de líneas ni texto del reporte. Para texto V1 se vuelve a aplicar validación y se omite de forma conservadora cualquier patrón de alto riesgo (tokens, contraseñas asignadas, rutas personales, formatos de clave, direcciones o controles), sin asegurar que es posible identificar todos los secretos de un texto arbitrario. El consumidor debe renderizar por interpolación de texto, nunca HTML o instrucciones. Los mensajes no son fuente de autoridad.

## Reconciliación y vigencia

Se valida identidad/binding/correlación en el adaptador de origen; este módulo vuelve a reproducir las reglas deterministas de `relay.ts` al momento histórico autenticado y comprueba digest de cada registro. Rechaza duplicados, orden alterado, binding distinto, referencias inválidas, demasiados registros y timestamps futuros. Los mensajes expirados se conservan solo como observaciones históricas, no se reintroducen en la bandeja activa. La proyección es estricta para que un futuro adaptador HTTP pueda validar forma/correlación antes de mostrarla; por sí sola no acredita autenticidad del dato privado de origen.

Los tests son fixtures inventadas sin contenido del buzón privado ni PC. El visor principal #161 podrá consumir un contrato de snapshot autorizado derivado de esta forma; hasta implementar observador/API, debe mostrar un estado no configurado, no ejemplos como si fueran comunicaciones reales.

## Snapshot local (corte igualmente aislado)

`relay-conversation-history-store.ts` prevé el fichero fijo `di-relay-conversation-history.json` en un directorio dedicado y explícito fuera del proyecto, propietario local y sin permisos de grupo/otros. Solo archivos regulares privados de hasta 256 KiB, sin symlink/hardlink, JSON estricto (sin claves duplicadas), escritura atómica con fsync y lock exclusivo de escritor. No contiene rutas/credenciales. El lector devuelve not-configured, not-recorded, unavailable, stopped, fresh o stale (180 segundos); una observación pasada válida puede verse como historia claramente obsoleta. Una parada limpia puede conservar el último historial verificado, claramente marcado como stopped; una observación invalidada/unavailable no trae contenido previo. No se afirma que la red siga conectada.

La envoltura distingue `reportedSource` github-provider-observation vs synthetic-http-fixture como declaración del observador local, no como prueba de autenticidad obtenida por el lector. El adaptador real aún debe verificar identidad/privacidad/alcance y elegir el origen correcto; fixtures nunca se presentan como reales. Instalar o habilitar observador y API queda pendiente de coordinación/opt-in. Los tests del almacenamiento usan únicamente directorios temporales y fixtures nuevas, ningún buzón.
