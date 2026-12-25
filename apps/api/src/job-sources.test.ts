import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDeploymentFile } from './deployment-config';
import { parseJobSources, parsePublicJobSources, parseRemotive, parseTecnoempleo, PublicJobsCollector, PUBLIC_JOB_SOURCES } from './job-sources';
import { JOBS_MAX_TOTAL_RESPONSE_BYTES } from './jobs';
import { JobsService } from './jobs-service';
import { filterJobItems, parseJobsQuery } from './jobs-filters';

const remotive = PUBLIC_JOB_SOURCES[0], tecno = PUBLIC_JOB_SOURCES[1];
const rss = (items: string) => '<?xml version="1.0"?><rss version="2.0"><channel>' + items + '</channel></rss>';
const item = (title: string, url: string, category = '') => '<item><title>' + title + '</title><link>' + url + '</link>' + (category ? '<category>' + category + '</category>' : '') + '</item>';
const remoteData = { jobs: [
  { id: 1, title: 'Backend fixture', url: 'https://remotive.com/remote-jobs/software-dev/backend-1', candidate_required_location: 'Worldwide', salary: 'EUR 10', description: '<p>Private-like synthetic content ignored</p>' },
  { id: 2, title: 'Platform fixture', url: 'https://remotive.com/remote-jobs/software-dev/platform-2', candidate_required_location: 'Spain' },
  { id: 3, title: 'Data fixture', url: 'https://remotive.com/remote-jobs/software-dev/data-3', candidate_required_location: 'EU' },
  { id: 4, title: 'QA fixture', url: 'https://remotive.com/remote-jobs/software-dev/qa-4', candidate_required_location: 'US only' },
  { id: 5, title: 'Unknown fixture', url: 'https://remotive.com/remote-jobs/software-dev/unknown-5' },
  { id: 6, title: 'Invalid fixture', url: 'https://external.invalid/remote-jobs/software-dev/invalid' },
] };

test('only explicit catalog source IDs are accepted and public sources default off', () => {
  assert.deepEqual(parseJobSources({}), []);
  assert.deepEqual(parsePublicJobSources('none'), []);
  assert.equal(parseJobSources({ JOBS_PUBLIC_SOURCES: 'remotive-software,tecnoempleo-sevilla' }).length, 2);
  for (const bad of ['https://remotive.com/api/remote-jobs', 'remotive-software,remotive-software', 'tecnoempleo-unknown', 'remotive-software,']) {
    assert.throws(() => parsePublicJobSources(bad), /JOBS_PUBLIC_SOURCES/);
  }
  assert.equal(parseDeploymentFile({ version: 1, jobSources: ['remotive-software'] }).env.JOBS_PUBLIC_SOURCES, 'remotive-software');
  assert.throws(() => parseDeploymentFile({ version: 1, jobSources: ['not-catalogued'] }));
});

test('public remote restrictions are explicit, not posting location, salary or requirements', () => {
  const jobs = parseRemotive(remoteData, remotive);
  assert.equal(jobs.length, 5);
  assert.ok(jobs.every(j => j.source === 'Remotive' && j.workplaceType === 'remote' && !j.country && !j.salary && !j.requirements));
  assert.deepEqual(filterJobItems(jobs, { eligibleFrom: 'ES' }).map(j => j.id), ['1','2','3']);
  assert.deepEqual(filterJobItems(jobs, { country: 'ES' }), []);
  assert.deepEqual(filterJobItems(jobs, { region: 'EU' }), []);
  assert.deepEqual(filterJobItems(jobs, { eligibleFrom: 'US' }).map(j => j.id), ['1']);
  assert.equal(jobs.find(j => j.id === '4')?.remoteEligibility?.label, 'US only');
  assert.equal(jobs.find(j => j.id === '5')?.remoteEligibility, undefined);
  assert.doesNotMatch(JSON.stringify(jobs), /Private-like|EUR 10|external.invalid/);
  assert.throws(() => parseRemotive({ jobs: 'not array' }, remotive));
  assert.throws(() => parseRemotive({ jobs: Array(101).fill(remoteData.jobs[0]) }, remotive));
});

test('RSS rejects malformed XML/DTD, deduplicates safe links and does not infer geography from province feed', () => {
  const url = 'https://www.tecnoempleo.com/fixture-offer';
  const jobs = parseTecnoempleo(rss(item('Frontend fixture', url) + item('Duplicate fixture', url + '#tracking') + item('Spain fixture', 'https://www.tecnoempleo.com/spain-fixture', 'España') + item('Bad fixture', 'https://example.invalid/x')), tecno);
  assert.equal(jobs.length, 2);
  assert.equal(jobs.find(j => j.url === url)?.country, undefined);
  assert.equal(filterJobItems(jobs, { country: 'ES' }).length, 1);
  assert.equal(jobs.every(j => j.source === tecno.source && !j.workplaceType && !j.requirements), true);
  assert.deepEqual(parseTecnoempleo(rss(''), tecno), []);
  for (const invalid of ['<html><body/></html>', '<rss><channel>', '<!DOCTYPE rss [<!ENTITY x SYSTEM "file:///etc/passwd">]><rss><channel/></rss>']) assert.throws(() => parseTecnoempleo(invalid, tecno));
});

test('public collector coalesces requests, uses a fixed endpoint and cools down on failures too', async () => {
  let now = 1000000000;
  let calls = 0;
  const fetcher: typeof fetch = async (input, init) => {
    calls++;
    assert.equal(String(input), remotive.apiUrl);
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    assert.equal(new Headers(init?.headers).get('authorization'), null);
    return calls === 1 ? new Response('quota', { status: 429 }) : new Response(JSON.stringify(remoteData));
  };
  const collector = new PublicJobsCollector(fetcher, () => now);
  const [a,b] = await Promise.all([collector.collect(remotive), collector.collect(remotive)]);
  assert.equal(calls, 1);
  assert.equal(a.outcome.ok, false);
  assert.deepEqual(a, b);
  assert.equal(a.coverage.error, 'HTTP 429');
  now += 60_000;
  assert.equal((await collector.collect(remotive)).outcome.ok, false);
  assert.equal(calls, 1);
  now += 6 * 60 * 60 * 1000;
  assert.equal((await collector.collect(remotive)).outcome.items.length, 5);
  assert.equal(calls, 2);
  const oversized = new PublicJobsCollector(async () => new Response('x'.repeat(JOBS_MAX_TOTAL_RESPONSE_BYTES + 1)));
  assert.equal((await oversized.collect(remotive)).coverage.error, 'response_too_large');
});

test('combined service shows per-source actual observation and partial failure independently from filtered items', async () => {
  const requests: string[] = [];
  const service = new JobsService({ pool: null, env: { JOBS_PUBLIC_SOURCES: 'remotive-software,tecnoempleo-sevilla' }, fetcher: async input => {
    requests.push(String(input));
    return String(input) === remotive.apiUrl ? new Response(JSON.stringify(remoteData)) : new Response('unavailable', { status: 503 });
  } });
  const result = await service.getJobs(parseJobsQuery({ eligibleFrom: 'ES', source: 'remotive-software' }, service.sourceDefinitions));
  assert.equal(result.status, 'partial');
  assert.equal(result.items.length, 3);
  assert.ok('coverage' in result);
  assert.equal(result.coverage?.length, 2);
  assert.equal(result.coverage?.find(c => c.source === 'Remotive')?.count, 5);
  assert.equal(result.coverage?.find(c => c.source === tecno.source)?.ok, false);
  assert.equal(requests.length, 2);
  await service.getJobs();
  assert.equal(requests.length, 2);
  await service.close();
});
