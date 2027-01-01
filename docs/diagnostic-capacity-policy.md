# Capacidad de diagnóstico: candidato versionado (no operativo)

Issue #169. El objetivo es que un PC no se quede sin respuestas justo antes de
que el operador lo necesite. El aumento de capacidad requiere una migración
de extremo a extremo, no cambiar un máximo del buzón de forma aislada.

## Corte 1: codec offline

La política actual sigue siendo exactamente 200 comentarios, 100 reservas,
16 KiB de diario y reserva preventiva de 20. El cálculo de #392 contempla
los ancestros dentro de ese presupuesto. No se toca el transport, guard,
worker, concesiones, diario real ni la autorización del piloto.

El perfil candidato fijo `comments-1000-posts-500-v1` propone 1000 comentarios,
500 posts por época, hasta 8 épocas previas de 500 reservas cada una y
4000 IDs históricos más 500 actuales. No es una opción de configuración:
`schemaVersion:3`, `mode:offline-capacity-journal` y los máximos están
codificados exclusivamente en el codec offline. Los lectores operativos
actuales no aceptan esta versión. No implica ocho rotaciones operativas.

Se conserva el orden exacto y el par ID/digest de cada reserva, sin
truncar, resumir, Bloom filters ni descartes. Los dos arrays lógicos se
serializan como bloques contiguos de 128 entradas (sólo el último puede
ser menor). Se rechazan duplicados globales, incluyendo entre histórico
y actual, y un número de peticiones superior al contador de posts.
El JSON canónico del perfil usa orden fijo de propiedades, escalares
ASCII restringidos, y comparación byte a byte tras decodificar. No
acepta formatos históricos ni tolera campos extra, claves duplicadas,
UTF-8 inválido, bloques irregulares o reordenamientos de propiedades.
Los límites generales de profundidad 16, nodos 20 000 y 256 elementos
por contenedor no cambian. Sólo el lector del candidato amplía su
envolvente de bytes hasta 768 KiB. No cambia el parser genérico de entrega.

Fixture máxima: 4500 reservas de ID de 63 caracteres y digest de 64,
670 911 bytes canónicos, frente a 786 432 bytes de techo (115 521 margen).
4000 ancestros son 32 bloques; 500 peticiones son cuatro.
Una medición local Node 24.24.0 de la fixture en memoria registró 21 ms de
codificación y 39 ms de decodificación (una ejecución, no promesa de
rendimiento). No se midieron tokens ni coste de inferencia; cero red,
llamadas a modelo o escrituras de estado. La prueba verifica exactamente
los 4500 pares y el tamaño, no sólo que la serialización no lance error.

## Dependencias que aún impiden aumentar el límite efectivo

| Capa | Límite/contrato actual | Siguiente requisito |
|---|---|---|
| GitHub/transport | 200 comentarios; 100 por página; 512 KiB por respuesta | Demostrar lectura completa hasta 10 páginas, verificación de identidad, recuento y orden ante ediciones, páginas incompletas y rate limit. Sin enviar mensajes de prueba a los PCs. |
| Recepción y correlación | 256 registros; arrays genéricos 256 y 20 000 nodos | Representación específica de relay o almacenamiento acotado, sin ampliar todos los contratos de entrega. Verificar replay y rechazo de duplicados a escala. |
| Inbox/snapshot/history | 1 MiB e inventario 200 | Verificar bytes y decodificación de inbox/histórico máximo, incluyendo respuestas amplias y mensajes omitidos. Evitar duplicar datos entre lectores. |
| Escritor/guard/activación | 16 KiB, 100 posts/ancestros; lectura privada genérica 32 KiB | Introducir lector privado específico de nueva versión, comprobación identidad/permisos, reserva durable, rechazo de downgrade/rollback y capacidad calculada; preservar V1/V2. |
| Registro rotación | 32 registros; 64 KiB por registro y 256 KiB total | Separar evidencia sellada de contenido vivo; almacenar bloques/artefactos ligados por digest sin copiar cada diario completo en múltiples eventos. Probar cadena, pin independiente, caída y restauración conjunta. |
| Arranque/doctor | Guard y puntero limitados a contrato anterior | Compatibilidad y abstención explícita ante formato nuevo hasta acreditar transferencia, revocación y parada gestionada. |
| Piloto #250 | Su umbral y reservas actuales | Separar cuota física de autorización de ejecución. No ampliar umbral sólo porque un codec soporte más bytes. |

La activación final debe ser una transición explícita vinculada a release,
buzón e identidad, preservando todos los datos y sin force, vaciado ni
apertura de nuevos permisos. Un fallo conserva la política anterior o
bloquea el escritor; nunca elimina silenciosamente ancestros, repite
un POST incierto ni produce inferencia no autorizada. El codec no se
conecta al runtime en este corte; tampoco prueba que existan 1000
comentarios utilizables ni que puedan hacerse ocho rotaciones.
