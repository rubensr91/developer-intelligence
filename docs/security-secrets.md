# Escaneo de secretos y respuesta a hallazgos (#19)

## Gates de CI

Se conservan dos comprobaciones complementarias:

1. `pnpm check:secrets` revisa el árbol de trabajo (archivos versionados y no ignorados). El detector local usa reglas heurísticas para formatos de credencial frecuentes y asignaciones literales; permite placeholders reconocidos en los ejemplos.
2. En PRs, CI obtiene el historial completo y recorre **todos los commits alcanzables desde el SHA del head de la PR que no son alcanzables desde el SHA de su base** (`base..head`), no solo el diff final. El árbol de merge evaluado por CI también pasa el primer gate. En pushes a develop, se usa el rango `before..head`. Para la creación de una rama (before todo ceros), se revisan todos los ancestros del head. Un rango vacío es válido; una referencia inexistente o un checkout superficial es un error, nunca un éxito sin inspeccionar el rango.

El segundo gate analiza el contenido **completo** de cada blob de texto añadido o modificado, incluso si luego se elimina y aunque su ruta esté ignorada o tenga una extensión de binario. En merges se compara con cada padre para recoger resoluciones del merge y commits de las ramas. Se deduplican blobs por ID; la localización indica una aparición en el rango, no necesariamente la primera introducción de un secreto. Se leen objetos Git sin checkout de commits históricos ni seguimiento de symlinks. Para los symlinks versionados solo se examina el texto del destino, no el archivo apuntado.

Además de las reglas locales, CI aplica el detector mantenido [Gitleaks](https://github.com/gitleaks/gitleaks) v8.30.1 (CLI MIT; no requiere credenciales ni licencia de la acción comercial). Se evalúa su modo `stdin` en cada blob, usando reglas predeterminadas de esa versión y sin allowlists del repositorio ni comentarios `gitleaks:allow`. Elegir `stdin` mantiene un único recorrido Git controlado por el script y permite comprobar todos los postimages y los fallos de Git explícitamente. No se delega la selección del rango al detector. Se fija la [release oficial](https://github.com/gitleaks/gitleaks/releases/tag/v8.30.1) y SHA-256 del archivo Linux x64; se verifica antes de extraerlo/ejecutarlo. El detector se ejecuta offline una vez descargado. No se guardan informes, artefactos, payloads, fragmentos ni salida del detector; solo se usa el estado de salida con redacción al 100 %. Cualquier fallo de ejecución, versión incorrecta o timeout bloquea CI.

## Uso local

```bash
pnpm check:secrets
# SHA completos existentes en un clon con historial completo:
node .github/scripts/check-secrets.mjs --range "$(git rev-parse develop)" "$(git rev-parse HEAD)"
# Opcional: ejecutar con la versión verificada del detector adicional:
node .github/scripts/check-secrets.mjs --range "$(git rev-parse develop)" "$(git rev-parse HEAD)" --gitleaks /ruta/local/gitleaks
node --test .github/scripts/check-secrets.test.mjs
# Incluye prueba de integración real con Gitleaks:
GITLEAKS_BIN=/ruta/local/gitleaks node --test .github/scripts/check-secrets.test.mjs
```

Salida 0: escaneo completado sin hallazgos; 1: hallazgo; 2: error de escaneo o configuración. La comprobación de rango local sin `--gitleaks` solo usa las reglas heurísticas (la CI exige la herramienta mantenida). Las pruebas usan repositorios efímeros y credenciales sintéticas de formato, sin contactar servicios ni validar credenciales reales.

## Redacción y límites

La salida contiene contadores, nombre de regla fijo, commit/blob cuando corresponda, identificador hash de ruta, número de línea para reglas heurísticas, y estado final. No muestra la ruta literal, porque puede incluir un secreto o caracteres de control; tampoco el contenido del blob ni mensajes de error externos. Los IDs de ruta son los primeros 16 caracteres del SHA-256 de la ruta relativa UTF-8. En un checkout privado, identifica la ruta comparando los IDs calculados sobre rutas del árbol con `git ls-tree`/ `git ls-files`; usa el commit y blob para el análisis local en un editor seguro. No compartas la salida de herramientas que muestren el contenido de un objeto Git ni pegues hallazgos en PRs, issues o canales.

No es una garantía de ausencia de secretos: ambos escaneos omiten blobs de más de 2 MB, binarios (NUL), codificaciones no UTF-8 y objetos que no son archivos del repositorio (p. ej. submódulos). No se descomprimen archivos, no se analizan Git LFS remotos ni datos en commits fuera del rango. El modo stdin no facilita rutas a Gitleaks, por lo que las reglas que dependen de nombres de archivo pueden tener cobertura reducida. Se escanea el contenido de archivos, no mensajes, nombres/identidades de commits ni nombres de rutas como fuente de credenciales. Los elementos omitidos se cuentan para visibilidad; una política de repositorio que necesite binarios, archivos grandes o formatos adicionales requiere un gate específico. Protege la rama y revisa cambios del propio escáner, del CI y de la pinning del detector: un cambio malicioso en el gate no se puede detectar con el gate por sí solo.

## Si aparece un secreto real

1. Detén la publicación y limita el acceso a la fuente afectada. No imprimas, copies, envíes ni pruebes la credencial.
2. Avisa al propietario/administrador autorizado por un canal privado y **revoca o rota** la credencial en su proveedor. Sustituye la configuración afectada por variables de entorno/gestores de secretos, no por otro valor literal.
3. Verifica los sistemas dependientes y revisa los accesos del periodo de exposición. La eliminación del último commit no invalida una credencial ya expuesta.
4. Si el secreto está en historial, acuerda con el propietario la limpieza de la historia y coordinación con todos los clones/PRs; no hagas force-push unilateral ni asumas que los objetos remotos quedan borrados. Valida nuevamente el rango y los mecanismos de despliegue. Cualquier excepción o falso positivo debe ser revisado con explicación, sin guardar el valor detectado.
