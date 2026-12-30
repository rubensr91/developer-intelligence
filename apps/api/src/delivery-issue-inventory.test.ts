import assert from 'node:assert/strict';
import test from 'node:test';
import { projectIssueInventory } from './delivery/issue-inventory';

const now=Date.parse('2026-03-01T10:00:00.000Z');
const fixture=()=>({schemaVersion:1,repositoryId:'1234',repository:'REPO-DI',base:{algorithm:'sha1',hash:'a'.repeat(40)},
  operatorId:'12',observedAt:new Date(now).toISOString(),transport:'fixture',issuePagesComplete:true,pullRequestPagesComplete:true,
  issues:[{number:1,createdAt:new Date(now-1000).toISOString(),state:'open',labels:['enhancement','status: backlog','priority: P1'],assigneeIds:['12']},
    {number:2,createdAt:new Date(now-1000).toISOString(),state:'closed',labels:['bug','status: done','priority: P0'],assigneeIds:['12']}],
  pullRequests:[{number:3,state:'open',linkedIssue:1,sameRepository:true,baseMatches:true}]});

test('positive link evidence does not confer ownership, completion or execution',()=>{
  const out=projectIssueInventory(fixture(),now);
  assert.equal(out.plannerInput.coverage,'partial');
  assert.equal(out.plannerInput.issues[0]?.branch,'open-pr');
  assert.equal(out.plannerInput.issues[0]?.ownership,'unknown');
  assert.equal(out.plannerInput.issues[0]?.assignee,'operator');
  assert.equal(out.plannerInput.issues[0]?.priority,'P1');
  assert.equal(out.plannerInput.issues[1]?.acceptance,'unknown');
  assert.equal(out.preview.occupiedSlots,null);
  assert.ok(out.preview.decisions.every(d=>d.reason==='inventory-incomplete'));
  assert.equal(out.executionAuthorized,false);assert.equal(out.modelCalls,0);
});
test('foreign, closed, unmatched or stale PRs never establish negative branch evidence',()=>{
  for(const delta of [{sameRepository:false},{baseMatches:false},{state:'closed'},{linkedIssue:null}]){
    const data=fixture();Object.assign(data.pullRequests[0]!,delta);
    assert.equal(projectIssueInventory(data,now).plannerInput.issues[0]?.branch,'unknown');
  }
  const stale=projectIssueInventory(fixture(),now+120001);assert.equal(stale.plannerInput.coverage,'unavailable');
  assert.equal(stale.plannerInput.issues[0]?.branch,'unknown');
  assert.equal(projectIssueInventory(fixture(),now-1).fresh,false);
});
test('conflicting labels and multiple assignees abstain; closed not acceptance',()=>{
  const data=fixture();data.issues[0]!.labels.push('epic','status: review','priority: P0');data.issues[0]!.assigneeIds.push('13');
  const row=projectIssueInventory(data,now).plannerInput.issues[0]!;
  assert.equal(row.kind,'unknown');assert.equal(row.status,'unknown');assert.equal(row.priority,'unknown');assert.equal(row.assignee,'unknown');
});
test('reject excess, duplicates, arbitrary labels and raw untrusted fields',()=>{
  for(const data of [{...fixture(),issuePagesComplete:'yes'},{...fixture(),issues:[fixture().issues[0],fixture().issues[0]]},
    {...fixture(),issues:Array.from({length:129},(_,i)=>({...fixture().issues[0],number:i+1}))},
    {...fixture(),issues:[{...fixture().issues[0],body:'untrusted'}]},
    {...fixture(),issues:[{...fixture().issues[0],labels:['arbitrary']}]},
    {...fixture(),pullRequests:[{...fixture().pullRequests[0],head:'untrusted'}]}]){
    assert.throws(()=>projectIssueInventory(data,now),/Invalid issue inventory observation/);
  }
});
