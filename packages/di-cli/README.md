# DI CLI

Base local de Developer Intelligence, sin dependencias de ejecución y sin LLM.
Incluye `di help`, `di version`, `di paths` y la opción final `--json`.
Los códigos de salida son 0 (correcto), 2 (uso no admitido) y 1 (fallo local).
La salida JSON tiene schemaVersion 1; los errores salen por stderr y no
reflejan argumentos desconocidos. No busca configuración privada ni crea
estado. `paths` muestra una ubicación propuesta nativa para CLI, no la
ubicación verificada de los servicios DI existentes.

No se publica en el registro ni se instala globalmente de forma automática.
Para probar un paquete local desde el repositorio:

```bash
npm --prefix packages/di-cli test
npm --prefix packages/di-cli run test:pack
```

La segunda prueba empaqueta con npm e instala únicamente en una carpeta
temporal, sin dependencias, red ni scripts de instalación. Comprueba los
shims POSIX/Windows y elimina sólo su propia carpeta al terminar. Las
siguientes entregas conectarán actualización, diagnóstico y análisis a
los servicios existentes, sin duplicarlos.
