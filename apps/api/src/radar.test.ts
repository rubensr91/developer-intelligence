import {test} from 'node:test';
import assert from 'node:assert/strict';
import {normalizeReleases,collectRadar,sources} from './radar';
test('validates, deduplicates and ignores drafts',()=>{
 const release={draft:false,prerelease:false,html_url:'https://github.com/angular/angular/releases/tag/v1',published_at:'2026-01-01T00:00:00Z',tag_name:'v1'};
 assert.equal(normalizeReleases('angular/angular',[release,release,{...release,draft:true},{...release,html_url:'https://example.com'}]).length,1);
});
test('reports partial failures without inventing releases',async()=>{
 const fake:typeof fetch=async input=>new Response('[]',{status:String(input).includes('angular/angular')?503:200});
 const result=await collectRadar(fake);
 assert.equal(result.status,'partial');assert.deepEqual(result.failedSources,[sources[0]]);assert.deepEqual(result.items,[]);
});
test('reports total failure',async()=>{const result=await collectRadar(async()=>{throw Error('offline')});assert.equal(result.status,'unavailable');});
