import { expect,test } from '@playwright/test';
import { compactTaskDigest,formatBudgetLimit } from '../src/budget-display';

test('pure budget display retains exact integer microUSD precision, all monetary dimensions and original token unit',()=>{
  const examples:[number,string][]=[
    [1,'0.000001 USD'],[9,'0.000009 USD'],[999999,'0.999999 USD'],[1000000,'1 USD'],
    [1000001,'1.000001 USD'],[1234560,'1.23456 USD'],[10_000_000,'10 USD'],
    [Number.MAX_SAFE_INTEGER,'9007199254.740991 USD']
  ];
  for(const dimension of ['estimatedCost','listPrice','balanceCharge','allowanceConsumption'] as const){
    for(const [limit,formatted] of examples)expect(formatBudgetLimit(limit,dimension)).toBe(formatted);
    for(const invalid of [0,-1,1.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1])
      expect(formatBudgetLimit(invalid,dimension)).toBe('Límite desconocido');
  }
  expect(formatBudgetLimit(1000000,'totalTokens')).toBe('1000000 tokens');
  expect(formatBudgetLimit(Number.MAX_SAFE_INTEGER,'totalTokens')).toBe('9007199254740991 tokens');
});
test('pure task digest display changes only opaque presentation, preserves distinct full IDs and non-digest labels',()=>{
  const a='abcde1234567'+'0'.repeat(44)+'12345678';
  const b='abcde1234567'+'1'.repeat(44)+'12345678';
  expect(a).toHaveLength(64);expect(b).toHaveLength(64);
  expect(compactTaskDigest(a)).toBe('abcde1234567…12345678');
  // The shortened strings can collide, proving they are never identity keys.
  expect(compactTaskDigest(a)).toBe(compactTaskDigest(b));expect(a).not.toBe(b);
  expect(compactTaskDigest('TASK-DEMO')).toBe('TASK-DEMO');
});
