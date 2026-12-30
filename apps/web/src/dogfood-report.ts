const dimensions = {
  'uncached-input': ['Entrada sin caché', 'tokens'],
  'cache-read': ['Lectura de caché', 'tokens'],
  'cache-write': ['Escritura de caché', 'tokens'],
  'output-including-reasoning': ['Salida con razonamiento', 'tokens'],
  'reasoning-included-in-output': ['Razonamiento incluido en salida', 'tokens'],
  'total-tokens': ['Total sin doble conteo', 'tokens'],
  'attempt-wall': ['Duración de intentos', 'ms'],
  'estimated-cost': ['Coste estimado', 'microUSD'],
  'list-price': ['Precio de lista', 'microUSD'],
  'balance-charge': ['Cargo a saldo', 'microUSD'],
  'allowance-consumption': ['Consumo de allowance', 'microUSD'],
} as const;
const actions = { maintain: 'Mantener', adjust: 'Ajustar', disable: 'Desactivar', 'insufficient-evidence': 'Evidencia insuficiente' } as const;
type Side = { n: number; denominator: number; min: string | null; max: string | null; median: { numerator: string; denominator: '1' | '2' } | null };
export type DogfoodReport = {
  action: string;
  status: 'compared' | 'observed-only' | 'not-comparable';
  stream: string;
  strategy: string;
  suppliedPairs: number;
  comparablePairs: number;
  rows: Array<{ label: string; unit: string; baseline: Side; candidate: Side }>;
};
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v <= 32;
const integer = (v: unknown): v is string => typeof v === 'string' && /^(0|[1-9][0-9]{0,63})$/.test(v);
function side(v: unknown): Side | null {
  if (!obj(v) || !count(v.n) || !count(v.denominator) || v.n > v.denominator) return null;
  if (v.n === 0) return v.min === null && v.max === null && v.median === null
    ? { n: v.n, denominator: v.denominator, min: null, max: null, median: null } : null;
  if (!integer(v.min) || !integer(v.max) || !obj(v.median) || !integer(v.median.numerator) ||
      (v.median.denominator !== '1' && v.median.denominator !== '2')) return null;
  const denominator = BigInt(v.median.denominator), numerator = BigInt(v.median.numerator);
  if (BigInt(v.min) > BigInt(v.max) || numerator < BigInt(v.min) * denominator || numerator > BigInt(v.max) * denominator) return null;
  return { n: v.n, denominator: v.denominator, min: v.min, max: v.max,
    median: { numerator: v.median.numerator, denominator: v.median.denominator } };
}
export function parseDogfoodReport(value: unknown): DogfoodReport | null {
  if (!obj(value) || value.schemaVersion !== 1 || value.independentAcceptanceVerified !== false || value.causalInference !== false ||
      !obj(value.recommendation) || value.recommendation.basis !== 'caller-declared-unverified' || value.recommendation.executionAuthorized !== false ||
      typeof value.recommendation.action !== 'string' || !Object.hasOwn(actions, value.recommendation.action) ||
      !obj(value.comparison) || value.comparison.schemaVersion !== 1 || value.comparison.trust !== 'caller-declared-unverified' ||
      value.comparison.causalInference !== false || value.comparison.executionAuthorized !== false ||
      !obj(value.comparison.selection) || typeof value.comparison.selection.streamId !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._:#-]{0,127}$/.test(value.comparison.selection.streamId) ||
      !['context-selective', 'cache-aware', 'model-advice'].includes(String(value.comparison.selection.candidateStrategy)) ||
      !['compared', 'observed-only', 'not-comparable'].includes(String(value.comparison.status)) ||
      !count(value.comparison.suppliedPairs) || !count(value.comparison.comparablePairs) ||
      value.comparison.comparablePairs > value.comparison.suppliedPairs ||
      !Array.isArray(value.distributions) || value.distributions.length > 11) return null;
  const comparison = value.comparison;
  const status = comparison.status as DogfoodReport['status'];
  if ((status === 'compared') !== (value.distributions.length > 0) ||
      (status === 'compared' && (comparison.suppliedPairs === 0 || comparison.comparablePairs !== comparison.suppliedPairs)) ||
      (status !== 'compared' && value.recommendation.action !== 'insufficient-evidence')) return null;
  const rows: DogfoodReport['rows'] = [];
  const seen = new Set<string>();
  for (const raw of value.distributions) {
    if (!obj(raw) || typeof raw.id !== 'string' || !Object.hasOwn(dimensions, raw.id) || seen.has(raw.id)) return null;
    const [label, unit] = dimensions[raw.id as keyof typeof dimensions];
    const baseline = side(raw.baseline), candidate = side(raw.candidate);
    if (raw.unit !== unit || !baseline || !candidate ||
        baseline.denominator !== comparison.suppliedPairs || candidate.denominator !== comparison.suppliedPairs) return null;
    seen.add(raw.id);
    rows.push({ label, unit, baseline, candidate });
  }
  return { action: actions[value.recommendation.action as keyof typeof actions], status,
    stream: (comparison.selection as Record<string, string>).streamId,
    strategy: (comparison.selection as Record<string, string>).candidateStrategy,
    suppliedPairs: comparison.suppliedPairs as number, comparablePairs: comparison.comparablePairs as number, rows };
}
