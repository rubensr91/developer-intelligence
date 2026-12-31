import {expect,test} from '@playwright/test';
import {quotaOverviewDisplay} from '../src/agent-quota-overview.component';
const at='2026-12-24T12:00:00.000Z';
const base={schemaVersion:1,readOnly:true,executionAuthorized:false,capacityVerified:false,networkUsed:false,trust:'local-reported-unverified',status:'ok',checkedAt:at,total:1,omitted:0};
const pool={provider:'opencode-go',poolRef:'abcdef0123456789',observedAt:at,state:'fresh-complete',level:'checkpoint',advice:'checkpoint-before-new-work',operatorRequired:false,providerBlocked:null,nextPollAt:null,retryAt:null,pollState:null,windowCount:1,omittedWindows:0,windows:[{bucketRef:'abcdef012345',kind:'rolling',usedPercent:92,resetsAt:'2026-12-24T13:00:00.000Z',serverLimited:false}]};
test('quota projection validates status and refuses stale, malformed, extra fields or implied capacity',()=>{
 const good=quotaOverviewDisplay({...base,items:[pool]},false);expect(good.items[0].windows[0].usedPercent).toBe(92);
 expect(quotaOverviewDisplay({...base,items:[pool]},true).items).toHaveLength(0);
 const stale={...pool,state:'stale',level:'unknown',advice:'refresh-required',windows:[],omittedWindows:1};expect(quotaOverviewDisplay({...base,items:[stale]},false).items[0].windows).toHaveLength(0);
 for(const invalid of [{...pool,state:'stale'},{...pool,privateField:'fixture-private'},{...pool,windows:[{...pool.windows[0],usedPercent:105}]},{...pool,windowCount:2},{...pool,pollState:'arbitrary'}])expect(quotaOverviewDisplay({...base,items:[invalid]},false).items).toHaveLength(0);
 expect(quotaOverviewDisplay({...base,capacityVerified:true,items:[pool]},false).items).toHaveLength(0);
 expect(quotaOverviewDisplay({...base,status:'remote-disabled',total:0,omitted:0,items:[]},false).label).toBe('Cuotas locales no disponibles en acceso remoto');
});
