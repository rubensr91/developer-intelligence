import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { classifyCiPaths, contextCompatibilityTests, quotaCompatibilityTests, validQuotaPathChange, validCliPathChange, validApplicationPathChange, applicationCompatibilityTargets, requiresCliCompatibility, selectCiProfile } from './di-ci-profile.mjs';

const scope = '.github/di-change-scope.json';
const base = '1'.repeat(40), candidate = '2'.repeat(40);
const fixture = { event: 'pull_request', runtime: '22.22.3', sameRepo: 'true', base, candidate,
  readPaths: () => [scope, 'apps/web/src/app.component.ts'] };

test('ordinary PR only: primary and every push are full, including unknown runtimes', () => {
  assert.equal(selectCiProfile(fixture), 'compatibility');
  assert.equal(selectCiProfile({ ...fixture, runtime: '24.24.0' }), 'compatibility');
  for (const extra of [{ event: 'push' }, { runtime: '26.15.1' }, { runtime: '27.0.0' }, { sameRepo: 'false' }, { sameRepo: undefined }, { base: 'HEAD' }, { candidate: '' }]) {
    assert.equal(selectCiProfile({ ...fixture, ...extra, readPaths: () => { throw new Error('must not inspect'); } }), 'full');
  }
});
test('conservative allowlist excludes runtime, dependency, execution, security and unknown changes', () => {
  for (const path of ['docs/agent-console.md', 'apps/web/src/app.component.ts', 'apps/api/src/jobs-service.ts']) {
    assert.equal(classifyCiPaths([scope, path]), 'compatibility');
  }
  for (const path of ['.github/workflows/ci.yml', '.github/scripts/di-up.mjs', 'pnpm-lock.yaml', 'package.json', 'apps/web/package.json', 'apps/web/tsconfig.json', 'apps/web/e2e/agent-console.spec.ts', 'apps/web/src/agent-control-panel.component.ts', 'apps/web/src/relay-history.component.ts', 'apps/web/src/main.ts', 'apps/api/src/delivery/context-pack.ts', 'apps/api/src/mcp/server.ts', 'apps/api/src/security.ts', 'apps/api/src/db/migrate.ts', 'unknown.ts', 'docs/../package.json', 'docs/with\nnewline.md']) {
    assert.equal(classifyCiPaths([scope, 'apps/web/src/app.component.ts', path]), 'full', path);
  }
  assert.equal(classifyCiPaths([scope]), 'full');
  assert.equal(classifyCiPaths([]), 'full');
  assert.equal(selectCiProfile({ ...fixture, readPaths: () => { throw new Error('unavailable'); } }), 'full');
});
test('context-only changes select the complete focused family, not a bypass for shared MCP or delivery', () => {
  const prior306 = [scope, 'apps/api/src/delivery-context-gateway-cache.test.ts',
    'apps/api/src/delivery/context-gateway-cache.ts', 'apps/api/src/delivery/context-gateway-reader.ts',
    'apps/api/src/mcp-context-gateway.test.ts', 'docs/context-gateway.md'];
  assert.equal(classifyCiPaths(prior306), 'context');
  for (const path of ['apps/api/src/delivery/context-gateway.ts', 'apps/api/src/mcp/context-gateway.ts',
    'apps/api/src/context-gateway-output-cli.ts', ...contextCompatibilityTests.map(p => 'apps/api/' + p)]) {
    assert.equal(classifyCiPaths([scope, path]), 'context');
  }
  assert.equal(classifyCiPaths([...prior306, 'README.md', 'apps/web/src/app.component.ts']), 'context');
  for (const path of ['apps/api/src/mcp/server.ts', 'apps/api/src/mcp/private-read.ts',
    'apps/api/src/delivery/context-pack.ts', 'apps/api/src/delivery/context-gateway-extra.ts',
    'apps/api/src/delivery/relay.ts', 'apps/api/src/db/migrate.ts',
    'apps/api/src/security.ts', 'pnpm-lock.yaml', '.github/workflows/ci.yml',
    'apps/web/src/agent-console.component.ts', 'docs/../package.json']) {
    assert.equal(classifyCiPaths([...prior306, path]), 'full', path);
  }
  const contextFixture = { ...fixture, readPaths: () => prior306 };
  for (const runtime of ['22.22.3', '24.24.0']) {
    assert.equal(selectCiProfile({ ...contextFixture, runtime }), 'context');
  }
  assert.equal(selectCiProfile({ ...contextFixture, runtime: '26.15.1' }), 'full');
  assert.equal(selectCiProfile({ ...contextFixture, event: 'push' }), 'full');
  assert.equal(selectCiProfile({ ...contextFixture, sameRepo: 'false' }), 'full');
});
test('quota-only profile requires its closed modified family; no mixed scope or new module',()=>{
  assert.equal(classifyCiPaths([scope,'apps/web/src/agent-quota-overview.component.ts']),'full');
  const paths=[scope,'apps/api/src/delivery/quota-observation.ts','apps/api/src/delivery-quota-observation.test.ts','docs/delivery-cli.md'];
  assert.equal(classifyCiPaths(paths),'quota');
  for(const file of ['apps/api/src/delivery/codex-quota-session.ts','apps/api/src/delivery/go-quota-reader.ts','apps/api/src/mcp/quota-cache.ts','apps/api/src/delivery/quota-cache.ts','apps/api/src/delivery/go-quota-watch.ts','apps/api/src/delivery/codex-quota-watch.ts'])assert.equal(classifyCiPaths([scope,file]),'full');
  for(const file of ['apps/api/src/delivery-cli.ts','apps/api/src/mcp/server.ts','apps/api/src/mcp/private-read.ts',
    'apps/api/src/delivery/quota-dashboard.ts','apps/api/src/delivery-quota-dashboard.test.ts','apps/api/src/app.ts',
    'apps/web/src/agent-quota-overview.component.ts','apps/api/src/delivery/context-gateway.ts','apps/api/src/delivery/quota-new.ts',
    'apps/web/src/app.component.ts','README.md','pnpm-lock.yaml','.github/workflows/ci.yml','.github/scripts/di-up.mjs']){
    assert.equal(classifyCiPaths([...paths,file]),'full',file);
  }
  for(const status of ['A','D','T'])assert.equal(validQuotaPathChange('apps/api/src/delivery/quota-observation.ts',status),false);
  assert.equal(validQuotaPathChange('apps/api/src/delivery/quota-observation.ts','M'),true);
  const x={...fixture,readPaths:()=>paths};
  for(const runtime of ['22.22.3','24.24.0'])assert.equal(selectCiProfile({...x,runtime}),'quota');
  for(const options of [{runtime:'26.15.1'},{event:'push'},{sameRepo:'false'}])assert.equal(selectCiProfile({...x,...options}),'full');
});
test('portable CLI focused family still requires only known existing modified paths and independent OS evidence',()=>{
  const paths=[scope,'packages/di-cli/lib/cli.mjs','packages/di-cli/lib/project.mjs','packages/di-cli/test/pack.mjs','packages/di-cli/README.md'];
  assert.equal(classifyCiPaths(paths),'cli');
  for(const file of ['packages/di-cli/package.json','packages/di-cli/LICENSE','.github/workflows/cli-compatibility.yml','.github/workflows/ci.yml',
    'package.json','pnpm-lock.yaml','apps/api/src/delivery/quota-observation.ts']){
    assert.equal(classifyCiPaths([...paths,file]),'full',file);
  }
  for(const status of ['A','D','T'])assert.equal(validCliPathChange('packages/di-cli/lib/cli.mjs',status),false);
  assert.equal(validCliPathChange('packages/di-cli/lib/cli.mjs','M'),true);
  for(const runtime of ['22.22.3','24.24.0'])assert.equal(selectCiProfile({...fixture,runtime,readPaths:()=>paths}),'cli');
  for(const extra of [{runtime:'26.15.1'},{event:'push'},{sameRepo:'false'}])assert.equal(selectCiProfile({...fixture,...extra,readPaths:()=>paths}),'full');
  for(const path of ['packages/di-cli/lib/cli.mjs','packages/di-cli/package.json','.github/workflows/cli-compatibility.yml','package.json'])assert.equal(requiresCliCompatibility([scope,path]),true);
  assert.equal(requiresCliCompatibility([scope,'docs/delivery-cli.md','apps/api/package.json']),false);
});
test('renamed sensitive paths and unverified diff never reduce the profile', () => {
  assert.equal(classifyCiPaths(['.github/scripts/old.mjs', 'docs/new.md']), 'full');
  assert.equal(selectCiProfile({ ...fixture, readPaths: () => ['docs/foo.md', 'apps/api/src/security.ts'] }), 'full');
  assert.equal(selectCiProfile({ ...fixture, readPaths: () => null }), 'full');
});
test('workflow keeps exact push gate names, installation, build and smoke, and reports skipped checks honestly', () => {
  const workflow = readFileSync(new URL('../workflows/ci.yml', import.meta.url), 'utf8');
  for (const name of ['Verify runtime versions', 'Install dependencies', 'Build', 'Smoke API and web']) {
    const step = workflow.split(`      - name: ${name}\n`)[1]?.split('      - name: ')[0];
    assert.ok(step && !/^ {8}if:/m.test(step), name);
  }
  for (const name of ['Secret scan tree and commit range', 'DI self-check on exact materialized revision', 'Lint', 'Test', 'Validate Compose PostgreSQL and run database tests', 'Web E2E tests']) {
    const step = workflow.split(`      - name: ${name}\n`)[1]?.split('      - name: ')[0];
    assert.ok(step?.includes("if: steps.profile.outputs.mode == 'full'"), name);
  }
  const focused = workflow.split('      - name: Context compatibility tests\n')[1]?.split('      - name: ')[0];
  assert.ok(focused?.includes("if: steps.profile.outputs.mode == 'context'"));
  assert.ok(focused?.includes('pnpm --filter @di/api exec node --import tsx --test'));
  assert.deepEqual(focused.match(/src\/[A-Za-z0-9.-]+\.test\.ts/g), contextCompatibilityTests);
  const quota=workflow.split('      - name: Quota compatibility tests\n')[1]?.split('      - name: ')[0];
  assert.ok(quota?.includes("if: steps.profile.outputs.mode == 'quota'"));
  assert.ok(quota?.includes('pnpm --filter @di/api exec node --import tsx --test'));
  assert.deepEqual(quota.match(/src\/[A-Za-z0-9.-]+\.test\.ts/g),quotaCompatibilityTests);
  for(const name of ['Install pinned secret detector','Secret scanner synthetic tests','Secret scan tree and commit range','DI dogfood evidence tests','DI self-check on exact materialized revision','Lint']){
    const step=workflow.split(`      - name: ${name}\n`)[1]?.split('      - name: ')[0];
    assert.ok(step?.includes("if: steps.profile.outputs.mode == 'full' || steps.profile.outputs.mode == 'quota'"),name);
  }
  const application=workflow.split('      - name: Application compatibility tests\n')[1]?.split('      - name: ')[0];
  assert.ok(application?.includes("if: steps.profile.outputs.mode == 'application'"));
  for(const name of ['--application-targets','pnpm --filter @di/api test','npm --prefix packages/di-cli test','npm --prefix packages/di-cli run test:pack','pnpm --filter @di/web test'])assert.ok(application?.includes(name),name);
  assert.doesNotMatch(application??'',/playwright|docker compose|eval|bash -c/);
  const cli=workflow.split('      - name: CLI compatibility tests\n')[1]?.split('      - name: ')[0];
  assert.ok(cli?.includes("if: steps.profile.outputs.mode == 'cli'"));
  assert.ok(cli?.includes('npm --prefix packages/di-cli test'));
  assert.ok(cli?.includes('npm --prefix packages/di-cli run test:pack'));
  for(const name of ['Install pinned secret detector','Secret scanner synthetic tests','Secret scan tree and commit range','DI dogfood evidence tests','DI self-check on exact materialized revision','Lint']){
    const step=workflow.split(`      - name: ${name}\n`)[1]?.split('      - name: ')[0];
    assert.ok(step?.includes("|| steps.profile.outputs.mode == 'cli'"),name);
  }
  const platform=readFileSync(new URL('../workflows/cli-compatibility.yml',import.meta.url),'utf8');
  assert.match(platform, /os: \[ubuntu-latest, windows-latest, macos-latest\]/);
  assert.match(platform, /npm --prefix packages\/di-cli test/);assert.match(platform, /npm --prefix packages\/di-cli run test:pack/);
  assert.equal([...platform.matchAll(/- '(packages\/di-cli\/\*\*|\.github\/workflows\/cli-compatibility.yml|package.json)'/g)].length,6);
  // A focused pass must never substitute for the full Test gate used in the
  // manifest or by installed release verifiers.
  assert.match(workflow, /DI_CHECK_TEST: \$\{\{ steps.test.outcome \}\}/);
  assert.match(workflow, /DI_CI_EVENT: \$\{\{ github.event_name \}\}/);
  assert.match(workflow, /DI_CHECK_BROWSER: \$\{\{ steps.browser.outcome \}\}/);
});


test('real materialized Git candidate, rename and HEAD mismatch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'di-ci-profile-'));
  try {
    const git = (...args) => {
      const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
      assert.equal(result.status, 0, 'fixture Git operation failed');
      return result.stdout.trim();
    };
    git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
    mkdirSync(join(dir, '.github')); writeFileSync(join(dir, '.github', 'sensitive.md'), 'guard');
    git('add', '.'); git('commit', '-qm', 'base'); const from = git('rev-parse', 'HEAD');
    mkdirSync(join(dir, 'docs')); writeFileSync(join(dir, 'docs', 'guide.md'), 'ordinary');
    git('add', '.'); git('commit', '-qm', 'ordinary'); const ordinaryHead = git('rev-parse', 'HEAD');
    const profile = (head) => {
      const result = spawnSync(process.execPath, [fileURLToPath(new URL('./di-ci-profile.mjs', import.meta.url))], { cwd: dir, encoding: 'utf8', env: { ...process.env, DI_CI_EVENT: 'pull_request', EXPECTED_NODE: '22.22.3', DI_CI_SAME_REPO: 'true', DI_CI_BASE: from, DI_CI_CANDIDATE: head } });
      assert.equal(result.status, 0); return result.stdout.trim();
    };
    assert.equal(profile(ordinaryHead), 'compatibility');
    assert.equal(profile(from), 'full');
    mkdirSync(join(dir, 'apps', 'api', 'src', 'delivery'), { recursive: true });
    writeFileSync(join(dir, 'apps', 'api', 'src', 'delivery', 'context-gateway-reader.ts'), 'fixture');
    git('add', '.'); git('commit', '-qm', 'context'); const contextHead = git('rev-parse', 'HEAD');
    assert.equal(profile(contextHead), 'context');
    renameSync(join(dir, '.github', 'sensitive.md'), join(dir, 'docs', 'renamed.md'));
    git('add', '-A'); git('commit', '-qm', 'rename'); const movedHead = git('rev-parse', 'HEAD');
    assert.equal(profile(movedHead), 'full');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('independent scope path gets ordinary profile only as a unique added declaration', () => {
  const valid='.github/di-scopes/TASK-DI-315/DEL-FIXTURE.json';
  const other='.github/di-scopes/TASK-DI-315/DEL-OTHER.json';
  assert.equal(classifyCiPaths([valid,'docs/guide.md']),'compatibility');
  assert.equal(classifyCiPaths([valid,'apps/api/src/delivery/context-gateway.ts']),'context');
  for(const paths of [[valid,other,'docs/guide.md'],[scope,valid,'docs/guide.md'],
    ['.github/di-scopes/TASK-DI-315/invalid.json','docs/guide.md'],
    ['.github/DI-SCOPES/TASK-DI-315/DEL-FIXTURE.json','docs/guide.md'],
    [valid+'\n','docs/guide.md'],[valid,'.github/workflows/ci.yml'],[valid]])assert.equal(classifyCiPaths(paths),'full');
  const dir=mkdtempSync(join(tmpdir(),'di-ci-scope-v2-'));
  try{
    const git=(...args)=>{
      const result=spawnSync('git',args,{cwd:dir,encoding:'utf8'});
      assert.equal(result.status,0);return result.stdout.trim();
    };
    git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
    mkdirSync(join(dir,'docs'));writeFileSync(join(dir,'docs/guide.md'),'base');
    git('add','.');git('commit','-qm','base');const from=git('rev-parse','HEAD');
    mkdirSync(join(dir,valid,'..'),{recursive:true});writeFileSync(join(dir,valid),'{}');
    writeFileSync(join(dir,'docs/guide.md'),'updated');
    git('add','.');git('commit','-qm','new declaration');const head=git('rev-parse','HEAD');
    const script=fileURLToPath(new URL('./di-ci-profile.mjs',import.meta.url));
    const profile=(base,candidate)=>spawnSync(process.execPath,[script],{cwd:dir,encoding:'utf8',env:{...process.env,
      DI_CI_EVENT:'pull_request',EXPECTED_NODE:'22.22.3',DI_CI_SAME_REPO:'true',DI_CI_BASE:base,DI_CI_CANDIDATE:candidate}}).stdout.trim();
    assert.equal(profile(from,head),'compatibility');
    writeFileSync(join(dir,valid),'{"changed":true}');writeFileSync(join(dir,'docs/guide.md'),'again');
    git('add','.');git('commit','-qm','historical declaration edit');
    assert.equal(profile(head,git('rev-parse','HEAD')),'full');
    git('rm',valid);git('commit','-qm','historical deletion');
    assert.equal(profile(head,git('rev-parse','HEAD')),'full');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('materialized quota modification is eligible; new family path and deletion stay full',()=>{
  const dir=mkdtempSync(join(tmpdir(),'di-quota-ci-profile-'));
  try{
    const git=(...args)=>{const r=spawnSync('git',args,{cwd:dir,encoding:'utf8'});assert.equal(r.status,0);return r.stdout.trim();};
    git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
    const file='apps/api/src/delivery/quota-observation.ts',other='apps/api/src/delivery-quota-observation.test.ts';
    mkdirSync(join(dir,'apps/api/src/delivery'),{recursive:true});writeFileSync(join(dir,file),'base');
    git('add','.');git('commit','-qm','base');const base=git('rev-parse','HEAD');
    const run=(b,h)=>spawnSync(process.execPath,[fileURLToPath(new URL('./di-ci-profile.mjs',import.meta.url))],{cwd:dir,encoding:'utf8',env:{...process.env,DI_CI_EVENT:'pull_request',EXPECTED_NODE:'24.24.0',DI_CI_SAME_REPO:'true',DI_CI_BASE:b,DI_CI_CANDIDATE:h}}).stdout.trim();
    writeFileSync(join(dir,file),'modified');git('add','.');git('commit','-qm','modify');const modified=git('rev-parse','HEAD');assert.equal(run(base,modified),'quota');
    writeFileSync(join(dir,other),'new');git('add','.');git('commit','-qm','new path');const added=git('rev-parse','HEAD');assert.equal(run(modified,added),'full');
    git('rm',file);git('commit','-qm','remove');assert.equal(run(added,git('rev-parse','HEAD')),'full');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('materialized CLI M is eligible; added, deleted, manifest or mixed path stays full',()=>{
  const dir=mkdtempSync(join(tmpdir(),'di-cli-ci-profile-'));
  try{
    const git=(...args)=>{const r=spawnSync('git',args,{cwd:dir,encoding:'utf8'});assert.equal(r.status,0);return r.stdout.trim();};
    git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
    const file='packages/di-cli/lib/cli.mjs',other='packages/di-cli/lib/status.mjs';
    mkdirSync(join(dir,'packages/di-cli/lib'),{recursive:true});writeFileSync(join(dir,file),'base');
    git('add','.');git('commit','-qm','base');const base=git('rev-parse','HEAD');
    const run=(b,h)=>spawnSync(process.execPath,[fileURLToPath(new URL('./di-ci-profile.mjs',import.meta.url))],{cwd:dir,encoding:'utf8',env:{...process.env,DI_CI_EVENT:'pull_request',EXPECTED_NODE:'24.24.0',DI_CI_SAME_REPO:'true',DI_CI_BASE:b,DI_CI_CANDIDATE:h}}).stdout.trim();
    writeFileSync(join(dir,file),'modified');git('add','.');git('commit','-qm','modified');let head=git('rev-parse','HEAD');assert.equal(run(base,head),'cli');
    writeFileSync(join(dir,other),'new');git('add','.');git('commit','-qm','added');assert.equal(run(head,git('rev-parse','HEAD')),'full');
    head=git('rev-parse','HEAD');git('rm',file);git('commit','-qm','deleted');assert.equal(run(head,git('rev-parse','HEAD')),'full');
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('application profile covers new and mixed product files without enumerating module names; primary and push stay full',()=>{
 const paths=[scope,'apps/api/src/app.ts','apps/api/src/task-usage-http.ts','apps/api/src/new-product-http.test.ts','packages/di-cli/lib/new-feature.mjs','packages/di-cli/test/pack.mjs','docs/delivery-cli.md'];
 assert.equal(classifyCiPaths(paths),'application');assert.deepEqual(applicationCompatibilityTargets(paths),['api','cli']);
 const extra=[...paths,'apps/web/src/app.component.ts'];assert.deepEqual(applicationCompatibilityTargets(extra),['api','cli','web']);
 assert.equal(classifyCiPaths([scope,'packages/di-cli/lib/new-feature.mjs']),'application');assert.deepEqual(applicationCompatibilityTargets([scope,'packages/di-cli/lib/new-feature.mjs']),['cli']);
 assert.equal(classifyCiPaths([scope,'apps/api/src/app.ts']),'application');assert.deepEqual(applicationCompatibilityTargets([scope,'apps/api/src/app.ts']),['api']);
 assert.equal(classifyCiPaths([...paths,'apps/api/src/metrics/task-usage-http.ts','apps/api/src/delivery/agent-cli-overview.ts','apps/api/src/delivery-agent-console-health.test.ts']),'application');
 assert.deepEqual(applicationCompatibilityTargets([...paths,'apps/api/src/metrics/task-usage-http.ts']),['api','cli']);
 for(const path of ['.github/workflows/ci.yml','.github/scripts/di-up.mjs','package.json','pnpm-lock.yaml','apps/api/src/main.ts','apps/api/src/security.ts','apps/api/src/agent-interaction.ts','apps/api/src/provider-auth.ts','apps/api/src/feature-permission.ts','apps/api/src/db/migrate.ts','apps/api/src/delivery/quota-cache.ts','apps/api/src/delivery/relay.ts','apps/api/src/mcp/server.ts','apps/api/src/some-unknown-subtree/x.ts','apps/api/src/metrics/credential-store.ts','apps/api/src/delivery/relay-cli-overview.ts','packages/di-cli/package.json','apps/web/src/agent-control-panel.component.ts','unknown.ts']){
   assert.equal(classifyCiPaths([...paths,path]),'full',path);assert.throws(()=>applicationCompatibilityTargets([...paths,path]));
 }
 for(const status of ['D','T'])assert.equal(validApplicationPathChange('packages/di-cli/lib/new-feature.mjs',status),false);
 assert.equal(validApplicationPathChange('packages/di-cli/lib/new-feature.mjs','A'),true);
 for(const extra of [{runtime:'26.15.1'},{event:'push'},{sameRepo:'false'}])assert.equal(selectCiProfile({...fixture,...extra,readPaths:()=>paths}),'full');
 assert.equal(selectCiProfile({...fixture,readPaths:()=>paths}),'application');
});
test('materialized mixed API/CLI additions select exact fixed target inventory; delete/type change fail closed',()=>{
 const dir=mkdtempSync(join(tmpdir(),'di-app-ci-profile-'));
 try{
  const git=(...args)=>{const r=spawnSync('git',args,{cwd:dir,encoding:'utf8'});assert.equal(r.status,0);return r.stdout.trim();};
  git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.invalid');
  mkdirSync(join(dir,'apps/api/src'),{recursive:true});writeFileSync(join(dir,'apps/api/src/app.ts'),'base');git('add','.');git('commit','-qm','base');const base=git('rev-parse','HEAD');
  writeFileSync(join(dir,'apps/api/src/app.ts'),'feature');mkdirSync(join(dir,'packages/di-cli/lib'),{recursive:true});writeFileSync(join(dir,'packages/di-cli/lib/new.mjs'),'new module');git('add','.');git('commit','-qm','mixed');let head=git('rev-parse','HEAD');
  const script=fileURLToPath(new URL('./di-ci-profile.mjs',import.meta.url));
  const run=(b,h,args=[])=>spawnSync(process.execPath,[script,...args],{cwd:dir,encoding:'utf8',env:{...process.env,DI_CI_EVENT:'pull_request',EXPECTED_NODE:'24.24.0',DI_CI_SAME_REPO:'true',DI_CI_BASE:b,DI_CI_CANDIDATE:h}});
  assert.equal(run(base,head).stdout.trim(),'application');const targets=run(base,head,['--application-targets']);assert.equal(targets.status,0);assert.equal(targets.stdout.trim(),'api cli');
  assert.notEqual(run(base,base,['--application-targets']).status,0);assert.notEqual(run(base,head,['--unexpected']).status,0);
  git('rm','packages/di-cli/lib/new.mjs');git('commit','-qm','delete');const deleted=git('rev-parse','HEAD');assert.equal(run(head,deleted).stdout.trim(),'full');assert.notEqual(run(head,deleted,['--application-targets']).status,0);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
