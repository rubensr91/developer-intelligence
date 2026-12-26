import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync,linkSync,mkdtempSync,readFileSync,rmSync,statSync,symlinkSync,unlinkSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readRelayConversationHistory,writeRelayConversationHistory,withRelayConversationHistoryWriter,type RelayConversationHistorySnapshot } from './delivery/relay-conversation-history-store';
import { projectRelayConversationHistory } from './delivery/relay-conversation-history';
import { startRelayFixture } from './delivery/relay';
const binding={schemaVersion:1,mailboxId:'MAILBOX-TEST',sessionId:'SESSION-TEST',taskId:'TASK-TEST',runId:'RUN-TEST',attempt:1,repositoryId:'101',pullRequestNumber:2,dotPrincipalId:'11',agentPrincipalId:'22'};
const now=new Date('2026-01-01T10:00:00.000Z');
function fixture(t:TestContext){
 const dir=mkdtempSync(join(tmpdir(),'di-conversations-')),root=mkdtempSync(join(tmpdir(),'di-history-project-'));
 t.after(()=>{rmSync(dir,{recursive:true,force:true});rmSync(root,{recursive:true,force:true});});
 const file=join(dir,'di-relay-conversation-history.json');
 const snapshot:RelayConversationHistorySnapshot={schemaVersion:1,kind:'relay-conversation-history-snapshot',state:'observed',checkedAt:now.toISOString(),reportedSource:'synthetic-http-fixture',history:projectRelayConversationHistory(startRelayFixture(binding),now.toISOString(),0),readOnly:true,executionAuthorized:false};
 return {dir,root,file,snapshot};
}
test('private atomic snapshot renders fixture as fixture and stale history cannot be live',t=>{
 const {dir,root,file,snapshot}=fixture(t);assert.equal(readRelayConversationHistory(null,root,now).status,'not-configured');assert.equal(readRelayConversationHistory(dir,root,now).status,'not-recorded');
 writeRelayConversationHistory(dir,root,snapshot);assert.equal(statSync(file).mode&0o777,0o600);
 const fresh=readRelayConversationHistory(dir,root,now);assert.equal(fresh.status,'fresh');assert.deepEqual(fresh.snapshot,snapshot);assert.equal(fresh.executionAuthorized,false);
 const stale=readRelayConversationHistory(dir,root,new Date(+now+180001));assert.equal(stale.status,'stale');assert.deepEqual(stale.snapshot,snapshot);
 assert.equal(readRelayConversationHistory(dir,root,new Date(+now-1)).status,'unavailable');
 writeRelayConversationHistory(dir,root,{...snapshot,state:'stopped'});const stopped=readRelayConversationHistory(dir,root,new Date(+now+180001));assert.equal(stopped.status,'stopped');assert.deepEqual(stopped.snapshot?.history,snapshot.history);
 writeRelayConversationHistory(dir,root,{...snapshot,state:'unavailable',reportedSource:null,history:null});const unavailable=readRelayConversationHistory(dir,root,now);assert.equal(unavailable.status,'unavailable');assert.equal(unavailable.snapshot?.history,null);
});
test('private reader/writer reject mutable, symlink, hardlink, malformed, duplicate and project-local input',t=>{
 const {dir,root,file,snapshot}=fixture(t);writeRelayConversationHistory(dir,root,snapshot);const bytes=readFileSync(file);
 chmodSync(file,0o644);assert.equal(readRelayConversationHistory(dir,root,now).snapshot,null);assert.throws(()=>writeRelayConversationHistory(dir,root,snapshot));chmodSync(file,0o600);
 const hard=join(dir,'hard');linkSync(file,hard);assert.equal(readRelayConversationHistory(dir,root,now).status,'unavailable');assert.throws(()=>writeRelayConversationHistory(dir,root,snapshot));unlinkSync(hard);
 const target=join(dir,'target');writeFileSync(target,bytes,{mode:0o600});unlinkSync(file);symlinkSync(target,file);
 assert.equal(readRelayConversationHistory(dir,root,now).status,'unavailable');assert.throws(()=>writeRelayConversationHistory(dir,root,snapshot));unlinkSync(file);
 writeFileSync(file,'{"schemaVersion":1,"schemaVersion":1}',{mode:0o600});assert.equal(readRelayConversationHistory(dir,root,now).status,'unavailable');
 writeFileSync(file,JSON.stringify({...snapshot,raw:'unknown'}));assert.equal(readRelayConversationHistory(dir,root,now).status,'unavailable');
 assert.equal(readRelayConversationHistory(root,root,now).status,'unavailable');assert.throws(()=>writeRelayConversationHistory(root,root,snapshot));
});
test('one writer lock, invalid snapshot rejected without replacing previous evidence',async t=>{
 const {dir,root,snapshot}=fixture(t);await withRelayConversationHistoryWriter(dir,root,async()=>{
  writeRelayConversationHistory(dir,root,snapshot);
  await assert.rejects(withRelayConversationHistoryWriter(dir,root,async()=>{}));
  assert.throws(()=>writeRelayConversationHistory(dir,root,{...snapshot,checkedAt:'wrong'}));
  assert.equal(readRelayConversationHistory(dir,root,now).status,'fresh');
 });
 await withRelayConversationHistoryWriter(dir,root,async()=>{});
});
