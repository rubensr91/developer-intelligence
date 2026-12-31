import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync,mkdtempSync,existsSync,rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runCli,parseArgs,stateLocation } from '../lib/cli.mjs';
const bin=fileURLToPath(new URL('../bin/di.mjs',import.meta.url));
const version=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
const cli=(...args)=>spawnSync(process.execPath,[bin,...args],{encoding:'utf8',timeout:5000});
test('portable entrypoint reports its own package version; JSON is versioned and deterministic',()=>{
  assert.equal(cli('--version').stdout.trim(),version);
  const r=cli('version','--json');assert.equal(r.status,0);assert.equal(r.stderr,'');
  assert.deepEqual(JSON.parse(r.stdout),{schemaVersion:1,command:'version',ok:true,result:{name:'Developer Intelligence CLI',version},executionAuthorized:false,modelCalls:0});
  assert.equal(cli('--help').status,0);assert.match(cli().stdout,/di \[help\|version\|paths\|status\|quota\|metrics\|agents list\|project info\|project map\]/);
  assert.equal(JSON.parse(cli('help','--json').stdout).result.commands.length,9);
});
test('strict bounded arguments do not echo user input, errors are controllable',async()=>{
  for(const args of [['--json','version'],['version','--json','--json'],['unknown'],['--version','extra'],['paths','--execute'],['project'],['project','info','--execute'],['project','search','--json'],['project','map','--execute'],['secret-looking-argument','--json']]){
    const r=cli(...args);assert.equal(r.status,2);assert.equal(r.stdout,'');assert.doesNotMatch(r.stderr,/secret-looking-argument/);
  }
  assert.equal(JSON.parse(cli('not-a-command','--json').stderr).error.code,2);
  assert.throws(()=>parseArgs(['x'.repeat(81)]));assert.equal((await runCli(['version'],'invalid')).code,1);
});
test('native private state location proposals are lexical, reject relative paths and UNC',()=>{
  assert.equal(stateLocation('linux',{XDG_STATE_HOME:'/home/u/state'},'/home/u').stateDirectory,'/home/u/state/developer-intelligence/cli');
  assert.equal(stateLocation('linux',{XDG_STATE_HOME:'relative'},'/home/u').stateDirectory,'/home/u/.local/state/developer-intelligence/cli');
  assert.equal(stateLocation('darwin',{},'/Users/u').stateDirectory,'/Users/u/Library/Application Support/developer-intelligence/cli');
  assert.equal(stateLocation('win32',{LOCALAPPDATA:'C:\\Users\\u\\AppData\\Local'},'C:\\Users\\u').stateDirectory,'C:\\Users\\u\\AppData\\Local\\developer-intelligence\\cli');
  assert.equal(stateLocation('win32',{LOCALAPPDATA:'\\\\server\\share'},'C:\\Users\\u').source,'home');
  assert.equal(stateLocation('win32',{},'\\\\server\\share').stateDirectory,null);
  assert.equal(stateLocation('other',{},'/home/u').stateDirectory,null);
  const root=mkdtempSync(join(tmpdir(),'di-cli-path-'));try{
    const p=stateLocation('linux',{XDG_STATE_HOME:root},'/unknown');assert.equal(p.privateVerified,false);assert.equal(p.configured,false);assert.equal(existsSync(p.stateDirectory),false);
  }finally{rmSync(root,{recursive:true,force:true});}
});
