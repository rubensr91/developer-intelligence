import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, chmodSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app';
import { detectSkills } from './skill-taxonomy';
import { loadSkillsProfile, parseSkillsProfile } from './skills-profile';
import { analyzeSkills, SkillsService } from './skills-service';
import type { JobItem } from './jobs';
import type { JobsFilters } from './jobs-filters';

const job = (id: string, requirements?: string[]): JobItem => ({
  id, source: 'lever:demo@global', url: `https://jobs.lever.co/demo/${id}`,
  title: 'Synthetic Angular developer', requirements,
});

test('taxonomy recognizes aliases, punctuation and boundaries without overlapping AngularJS or JavaScript', () => {
  assert.deepEqual([...detectSkills('ANGULAR JS, JavaScript, Node.js, C++, C#, K8s, PostgreSQL, CI/CD')].sort(),
    ['angularjs', 'javascript', 'nodejs', 'cpp', 'csharp', 'kubernetes', 'postgresql', 'cicd'].sort());
  assert.deepEqual([...detectSkills('Go to the office; Github; Javascriptable; SQLAlchemy; node; spring')], []);
  assert.deepEqual([...detectSkills('Angular / angular.js; Java and Javascript; Golang; React.js; WCAG')].sort(),
    ['angular', 'angularjs', 'java', 'javascript', 'go', 'react', 'accessibility'].sort());
});

test('profile accepts only vocabulary skills, deduplicates aliases and permits explicitly empty profile', () => {
  assert.deepEqual([...parseSkillsProfile({ skills: ['Node.js', 'nodejs', ' C# ', 'Go'] })], ['nodejs', 'csharp', 'go']);
  assert.equal(parseSkillsProfile({ skills: [] }).size, 0);
  for (const bad of [null, [], {}, { skills: 'Java' }, { skills: ['Unknown'] }, { skills: [55] },
    { skills: [], name: 'private' }, { skills: Array(101).fill('Java') }]) {
    assert.throws(() => parseSkillsProfile(bad), /profile skill|skills profile/);
  }
});

test('local profile loader bounds reads and redacts private filenames and contents', () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'di-skills-'));
  try {
    const path = join(dir, 'private-test-profile.json');
    assert.equal(loadSkillsProfile(undefined), null);
    writeFileSync(path, '{"skills":["Angular"]}', { mode: 0o600 });
    assert.deepEqual([...loadSkillsProfile(path)!], ['angular']);
    for (const text of ['{"skills":["private-value"]}', 'not JSON', ' '.repeat(16385)]) {
      writeFileSync(path, text);
      assert.throws(() => loadSkillsProfile(path), (error: Error) =>
        error.message.includes('SKILLS_PROFILE_PATH') && !error.message.includes(path) && !error.message.includes('private-value'));
    }
    writeFileSync(path, '{"skills":["Angular"]}');
    if (process.platform !== 'win32') {
      chmodSync(path, 0o644);
      assert.throws(() => loadSkillsProfile(path), /SKILLS_PROFILE_PATH/);
      chmodSync(path, 0o600);
      const alias = join(dir, 'profile-link.json');
      symlinkSync(path, alias);
      assert.throws(() => loadSkillsProfile(alias), /SKILLS_PROFILE_PATH/);
    }
    assert.throws(() => loadSkillsProfile('profile.local.json'), /SKILLS_PROFILE_PATH/);
    assert.throws(() => loadSkillsProfile(dir), /SKILLS_PROFILE_PATH/);
    assert.throws(() => loadSkillsProfile(join(dir, 'missing')), /SKILLS_PROFILE_PATH/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('skill frequencies count unique jobs with requirement text, not mentions, titles or missing data', () => {
  const jobs = [job('1', ['TypeScript and Docker', 'typescript again']), job('2', ['Docker and JavaScript']),
    job('3'), job('4', ['Communication']), job('5', [' ']), job('1', ['TypeScript and Docker', 'typescript again'])];
  const result = analyzeSkills(jobs, parseSkillsProfile({ skills: ['TypeScript'] }));
  assert.equal(result.totalJobs, 5);
  assert.equal(result.jobsWithRequirements, 3);
  assert.equal(result.jobsWithRecognizedSkills, 2);
  assert.deepEqual(result.items.map(({ id, jobCount, frequency, recommendation }) => [id, jobCount, frequency, recommendation]), [
    ['docker', 2, 2 / 3, 'review'], ['javascript', 1, 1 / 3, 'review'], ['typescript', 1, 1 / 3, 'maintain'],
  ]);
  assert.deepEqual(result.items[0].evidence.map(({ id }) => id), ['1', '2']);
  assert.equal('requirements' in result.items[0].evidence[0], false);
  assert.deepEqual(analyzeSkills([...jobs].reverse(), parseSkillsProfile({ skills: ['TypeScript'] })), result);
  assert.deepEqual(analyzeSkills([job('6')], new Set()).items, []);
});

test('evidence is bounded and deterministic independently of the count', () => {
  const jobs = ['4', '3', '2', '1'].map(id => job(id, ['Docker']));
  const [item] = analyzeSkills(jobs, new Set()).items;
  assert.equal(item.jobCount, 4);
  assert.equal(item.frequency, 1);
  assert.deepEqual(item.evidence.map(evidence => evidence.id), ['1', '2', '3']);
});

test('service is opt-in and does not consult jobs without a profile; partial and unavailable are explicit', async () => {
  let calls = 0;
  const noProfile = new SkillsService({ getJobs: async () => {
    calls++; return { items: [], status: 'not-configured' };
  } }, {});
  assert.deepEqual(await noProfile.getSkills(), { items: [], status: 'not-configured' });
  assert.equal(calls, 0);
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'di-skills-'));
  try {
    const path = join(dir, 'profile.local.json');
    writeFileSync(path, '{"skills":[]}', { mode: 0o600 });
    let status: 'partial' | 'unavailable' = 'partial';
    const env = { SKILLS_PROFILE_PATH: path };
    const service = new SkillsService({ getJobs: async (filters: JobsFilters = {}) => {
      assert.deepEqual(filters, { country: 'ES' });
      return { status, items: [job('1', ['Docker'])], failedSources: ['lever:offline@eu'], checkedAt: '2026-01-01T00:00:00Z' };
    } }, env);
    const partial = await service.getSkills({ country: 'ES' });
    assert.equal(partial.status, 'partial');
    assert.equal(partial.items.length, 1);
    assert.deepEqual(partial.failedSources, ['lever:offline@eu']);
    status = 'unavailable';
    const unavailable = await service.getSkills({ country: 'ES' });
    assert.equal(unavailable.status, 'unavailable');
    assert.deepEqual(unavailable.items, []);
    const noJobs = new SkillsService({ getJobs: async () => ({ status: 'not-configured', items: [] }) }, env);
    assert.deepEqual(await noJobs.getSkills(), { status: 'not-configured', items: [] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('HTTP skill gap uses the validated jobs collection and keeps the profile local', async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'di-skills-http-'));
  const path = join(dir, 'profile.local.json');
  writeFileSync(path, '{"skills":["TypeScript","Elixir"]}', { mode: 0o600 });
  let calls = 0;
  const fetcher: typeof fetch = async (input, init) => {
    calls++;
    assert.ok(String(input).startsWith('https://api.lever.co/v0/postings/demo?'));
    assert.equal(init?.body, undefined);
    return new Response(JSON.stringify([
      { id: '1', text: 'Engineer', hostedUrl: 'https://jobs.lever.co/demo/1', country: 'ES',
        workplaceType: 'remote', lists: [{ text: 'Requirements', content: '<li>TypeScript and Docker</li>' }] },
      { id: '2', text: 'Engineer', hostedUrl: 'https://jobs.lever.co/demo/2', country: 'FR',
        lists: [{ text: 'Requirements', content: '<li>Java</li>' }] },
    ]));
  };
  let app: INestApplication | undefined;
  try {
    app = await NestFactory.create(AppModule.register({ pool: null, fetcher, env: { JOBS_LEVER_SOURCES: 'demo@global', SKILLS_PROFILE_PATH: path } }), { logger: false });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}/api/skills`;
    const invalid = await fetch(`${base}?profile=malicious`);
    assert.equal(invalid.status, 400);
    assert.equal(calls, 0);
    const response = await fetch(`${base}?country=ES&workplaceType=remote`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.text();
    assert.equal(body.includes('Elixir'), false);
    assert.equal(body.includes(path), false);
    const result = JSON.parse(body);
    assert.equal(result.status, 'ok');
    assert.equal(result.totalJobs, 1);
    assert.deepEqual(result.items.map(({ id, inProfile }: { id: string; inProfile: boolean }) => [id, inProfile]), [['docker', false], ['typescript', true]]);
    assert.equal(calls, 1);
    const all = await fetch(base);
    assert.equal((await all.json()).totalJobs, 2);
    assert.equal(calls, 1); // same base jobs cache
  } finally {
    if (app) await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AI engineering taxonomy v2 distinguishes explicit bilingual capabilities, tools and narrow negations',()=>{
 const positive='Multi-agent orchestration, Prompt engineering, LLM evaluation, inference cost optimization';
 const esp='Orquestación multiagente, ingeniería de prompts, evaluación de modelos, optimización de costes de inferencia';
 const ids=['agent-orchestration','ai-cost-optimization','model-evaluation','prompt-engineering'];
 assert.deepEqual([...detectSkills(positive)].sort(),ids);assert.deepEqual([...detectSkills(esp)].sort(),ids);
 assert.deepEqual([...detectSkills('AI, machine learning, OpenCode, Codex, Gemini, ChatGPT, Claude, cost optimization, tokens')],[]);
 assert.deepEqual([...detectSkills('No se requiere ingeniería de prompts. No experience with LLM evaluation. Orquestación multiagente no es un requisito. Inference cost optimization not required.')],[]);
 assert.deepEqual([...parseSkillsProfile({skills:['Prompt engineering','Orquestación multiagente','LLM evaluation','Optimización de tokens y coste de IA']})].sort(),ids);
 const result=analyzeSkills([job('ai',['Prompt engineering','No se requiere evaluación de modelos']),job('title')],new Set());assert.equal(result.taxonomyVersion,2);assert.deepEqual(result.items.map(x=>x.id),['prompt-engineering']);
});
