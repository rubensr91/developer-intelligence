# Dashboard: sistema visual v1 (#96)
Dirección: producto de trabajo contemporáneo, sobrio y legible. No se
cambian contratos Angular/API, proveedores ni autenticación.

- Shell a pantalla completa con sidebar desktop persistente y navegación
  por anclas accesibles; en móvil, navegación en rejilla, sin menú oculto.
  Deep links y historial preservados, enlace de salto y foco visible.
- Tokens semánticos CSS en `dashboard-theme.ts`: canvas/sidebar/panel/
  raised/field, text/muted/subtle, line/control-border, accent/focus,
  success/warning; escala de radios y sombreado. Un acento violeta y
  estados semánticos. Oscuro por defecto, claro opcional, persistencia
  local solo del tema (clave `di.theme.v1`); sin recursos externos
  obligatorios ni información profesional en localStorage.
- `panel-ui.ts`: controles, botones, filtros, estados, listas/tarjetas
  compartidos; las tres aplicaciones conservan filtros y endpoints
  separados. Ofertas en tarjetas de lectura rápida con metadatos de
  fuente, país/modalidad/salario y requisitos solo si publicados.
- Vista de resumen: conteos derivados de las consultas ya realizadas
  (no nuevas llamadas HTTP). Resultados actuales, no mercado global;
  0 solo en consulta válida sin resultados, — ante falta de datos.
  Habilidades por revisar solo con evidencia de requisitos reconocidos;
  parcial se indica, no se confunde con éxito completo. No se muestran
  métricas inexistentes. Mi perfil/CV aparece planificado, no funcional.
- Jerarquía y dimensiones: 320 px en móvil, tablet, desktop; tamaños
  fluidos, min-width:0, envoltura, focus, contraste en ambos temas;
  estilo reducido de movimiento. Sin nueva dependencia.
- QA: Playwright con API interceptada, conteos/filtros, errores, 401/
  403/429, enlaces seguros, teclado, responsive, axe WCAG AA y
  pruebas de estado/persistencia del tema. Capturas full-page de
  desktop/tablet/móvil con mismos datos ficticios antes/después;
  adicional claro. No se usa un screenshot del candidato como
  referencia aprobada. Las capturas son de revisión, no prueba de
  certificación de accesibilidad ni autorización de despliegue.

Para iniciar localmente seguir README. Ejecutar `pnpm --filter @di/web test:e2e`.
CI conserva solo las capturas del test visual con datos sintéticos
como artifact de Node 24 (14 días); no logs/traces privados ni
capturas de una instancia real.

## Evidencia visual
Antes: [CI 51772541023, capturas sintéticas](https://github.com/rubensr91/developer-intelligence/actions/runs/51772541023),
artifact `dashboard-synthetic-b5b6b0d689c5fb072d8ee4976e300068d88853ef`.
Capturas desktop/tablet/mobile de la interfaz anterior verificadas
en CI. La captura desktop muestra el contenedor oscuro aislado, botones
y bloques con jerarquía uniforme; el rediseño evita ese contenedor,
reorganiza navegación y hace visibles los resultados actuales.
Después: [CI 51772929902](https://github.com/rubensr91/developer-intelligence/actions/runs/51772929902), artifact `dashboard-synthetic-0642d00df41423d77de08dd8308dfba058e67ccd`. Capturas desktop/tablet/mobile y tema claro revisadas manualmente; CI 33 E2E verde en las tres versiones y [PR #109](https://github.com/rubensr91/developer-intelligence/pull/109) fusionada. Las capturas son de revisión, no baselines aprobados.
