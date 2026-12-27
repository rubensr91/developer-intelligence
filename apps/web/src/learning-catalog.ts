export interface LearningModule { readonly id: string; readonly title: string; readonly exercise: string; readonly resource: string; }
export const LEARNING_CATALOG_VERSION = 1;
// Initial resource candidates; link/content verification is pending (#232).
export const LEARNING_MODULES: readonly LearningModule[] = [
  {
    "id": "planning",
    "title": "Planificación y razonamiento",
    "exercise": "Diseña un plan de cinco pasos y replantea los pendientes tras un fallo simulado.",
    "resource": "https://langchain-ai.github.io/langgraph/"
  },
  {
    "id": "durability",
    "title": "Ejecución persistente",
    "exercise": "Persiste un checkpoint y recupera una tarea interrumpida.",
    "resource": "https://docs.temporal.io/"
  },
  {
    "id": "multi-agent",
    "title": "Arquitectura multiagente",
    "exercise": "Define contratos tipados para investigador, ejecutor y revisor.",
    "resource": "https://a2a-protocol.org/"
  },
  {
    "id": "mcp",
    "title": "MCP y herramientas dinámicas",
    "exercise": "Registra una herramienta con esquema y permisos explícitos.",
    "resource": "https://modelcontextprotocol.io/"
  },
  {
    "id": "human",
    "title": "Supervisión humana",
    "exercise": "Diseña una aprobación antes de una acción irreversible.",
    "resource": "https://docs.temporal.io/"
  },
  {
    "id": "sandbox",
    "title": "Sandboxing",
    "exercise": "Define límites de CPU, memoria y red para un ejercicio aislado.",
    "resource": "https://gvisor.dev/"
  },
  {
    "id": "security",
    "title": "Seguridad de agentes",
    "exercise": "Identifica instrucciones no confiables en resultados de herramientas.",
    "resource": "https://genai.owasp.org/"
  },
  {
    "id": "debugging",
    "title": "Autocorrección",
    "exercise": "Diseña un bucle de reparación con pruebas y máximo de reintentos.",
    "resource": "https://docs.python.org/3/library/traceback.html"
  },
  {
    "id": "finops",
    "title": "FinOps",
    "exercise": "Calcula un presupuesto por tarea y define un límite de ejecución.",
    "resource": "https://opentelemetry.io/"
  },
  {
    "id": "evaluation",
    "title": "Evaluación y observabilidad",
    "exercise": "Compara una trayectoria de acciones con una referencia esperada.",
    "resource": "https://www.promptfoo.dev/"
  },
  {
    "id": "computer-use",
    "title": "Computer Use",
    "exercise": "Automatiza una página de prueba local con selectores accesibles.",
    "resource": "https://playwright.dev/"
  },
  {
    "id": "memory",
    "title": "Memoria avanzada",
    "exercise": "Resume contexto y comprueba qué requisitos se pierden.",
    "resource": "https://docs.langchain.com/"
  }
];
export function parseLearningProgress(raw: string | null): string[] {
  try { const value: unknown = JSON.parse(raw ?? '[]'); if (!Array.isArray(value)) return []; return LEARNING_MODULES.filter(m => value.includes(m.id)).map(m => m.id); } catch { return []; }
}
