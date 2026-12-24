# Piloto privado de Lever (#20)

## Alcance y autorización

El 24 de diciembre de 2026 el operador autorizó explícitamente probar el **tablero de demostración oficial `leverdemo`**, únicamente para la integración técnica en una instalación temporal privada. La [documentación oficial de Lever Postings API](https://github.com/lever/postings-api#get-a-list-of-job-postings) publica ejemplos GET de este mismo tablero en global y EU. Esta prueba no autoriza otros sitios, la redistribución de contenidos ni el tratamiento de datos de una empresa real. No se habilita ninguna fuente por defecto.

Ejecución manual sobre el código de `develop` en `85ed8e1d4bdf0f8d24a73fc81890d089fa7767bd`, con pnpm 10.28.0 (instalación congelada), Node.js 24.24.0 y API Nest compilada. Instancia de prueba aislada en loopback, modo local, `pool: null`, sin credenciales, base de datos, perfil, radar ni proveedores IA. Se usó el controlador real `GET /api/jobs`, con una función de transporte que permitió exclusivamente los GET HTTPS del adaptador al tablero demo seleccionado, observó los estados y comparó los campos de origen y respuesta temporalmente en memoria. El cuerpo no se registró ni se guardó; este informe contiene solo resultados agregados. No hubo solicitudes a páginas de detalle, candidaturas ni llamadas POST. No se dejó la instancia en ejecución.

## Observaciones

| Intento (UTC) | Región del host oficial | Resultado desde la API local |
| --- | --- | --- |
| 2026-12-24 22:30:12 | Global | HTTP 200, `unavailable`, 1 fuente fallida, 0 elementos; un GET agotó el timeout existente de 8 segundos. No se puede atribuir ese timeout al proveedor o al camino de red de la instalación. |
| 2026-12-24 22:30:34 | EU | HTTP 200, `ok`, 0 fuentes fallidas; 3 GET de 100 elementos con respuesta HTTP 200 cada uno. |

El intento EU transfirió 1 435 382 bytes de cuerpo JSON (494 979, 454 804 y 485 599 bytes por página), dentro de los límites existentes (1 MiB por página y 3 MiB por fuente). Se alcanzó el tope de 3 páginas y 300 elementos, por lo que **no se sabe si había más elementos**. No es una medición de todas las ofertas ni del mercado. Los 300 elementos recibidos se normalizaron y resultaron en 300 identidades y 300 enlaces únicos, sin discrepancias del identificador de fuente.

| Campo | Presentes válidos en respuesta normalizada | Ausentes | Discrepancias con campos publicados |
| --- | ---: | ---: | ---: |
| Enlace original HTTPS del host y ruta del tablero demo de la región EU, sin query/hash | 300 | 0 | 0 |
| País (campo de país publicado en forma de código de 2 letras) | 197 | 103 | 0 |
| Modalidad de trabajo declarada (remoto, híbrido o presencial) | 0 | 300 | 0 |
| Salario estructurado válido (moneda, intervalo y extremos conocidos) | 0 | 300 | 0 |
| Requisitos de secciones explícitas autorizadas por el adaptador | 45 | 255 | 0 |

No se observaron campos adicionales en la salida ni identificadores normalizados sin correspondencia con el origen en memoria. La región EU identifica el host de Lever y **no** el país del puesto. No se dedujeron país, modalidad, salario ni requisitos de otras partes de la oferta. La ausencia de salario/modalidad en la respuesta normalizada no implica que la demo o un tablero real nunca los publique. Los casos con valores presentes o no válidos siguen cubiertos por pruebas sintéticas; este piloto real no valida dichos valores presentes para esos dos campos.

Consultas sucesivas al mismo controlador con filtros de la API local (sin nuevos GET a Lever gracias a la caché temporal):

| Consulta | HTTP | Elementos | Coincide con los campos publicados |
| --- | ---: | ---: | --- |
| País ES | 200 | 0 | Sí |
| Región de país EU | 200 | 9 | Sí |
| Remoto | 200 | 0 | Sí |
| Híbrido | 200 | 0 | Sí |
| Límite 1 | 200 | 1 | Sí |
| Modalidad `unspecified` (inválida) | 400 | — | Rechazada |

Los dos intentos observaron `Cache-Control: no-store` y ausencia de campos de persistencia. El proceso de prueba y su memoria se cerraron. No se almacenaron ofertas en archivos ni PostgreSQL; la persistencia PostgreSQL se mantiene probada con fixtures sintéticas del CI, no con la demo. No se verificó la instalación del operador ni el funcionamiento de un tablero de producción. Esta evidencia acredita conectividad y normalización de una fuente de demostración aprobada en EU, no disponibilidad universal ni licencia de datos.

## Repetición manual

Con un tablero previamente autorizado, usar una instalación del repositorio en loopback privada, sin modelos ni perfil y con `RADAR_SOURCES=none` y `JOBS_LEVER_SOURCES` configurado explícitamente solo para ese tablero y región. Para repetir el piloto de ejemplo documentado:

```bash
pnpm install --frozen-lockfile
pnpm --filter @di/api build
# Solo tablero demo aprobado y sin base de datos persistente; en shell aislada:
env -u DATABASE_URL -u TEST_DATABASE_URL -u DI_CONFIG_PATH -u SKILLS_PROFILE_PATH -u DI_AUTH_PASSWORD -u DI_HTTPS_ORIGIN DI_AUTH_MODE=local RADAR_SOURCES=none JOBS_LEVER_SOURCES=leverdemo@eu node apps/api/dist/main.js
```

Consultar `/api/jobs` localmente, procesando la respuesta solo en memoria para emitir estados y conteos (sin imprimir el JSON con ofertas); comprobar host/ruta, campos explícitos, omisiones, filtros y límites. No habilitar otros sitios sin autorización propia; detener el proceso al terminar. Mantener el ejercicio manual: CI no depende de la disponibilidad de Lever y no realiza llamadas externas a sus ofertas.
