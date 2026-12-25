# Fuentes públicas de empleo (issue #95)

Developer Intelligence es un lector local configurable; ninguna fuente pública nueva se activa por defecto. Los adaptadores siguientes son candidatos autorizables, con pruebas exclusivamente sintéticas. **Todavía no se ha ejecutado un piloto de datos reales**: la cobertura de mercado, formato vivo y disponibilidad quedan pendientes de comprobar tras aprobación de las fuentes y sus términos por el operador. La consulta del catálogo y documentación oficial no equivale a descargar ofertas.

## Selección y condiciones (revisadas el 25/12/2026)

| Fuente | Endpoint/ámbito | Permisos, coste y frecuencia | Campos y limitaciones |
| --- | --- | --- | --- |
| [Tecnoempleo RSS](https://www.tecnoempleo.com/ofertas-empleo-rss.php?lang=es) | Feeds oficiales por provincia (España), empleo TIC de perfiles variados. Sevilla, Madrid, Barcelona, Málaga, Valencia. | La documentación permite usar las URL en lectores RSS y páginas de contenidos. No exige credencial de candidato para estas URL públicas; no publica cuota ni licencia general de redistribución en la página RSS. Solo lectura local, enlace original, sin republicar ni descargar páginas de ofertas. Cooldown conservador 6 h por feed, incluso ante error. | RSS título y enlace; categoría país explícita si aparece, no se presupone que una oferta esté ubicada en la provincia del filtro. Sin descripción/PII; sin inferir modalidad, salario, habilidades. Estructura viva aún no validada. |
| [Remotive API](https://remotive.com/remote-jobs/api), [documentación](https://github.com/remotive-com/remote-jobs-api) | GET /api/remote-jobs?category=software-dev&limit=100, remoto global (incluye restricciones de candidatos). No es un censo europeo de empleos presenciales. | API pública sin credencial/precio indicado, distinta del producto privado de pago. Atribución y enlace directo a Remotive obligatorios; no enviar estos anuncios a otros portales ni condicionar su consulta a recoger correos/registros. Los anuncios públicos tienen 24 h de retraso. Documentación recomienda hasta 4 consultas/día; bloquea frecuencia excesiva (>2/min). Cooldown mínimo 6 h por proceso, incluso ante fallo. | ID, título, enlace Remotive, modalidad remota propia del catálogo, ubicación exigida al candidato. No confundirla con país de la vacante. Sin salario libre, descripción ni requisitos inferidos; no se consulta al empleador, ni se solicita empleo. |
| [Lever Postings API](https://github.com/lever/postings-api) | Tableros por organización autorizada, global/UE; demo EU no es mercado real. | Mantiene selección separada y paginación limitada (3×100). Operador debe verificar autorización de cada tablero. | Campos publicados según contrato #5; sin país deducido de región del servidor. |
| [InfoJobs](https://developer.infojobs.net/legal/legal/terms-of-use.xhtml) | Candidato estudiado para ampliar España. | No se incorpora: restricciones de uso/agregación y necesidad de verificar acuerdo y credenciales. | Sin scraping ni integración no autorizada. |
| [EURES](https://eures.europa.eu/) y otros agregadores/ATS | Posibles opciones para aumentar cobertura UE directa. | Pendientes de confirmar API/feed público y condiciones de reutilización. No se conectan. | No se afirma que exista cobertura real o licencia para ellos. |

Tecnoempleo y Remotive son fuentes independientes; Empléate y otros canales que sindican Tecnoempleo no se contabilizan como fuentes independientes. Consultar condiciones vigentes antes de habilitar.

## Activación (solo tras aprobación local)

IDs permitidos: `tecnoempleo-sevilla`, `tecnoempleo-madrid`, `tecnoempleo-barcelona`, `tecnoempleo-malaga`, `tecnoempleo-valencia`, `remotive-software`. El servidor fija cada URL oficial, no acepta URL ni parámetros de usuario. Para probar con fuentes elegidas:

```bash
JOBS_PUBLIC_SOURCES=tecnoempleo-sevilla,tecnoempleo-madrid,remotive-software pnpm dev:api
```

Alternativamente, `jobSources` en la configuración privada versión 1 es una lista de IDs; vacío o `JOBS_PUBLIC_SOURCES=none` deshabilita. La selección de Lever sigue siendo independiente. No habilitar varias instancias que repitan consultas; cooldown en memoria no sobrevive al reinicio ni coordina procesos. No reiniciar para saltarse cuotas. Sin configuración de fuentes de ofertas, `/api/jobs` devuelve `not-configured` sin llamadas.

Las fuentes públicas hacen un GET acotado por consulta, sin redirecciones, 8 s, máximo 3 MiB y 100 registros por feed/respuesta; Remotive usa el límite oficial, RSS no ofrece paginación documentada. No se sigue enlaces ni se interpretan DTD/entidades XML. El servicio conserva en RAM resultados y errores de estas fuentes durante 6 h, no persiste ofertas de estos proveedores en PostgreSQL, y muestra hora real de cada observación. Deduplicación exacta por URL canónica e identidad de fuente; sin deduplicar por simple similitud de título.

## Dashboard y filtros

La cobertura muestra fuente, alcance declarado, fecha de consulta, disponibilidad y número de registros observados antes de filtros. No confundir tope de lectura o estado parcial con volumen del mercado. La procedencia y enlace oficial aparecen en cada oferta. `country=ES` / `region=EU` se aplican solo al país publicado. Si falta, usar selector de fuente para consultar el feed provincial, sin atribuir país a cada registro. `eligibleFrom=ES` es un filtro independiente y conservador: requiere remoto y una restricción publicada reconocida exactamente (Worldwide, Spain/España, EU/European Union). Una etiqueta ambigua como Europe o un listado complejo permanece visible sin convertirlo en certeza. El UI permite combinar filtros; no confundir país y elegibilidad. Ausencias no son incompatibilidad.

No se envía CV, perfil, preferencias, ni query del usuario a los proveedores. Los filtros y análisis operan localmente sobre los metadatos frescos. Las dos fuentes nuevas pueden carecer de requisitos explícitos; el análisis de skills debe conservar denominador de ofertas con requisitos, no inferir por título.

## Verificación y piloto pendiente

Pruebas offline con GET inyectado, RSS y JSON inventados: selección inválida, respuesta malformada, DTD, enlace incorrecto, tamaño, duplicación, cuota, fallos parciales y enfriamiento, filtro de elegibilidad y país. E2E mockea todas las rutas. CI no debe contactar portales. La futura validación real en una instancia privada requiere aprobación explícita de fuentes, condiciones, cadencia y cualquier credencial/coste; informar únicamente recuentos/cobertura agregados. Si un feed no responde o su contrato no coincide, deshabilitarlo hasta corregir con evidencia oficial.

### Cobertura de requisitos (#139)

Los adaptadores actualmente publicados de Tecnoempleo RSS y Remotive son de descubrimiento: no extraen el campo `requirements`. Aunque produzcan numerosas ofertas, no pueden fundamentar un plan de habilidades por sí solos. El piloto #133 debe medir por separado ofertas únicas, elegibilidad remota explícita desde España, ofertas con requisitos y ofertas con habilidades reconocidas. Un tablero empresarial autorizado con un bloque explícito de requisitos puede aportar evidencia; no se debe convertir una descripción HTML general en un conjunto de requisitos, ni descargar anuncios reales sin autorización. La UI muestra los recuentos del proveedor antes de filtros y, por separado, los datos de evidencia de la muestra después de filtros y deduplicación.
