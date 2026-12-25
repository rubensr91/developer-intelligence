# Mi perfil / CV (#90)

La pestaña **Mi perfil / CV** permite importar un PDF con texto o introducir datos manualmente. PDF.js (versión fijada 6.5.438, Apache-2.0) se carga de forma diferida, con el worker y licencia servidos desde el origen de la propia instalación; no CDN ni modelo. El archivo (máximo 5 MiB, 20 páginas, 100 000 caracteres extraídos, 15 s) se procesa en un Web Worker dedicado, sin renderizarlo ni seguir enlaces, anotaciones, scripts o adjuntos. No hay OCR, DOCX ni PDFs cifrados: usar entrada manual cuando no se pueda leer el texto. El timeout termina el worker, pero el navegador no ofrece una cuota dura de memoria por worker; por ello no se debe importar un documento no confiable si no es necesario.

La extracción es una propuesta de menciones de la taxonomía existente (#6), roles y formación de vocabulario cerrado, y años de experiencia solo si una expresión explícita no es ambigua. No deduce conocimientos, nivel, empresa, fechas, títulos completados, certificaciones verificadas ni experiencia a partir de ausencia. **Corrige el borrador y confirma**; sin confirmación no hay perfil activo. El editor permite marcar una habilidad como declarada, desconocida o una carencia explícitamente confirmada. La proyección versionada solo incluye IDs de habilidades, roles/formación y años de experiencia declarados; no nombre, datos de contacto, originales, dirección, empresa, texto libre ni metadatos de archivo.

El perfil confirmado existe en memoria de la sesión del navegador y se pierde al recargar/cerrar. Se puede reemplazar o borrar sin afectar los otros módulos. No se guarda automáticamente ni se transmite a bolsas de empleo, modelos, MCP, Obsidian, telemetría ni almacenamiento de navegador. La configuración de `SKILLS_PROFILE_PATH` sigue funcionando de forma independiente; el nuevo contrato tiene una proyección compatible de habilidades declaradas. El matching y plan de aprendizaje se integrarán en #91–93.

## Guardado opcional local POSIX

Para persistir exclusivamente una proyección ya confirmada, preparar un directorio dedicado de propietario único, fuera del repositorio:

```bash
mkdir -p "$HOME/.local/share/di-private-cv"
chmod 700 "$HOME/.local/share/di-private-cv"
export DI_CV_PROFILE_DIR="$HOME/.local/share/di-private-cv"
```

Requiere modo local monousuario autenticado (`DI_AUTH_MODE=single-user`, contraseña aleatoria según [security.md](security.md), sin `DI_HTTPS_ORIGIN`). Reiniciar API; autenticar en el navegador; seleccionar «Guardar perfil confirmado». El navegador envía solo la proyección mínima al servidor local por una ruta autenticada, POST exacto same-origin JSON ≤4096 bytes con confirmación y CAS de revisión. No se aceptan rutas, nombres de archivo ni campos adicionales en el body. `GET /api/profile` responde no-store. Si el directorio falta, es enlace simbólico, está dentro/encima del repo o es accesible por otros usuarios, el almacén no está disponible. Archivo fijo `cv-profile.json`, propietario, modo 0600, sin enlaces ni hardlinks; reemplazo atómico en la misma carpeta. El guardado exige POSIX, no se habilita en Windows; en ese caso se puede usar memoria. Una sola instancia/UID local de confianza; no es un almacén multiusuario ni una barrera contra otro proceso del mismo UID.

«Cargar para revisar» carga un borrador, no lo activa. Eliminar guardado requiere una confirmación aparte y revisión exacta. La eliminación de la sesión no elimina automáticamente el guardado y viceversa. Si una respuesta se pierde, reconsultar el estado antes de repetir. No se guardan originales, ni se promete borrado físico de copias del sistema de archivos. No subir este directorio a Git.

Pruebas: proyección cerrada y compatible con el analizador, datos faltantes, límites, privacidad, modo y symlink, ruta HTTP autenticada y revisión; E2E genera PDFs sintéticos en memoria, revisa edición, confirmación y ausencia de egress. No se usa un CV real.

## Matching explicable (#91)

Con perfil confirmado en memoria, activa «Personalizar con perfil confirmado» en ofertas. La comparación local analiza solo menciones reconocidas de la sección de requisitos publicada, nunca el título. Distingue coincidencias, carencias explícitamente confirmadas y no declaradas; sin datos no evalúa. El orden permite priorizar coincidencias o reducir carencias confirmadas, con filas sin evidencia al final y orden estable. No es probabilidad de contratación. Ubicación/modalidad/elegibilidad solo se comparan contra filtros elegidos y campos publicados; experiencia/idioma quedan sin evaluar si no hay contrato estructurado. El CV no cambia las peticiones de ofertas ni se envía al proveedor. Se conserva el estado parcial y el orden original si se desactiva.

## Plan de aprendizaje desde ofertas seleccionadas (#92)

La vista de ofertas incluye un plan local cuando hay perfil confirmado. Deduplica por URL e identidad, muestra el denominador de ofertas con requisitos y separa tres estados: carencia que confirmaste, habilidad por revisar porque no consta y habilidad declarada (mantenimiento). Una oferta sin requisitos no implica ausencia de demanda. Agrupación tecnológica solo indica proximidad sugerida, no aptitud. Se puede editar un objetivo de aprendizaje; dentro de cada estado se prioriza el objetivo observado, la frecuencia y luego proximidad; nunca se inventa demanda si el objetivo no aparece. Cada competencia tiene ejercicio concreto y hasta tres enlaces de evidencia de ofertas autorizadas. Cobertura parcial explícita, sin exportaciones automáticas a MCP/Obsidian ni envío de CV. El Skill Gap Analyzer legado sigue disponible para perfil local configurado mediante #6.

## Espacio profesional integrado (#93)

En «Mi perfil / CV», revisa/importa y confirma la proyección; se abre al lado (o debajo en móvil) la misma vista de ofertas con compatibilidad activada, filtros de ubicación, fuente, modalidad y elegibilidad, y ejercicios basados en la muestra. «Ver ofertas y aprendizaje» mueve el foco a resultados con teclado. Se puede desactivar la personalización conservando filtros y plan local, editar/reconfirmar o borrar la sesión y volver al estado inicial. Sin perfil confirmado, esta pantalla no consulta ofertas; los demás módulos siguen funcionando independientemente. El enlace al radar no lleva datos privados. Los estados de fuentes ausentes/parciales se muestran como tales, no como una valoración negativa del CV. Los tests E2E incluyen capturas sintéticas desktop/móvil y axe, sin usar ningún CV real.

## Cobertura de evidencia (#139)

La cobertura de la consulta y la evidencia del CV son denominadores diferentes. En la muestra filtrada y deduplicada por URL/identidad se muestran las ofertas únicas, el subconjunto con elegibilidad remota explícita desde España (independiente del país publicado), las que contienen texto de requisitos y las que contienen habilidades reconocidas. Cada oferta única se atribuye de forma estable a una fuente; la cobertura de proveedor previa a filtros conserva sus recuentos separados. No reconocer una restricción de candidatos no implica incompatibilidad. El plan usa exactamente la misma deduplicación y su denominador sigue siendo las ofertas con requisitos, nunca las ofertas totales. Distingue muestra vacía, descubrimiento sin requisitos y requisitos sin habilidades reconocidas, sin atribuirlos a carencias del CV. No analiza títulos ni descripciones completas como requisitos.

## AI Engineering y taxonomía v2 (#140)

Se añaden cuatro competencias distintas: orquestación multiagente, ingeniería de prompts, evaluación de modelos y optimización de tokens/coste de IA, con alias explícitos ES/EN. El rol editable AI Engineering puede declararse en CV o preferencias locales. No se convierte una mención a un IDE, proveedor o IA genérica en experiencia. La detección sigue siendo heurística de menciones, con exclusión conservadora de algunas negaciones explícitas de estas cuatro capacidades; no interpreta todas las negaciones, seniority ni cualificación. El borrador exige confirmación; una nueva habilidad ausente queda desconocida, nunca carencia automática. Los perfiles de contrato v1 conservan los IDs existentes y siguen siendo válidos, sin migración; un cliente anterior a taxonomía v2 no conoce los IDs nuevos. Los ejercicios son offline, con fixtures, evaluación simulada y presupuesto ficticio. No se infiere demanda de títulos ni se consume un modelo real.
