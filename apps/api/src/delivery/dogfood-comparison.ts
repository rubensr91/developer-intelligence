import { PairedComparisonInputV1Schema, pairedComparison, type PairedComparisonInputV1 } from './paired-comparison';
import { canonicalDeliveryJson, decodeDeliveryJson } from './snapshots';

type Arm = PairedComparisonInputV1['pairs'][number]['baseline'];
type Dimension = PairedComparisonInputV1['selection']['dimensions'][number];

function distribution(arms: Arm[], dimension: Dimension) {
  const accepted = arms.filter(arm => arm.acceptance.outcome === 'accepted');
  const values = accepted.map(arm => arm.attempts.reduce((sum, attempt) => {
    const measurement = attempt.measurements.find(item => item.id === dimension.id)!;
    return sum + BigInt(measurement.observedLower!);
  }, 0n)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const middle = Math.floor(values.length / 2);
  const median = !values.length ? null : values.length % 2
    ? { numerator: values[middle].toString(), denominator: '1' }
    : { numerator: (values[middle - 1] + values[middle]).toString(), denominator: '2' };
  return { n: values.length, denominator: arms.length, min: values[0]?.toString() ?? null,
    max: values.at(-1)?.toString() ?? null, median };
}

export function dogfoodComparison(input: unknown) {
  const parsed = PairedComparisonInputV1Schema.parse(decodeDeliveryJson(Buffer.from(canonicalDeliveryJson(input), 'utf8')));
  const comparison = pairedComparison(parsed);
  const distributions = comparison.status === 'compared' ? parsed.selection.dimensions.map(dimension => ({
    ...dimension,
    baseline: distribution(parsed.pairs.map(pair => pair.baseline), dimension),
    candidate: distribution(parsed.pairs.map(pair => pair.candidate), dimension),
  })) : [];
  const baseAccepted = comparison.baseline?.acceptedTaskObservations;
  const candidateAccepted = comparison.candidate?.acceptedTaskObservations;
  const decisionDimensions = comparison.dimensions.filter(d => d.id === 'attempt-wall' ||
    ['estimated-cost', 'list-price', 'balance-charge', 'allowance-consumption'].includes(d.id));
  let action: 'maintain' | 'adjust' | 'disable' | 'insufficient-evidence' = 'insufficient-evidence';
  if (comparison.status === 'compared' && baseAccepted !== null && baseAccepted !== undefined &&
      candidateAccepted !== null && candidateAccepted !== undefined) {
    if (parsed.pairs.some(pair => pair.baseline.acceptance.outcome === 'accepted' && pair.candidate.acceptance.outcome !== 'accepted'))
      action = 'disable';
    else if (baseAccepted > 0 && candidateAccepted > 0 && decisionDimensions.some(d => d.id === 'attempt-wall') &&
      decisionDimensions.some(d => d.id !== 'attempt-wall') &&
      decisionDimensions.every(d => d.perAcceptedTaskDelta !== null)) {
      action = decisionDimensions.some(d => BigInt(d.perAcceptedTaskDelta!.numerator) > 0n) ? 'adjust' : 'maintain';
    }
  }
  return { schemaVersion: 1 as const, comparison, distributions,
    recommendation: { action, basis: 'caller-declared-unverified' as const, executionAuthorized: false as const },
    independentAcceptanceVerified: false as const, causalInference: false as const };
}
