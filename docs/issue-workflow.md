# Ciclo de vida de issues

La persona responsable es el propietario del repositorio (Rubén en DI), incluso cuando la ejecución la lleva un agente. Las etiquetas permiten filtrar [las issues](https://github.com/rubensr91/developer-intelligence/issues) por cuatro dimensiones:

| Dimensión | Etiquetas |
| --- | --- |
| Estado (una) | `status: backlog`, `status: in progress`, `status: review`, `status: validation`, `status: blocked`, `status: done`, `status: closed` |
| Prioridad (una) | `priority: P0` crítica; P1 alta; P2 normal; P3 baja; `priority: triage` sin decidir |
| Tipo | `bug`, `enhancement`, `documentation`, `question`, `epic`, `spike`, `validation`, `maintenance`, `type: triage` |
| Área | `area: agents`, `relay`, `efficiency`, `context`, `operations`, `security`, `jobs`, `learning`, `ui`, `triage` (todas con prefijo `area: `) |

## Qué cambia automáticamente

- Alta sin estado: backlog. Se añade el propietario sin quitar colaboradores existentes. Los datos no decididos se marcan como triage; un título o texto externo no puede elevar la prioridad.
- Antes de editar, el agente reserva la issue mediante comentario y etiqueta `status: in progress`. Cualquier persona que lleve la tarea actualiza los bloqueos; la automatización conserva un bloqueo explícito hasta que el propietario cambie su estado.
- PR draft de una rama del repositorio y autor colaborador: in progress; PR lista: review; merge con issue aún abierta: validation, no done. Si hay varias PR vinculadas, una lista para revisión prevalece sobre un draft. Una PR cerrada sin merge no se considera entrega.
- Issue cerrada como completada: done; otro motivo, desconocido o duplicado: closed. Reabierta: backlog si no tiene otro estado abierto válido. El script **no abre, cierra ni fusiona issues/PR**.
- Una etiqueta de estado o prioridad nueva seleccionada por el propietario reemplaza las otras de esa categoría; se conservan etiquetas no gestionadas. Las áreas son múltiples. Se migra el antiguo `in progress`.

Usa `(#123)` al final del título de la PR para su issue primaria, o una única línea independiente `Refs #123` (también Closes/Fixes/Resolves). Sin vínculo inequívoco no se cambia el estado de ninguna issue. No uses Closes/Fixes si queda validación real pendiente.

## Operación

`Issue lifecycle` escucha eventos de issues y PR hacia develop, se inicializa al fusionar cambios del workflow y reconcilia metadata abierta diariamente. También admite ejecución manual (`issue_number` opcional). La reconciliación crea etiquetas gestionadas y actualiza sus colores/descripciones sin modificar las etiquetas predeterminadas. No presupone haber medido tokens, completado pruebas o ejecutado agentes físicos.

El workflow con escritura lee únicamente metadatos de GitHub, checkout **solo** de develop (código confiable), no de ramas de PR; token efímero con permisos de issues, lectura de contenidos y PR. Sin credenciales persistidas, sin modelo, sin shell remoto ni ejecución de instrucciones de títulos. No se admiten forks ni referencias cruzadas. Los datos de issue/PR nunca se interpolan en comandos. Las consultas están acotadas; conflictos de cambios concurrentes se abstienen/reconcilian en el siguiente evento o pasada diaria.

Referencias: [GitHub: seguridad de pull_request_target](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target), [API de etiquetas](https://docs.github.com/en/rest/issues/labels).
