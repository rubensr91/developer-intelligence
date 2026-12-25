import { catalogFixture } from './catalog-fixtures';
import type { GitRevisionV1 } from './contracts';
import { deliveryDigest, policySnapshot, sealPlan } from './snapshots';

// Synthetic fixture policy: actual runner/fixture and environment evidence
// will be bound independently in the FE/BE harness. No real test result.
export function qualityFixture(profile: 'frontend'|'backend',base:GitRevisionV1) {
  const f=catalogFixture(profile);
  const gates=f.policy.gates.map(g=>{
    const slots=g.slotIds.map(id=>({id,criterionIds:[...g.criterionIds],caseIds:['CASE-01','CASE-02']}));
    return {...structuredClone(g),verification:{
      environmentDigest:deliveryDigest('evidence',{fixtureEnvironment:profile}),
      fixtureDigest:deliveryDigest('evidence',{fixtureProfile:profile}),
      inventoryDigest:deliveryDigest('evidence',{slots}),slots,
    }};
  });
  const policy={...f.policy,revision:2,gates:structuredClone(gates)};
  const bundle=sealPlan(f.spec,policy,{...f.preimage,base:{...base},gates:structuredClone(gates),
    policy:{...f.preimage.policy,revision:2,digest:policySnapshot(policy).digest}});
  return {...f,bundle,policy};
}
