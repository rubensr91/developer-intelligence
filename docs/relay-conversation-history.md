# Histórico de comunicación del relay (#160–161)

La proyección **solo consume un ledger de mensajes previamente validado**. El observador opt-in, snapshot privado y endpoint HTTP local son capas separadas. La decisión local explícita de qué historial se puede leer es imprescindible; no se afirma conexión activa. No se entrega ningún mensaje al agente, ni se solicita inferencia.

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

Los tests son fixtures inventadas sin contenido del buzón privado ni PC. El visor principal consume el snapshot autorizado; sin directorio configurado muestra un estado no configurado, nunca ejemplos como comunicaciones reales.

## Snapshot local (corte igualmente aislado)

`relay-conversation-history-store.ts` prevé el fichero fijo `di-relay-conversation-history.json` en un directorio dedicado y explícito fuera del proyecto, propietario local y sin permisos de grupo/otros. Solo archivos regulares privados de hasta 256 KiB, sin symlink/hardlink, JSON estricto (sin claves duplicadas), escritura atómica con fsync y lock exclusivo de escritor. No contiene rutas/credenciales. El lector devuelve not-configured, not-recorded, unavailable, stopped, fresh o stale (180 segundos); una observación pasada válida puede verse como historia claramente obsoleta. Una parada limpia puede conservar el último historial verificado, claramente marcado como stopped; una observación invalidada/unavailable no trae contenido previo. No se afirma que la red siga conectada.

La envoltura distingue `reportedSource` github-provider-observation vs synthetic-http-fixture como declaración del observador local, no como prueba de autenticidad obtenida por el lector. El adaptador real aún debe verificar identidad/privacidad/alcance y elegir el origen correcto; fixtures nunca se presentan como reales. Habilitar observador y API requiere opt-in local. Los tests del almacenamiento usan únicamente directorios temporales y fixtures nuevas, ningún buzón.

## Observador GitHub de solo lectura (módulo y CLI aislados)

`relay-conversation-history-observer.ts` usa únicamente el origen fijo y wire ya existente; emite token instalación limitado a un solo ID de repositorio y permiso `pull_requests:read` (la única solicitud POST es autenticación, no escritura de comentarios), comprueba App/identidad bot, repositorio privado, PR abierta y borrador, base/head exactos elegidos explícitamente y revalida el buzón después de leer una página de hasta 100 comentarios. [Permisos de lectura de comentarios](https://docs.github.com/en/rest/issues/comments#list-issue-comments), [token de instalación y alcance](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app). Rechaza token con alcance superior, paginación incompleta, cambio de privacidad, duplicados por principal vinculado; omite comentarios no admitidos y correlaciones inválidas. Solo el adaptador diferencia evidencia de wire real y fixture, nunca certifica ejecución. No expone la credencial.

CLI local independiente; también disponible mediante `pnpm relay:history`:

```bash
cd apps/api
node --import tsx src/relay-conversation-history-cli.ts --help
# Solo tras aprobación local y configuración de directorio privado dedicado:
node --import tsx src/relay-conversation-history-cli.ts \
  --config /ruta/privada/canonica/relay.json \
  --history-dir /ruta/privada/canonica/historico \
  --base-ref relay/base-elegida --head-ref relay/head-elegida --execute
```

Por defecto el CLI explicitamente activado consulta una vez. `--watch` añade máximo 120 comprobaciones (intervalo normal 60 s, reintentos temporales máximo tres, backoff con límite); Ctrl+C solicita parada sin publicación de mensajes. Una parada limpia conserva el último snapshot marcado stopped, un fallo de verificación lo invalida sin datos. El PEM solo se lee en proceso CLI, no backend/UI; no se imprimen textos o credenciales por consola. Los tests usan wire sintético y clave generada de prueba, sin red ni credenciales reales. La API y UI están integradas, desactivadas por defecto; no iniciar observación real sin selección explícita del operador.

## Endpoint aislado para integrar en el centro de agentes

`RelayConversationHistoryModule.register(env)` declara un único GET `/api/agents/relay-history` con el guard existente de autoridad/loopback/autenticación, no-store y sin acciones o selector de archivo por query. Registrado en AppModule; navegador solo consulta ese GET. Selección explícita `DI_RELAY_HISTORY_DIR` (sin configuración → not-configured); modo local o single-user local, un origen HTTPS configurado deshabilita el historial. No realiza I/O de red, no lee App/PEM ni toca otras aplicaciones. Devuelve `schemaVersion,checkedAt,status,snapshot,readOnly:true,executionAuthorized:false`; `checkedAt` de raíz es hora de consulta HTTP y el del snapshot es la última observación. En fixture mostrar siempre origen synthetic-http-fixture, jamás actividad real. En stopped/stale se puede mostrar historial anterior explícitamente no actual; unavailable/not-recorded/not-configured no muestran mensajes. Tests por HTTP loopback con guard, cross-site, POST y credenciales sintéticas de prueba.

## Activación en release supervisado

El supervisor admite opcionalmente `--history-dir PATH` y `--agent-registry-dir PATH`, directorios canónicos dedicados de propietario local, privados, distintos y fuera del checkout, del estado y diagnósticos. Solo los pasa al entorno del API propio. No pasa credenciales OpenCode/GitHub, no inicia observadores y no activa control de agentes. Un supervisor previamente iniciado no puede incorporar flags sin parada controlada e inicio explícito por el operador. Los observadores se ejecutan por separado y la UI indica fuente, caducidad y correlación; solo lectura.
