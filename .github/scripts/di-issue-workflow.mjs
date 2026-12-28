import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// Only repository metadata: no execution of code or instructions from a PR,
// issue, branch name, title, comment or body. No model or external webhook.
const states = ['blocked', 'review', 'in progress', 'validation', 'backlog', 'done', 'closed'].map(s => 'status: ' + s);
const priorities = ['P0', 'P1', 'P2', 'P3', 'triage'].map(s => 'priority: ' + s);
const types = ['bug', 'enhancement', 'documentation', 'question', 'epic', 'spike', 'validation', 'maintenance'];
const managed = {
  'status: backlog': ['cfd3d7', 'Ready to prioritize; not started'],
  'status: in progress': ['1d76db', 'Development claimed or in draft PR'],
  'status: review': ['fbca04', 'Linked PR ready for review and checks'],
  'status: validation': ['0e8a16', 'Implementation integrated; acceptance remains open'],
  'status: blocked': ['b60205', 'Explicit dependency, permission or blocker'],
  'status: done': ['22863a', 'Issue explicitly closed as completed'],
  'status: closed': ['6e7781', 'Closed without verified completion'],
  'priority: P0': ['b60205', 'Critical, immediate priority'],
  'priority: P1': ['d93f0b', 'High priority'],
  'priority: P2': ['fbca04', 'Normal priority'],
  'priority: P3': ['cfd3d7', 'Low priority'],
  'priority: triage': ['ededed', 'Priority not decided'],
  epic: ['5319e7', 'Multi-issue roadmap or feature group'],
  spike: ['bfdadc', 'Bounded investigation to reduce uncertainty'],
  validation: ['c2e0c6', 'Verification or operator acceptance'],
  maintenance: ['d4c5f9', 'Maintenance or infrastructure work'],
  'type: triage': ['ededed', 'Issue type not decided'],
};
for (const area of ['agents', 'relay', 'efficiency', 'context', 'operations', 'security', 'jobs', 'learning', 'ui', 'triage']) {
  managed['area: ' + area] = [area === 'triage' ? 'ededed' : 'bfd4f2', area === 'triage' ? 'Area not decided' : 'Product area: ' + area];
}
export const catalog = Object.freeze(Object.fromEntries(Object.entries(managed).map(([name,[color,description]]) => [name,{name,color,description}])));
const trusted = value => ['OWNER','MEMBER','COLLABORATOR'].includes(value);
const number = value => Number.isSafeInteger(value) && value > 0;
const names = issue => new Set((issue.labels ?? []).map(l => typeof l === 'string' ? l : l.name));
const openStates = states.filter(s => !['status: done','status: closed'].includes(s));
const known = (l, list) => typeof l === 'string' && list.includes(l);

export function linkedIssue(pr, repository) {
  if (!trusted(pr?.author_association) || pr?.head?.repo?.full_name !== repository ||
      pr?.base?.repo?.full_name !== repository || pr?.base?.ref !== 'develop') return null;
  // A title suffix is the explicit primary task; other references can be dependencies.
  const suffix = /\(#([1-9]\d{0,8})\)\s*$/.exec(pr.title ?? '');
  if (suffix) return Number(suffix[1]);
  // Accept only standalone, unambiguous declarations, not arbitrary mentions,
  // URLs, cross-repository references, Markdown code or comments.
  const refs = new Set();
  const body = String(pr.body ?? '').slice(0, 65536).replace(/<!--[\s\S]*?(?:-->|$)/g,'');
  let fenced = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(?:`{3,}|~{3,})/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const match = /^(?:refs|closes|fixes|resolves) #([1-9]\d{0,8})\.?\s*$/i.exec(line);
    if (match) refs.add(Number(match[1]));
  }
  return refs.size === 1 ? [...refs][0] : null;
}

function inferredType(issue) {
  if (!trusted(issue.author_association)) return 'type: triage';
  const t = String(issue.title ?? '');
  if (/^\[(?:epic|roadmap)\]/i.test(t)) return 'epic';
  if (/\bspike\b/i.test(t)) return 'spike';
  if (/^(?:fix|bug)(?:\(|:|\b)/i.test(t)) return 'bug';
  if (/^docs(?:\(|:|\b)/i.test(t)) return 'documentation';
  if (/^feat(?:\(|:|\b)/i.test(t)) return 'enhancement';
  return 'type: triage';
}
function inferredPriority(issue) {
  if (!trusted(issue.author_association)) return 'priority: triage';
  const title = /^\[(P[0-3])(?:\b|\s)/i.exec(String(issue.title ?? ''));
  const body = /^(?:\*\*)?(?:prioridad\s*:?\s*(?:\*\*)?\s*)?(P[0-3])\b/im.exec(String(issue.body ?? '').slice(0,4096));
  const p = title?.[1] ?? body?.[1];
  return p ? 'priority: ' + p.toUpperCase() : 'priority: triage';
}

export function planIssue(issue, {owner, requested = null, pr = null, active = []} = {}) {
  if (!number(issue?.number) || issue.pull_request || !['open','closed'].includes(issue.state)) return null;
  const labels = names(issue);
  const explicit = labels.has(requested) ? requested : null;
  let status;
  if (issue.state === 'closed') status = issue.state_reason === 'completed' ? 'status: done' : 'status: closed';
  else if (known(explicit, openStates)) status = explicit;
  else if (labels.has('status: blocked')) status = 'status: blocked';
  else if (pr) {
    // The live PR and any other trusted open PR for this issue are authoritative
    // review evidence, but GitHub merge does not imply user acceptance.
    if (active.some(p => !p.draft)) status = 'status: review';
    else if (active.length) status = 'status: in progress';
    else if (pr.merged === true) status = 'status: validation';
    else if (pr.state === 'closed' && labels.has('status: review')) status = 'status: in progress';
  }
  status ??= openStates.find(l => labels.has(l)) ?? (labels.has('in progress') ? 'status: in progress' : 'status: backlog');
  const priority = known(explicit, priorities) ? explicit : priorities.find(l => labels.has(l)) ?? inferredPriority(issue);
  const type = types.some(l => labels.has(l)) ? null : inferredType(issue);
  const area = [...labels].some(l => l.startsWith('area: ') && l !== 'area: triage') ? null : 'area: triage';
  const desired = [status, priority, type, area].filter(Boolean);
  const remove = [...labels].filter(l => (states.includes(l) && l !== status) || l === 'in progress' ||
    (priorities.includes(l) && l !== priority) ||
    (l === 'type: triage' && (types.some(t => labels.has(t)) || (type && type !== l))) ||
    (l === 'area: triage' && area === null));
  return {status, priority, add:desired.filter(l => !labels.has(l)), remove,
    assign: Boolean(owner && !(issue.assignees ?? []).some(a => a.login === owner))};
}

// Fixed GitHub API origin, repository-scoped routes, no redirect, no commands.
// The caller supplies only the ephemeral Actions token; never print it.
export function makeApi(repository, credential, transport = fetch) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || repository.split('/').some(v => v === '.' || v === '..') || !credential) throw new Error('Invalid workflow context');
  return async (method, path, body) => {
    if (path !== '/' && !/^\/(?:labels(?:\/[^/?]+)?|issues(?:\/[1-9]\d*(?:\/(?:labels(?:\/[^/?]+)?|assignees))?)?|pulls(?:\/[1-9]\d*)?)(?:\?[A-Za-z0-9_=&]+)?$/.test(path)) {
      throw new Error('Unsupported repository metadata operation');
    }
    const route = path.split('?')[0];
    const permitted = method === 'GET' ||
      (method === 'POST' && (route === '/labels' || /^\/issues\/[1-9]\d*\/(?:labels|assignees)$/.test(route))) ||
      (method === 'PATCH' && /^\/labels\/[^/?]+$/.test(route)) ||
      (method === 'DELETE' && /^\/issues\/[1-9]\d*\/labels\/[^/?]+$/.test(route));
    if (!permitted) throw new Error('Unsupported repository metadata method');
    const response = await transport('https://api.github.com/repos/' + repository + (path === '/' ? '' : path), {
      method, redirect:'error', signal:AbortSignal.timeout(15000),
      headers:{Accept:'application/vnd.github+json', Authorization:'Bearer ' + credential,'X-GitHub-Api-Version':'2022-11-28','Content-Type':'application/json'},
      ...(body === undefined ? {} : {body:JSON.stringify(body)})
    });
    if (!response.ok) throw new Error('GitHub metadata request failed (' + response.status + ')');
    return response.status === 204 ? null : response.json();
  };
}
async function pages(api, path) {
  const values = [];
  for (let page=1; page<=10; page++) {
    const rows = await api('GET',path + (path.includes('?')?'&':'?') + 'per_page=100&page=' + page);
    if (!Array.isArray(rows) || rows.length > 100) throw new Error('Invalid pagination');
    values.push(...rows);
    if (rows.length < 100) return values;
  }
  throw new Error('Metadata pagination limit reached');
}
async function syncCatalog(api) {
  const existing = new Map((await pages(api,'/labels')).map(l => [l.name,l]));
  for (const label of Object.values(catalog)) {
    const old = existing.get(label.name);
    if (!old) await api('POST','/labels',label);
    else if (old.color !== label.color || old.description !== label.description)
      await api('PATCH','/labels/' + encodeURIComponent(label.name),{color:label.color,description:label.description});
  }
}

async function applyIssue(api, id, context) {
  const route = '/issues/' + id;
  const issue = await api('GET',route);
  if (issue.number !== id) throw new Error('Unexpected issue identity');
  const plan = planIssue(issue,context);
  if (!plan) return false;
  if (plan.add.length) {
    const added = await api('POST',route + '/labels',{labels:plan.add});
    if (!Array.isArray(added) || !plan.add.every(l => added.some(a => a.name === l))) throw new Error('Label addition not confirmed');
  }
  // Remove only managed, pre-existing conflicting labels. Do not replace the
  // entire label list, and abstain if a concurrent state change is detected.
  if (plan.remove.length) {
    const fresh = await api('GET',route);
    if (fresh.number !== id || fresh.state !== issue.state || fresh.state_reason !== issue.state_reason) throw new Error('Concurrent issue state change');
    const actual = names(fresh);
    const expected = new Set([...names(issue),...plan.add]);
    const conflict = l => states.includes(l) || priorities.includes(l) || l === 'in progress';
    if ([...actual].some(l => conflict(l) && !expected.has(l))) throw new Error('Concurrent managed label change');
    for (const l of plan.remove) if (actual.has(l)) await api('DELETE',route + '/labels/' + encodeURIComponent(l));
  }
  if (plan.assign) {
    const result = await api('POST',route + '/assignees',{assignees:[context.owner]});
    if (result.number !== id || !result.assignees?.some(a => a.login === context.owner)) throw new Error('Owner assignment not confirmed');
  }
  if (plan.add.length || plan.remove.length || plan.assign) {
    const final = await api('GET',route);
    const actual = names(final);
    if (final.number !== id || final.state !== issue.state || final.state_reason !== issue.state_reason ||
        !actual.has(plan.status) || !actual.has(plan.priority) ||
        [...actual].filter(l => states.includes(l)).length !== 1 ||
        [...actual].filter(l => priorities.includes(l)).length !== 1 ||
        !final.assignees?.some(a => a.login === context.owner)) throw new Error('Issue metadata changed concurrently or was not confirmed');
  }
  return true;
}

export async function runWorkflow({eventName,event,repository,api}) {
  if (event.repository && event.repository.full_name !== repository) throw new Error('Unexpected event repository');
  if (['issues','pull_request_target'].includes(eventName) && !event.repository) throw new Error('Missing event repository');
  const repo = await api('GET','/');
  if (repo.full_name !== repository || repo.owner?.type !== 'User' ||
      repo.fork !== false || repo.default_branch !== 'develop') throw new Error('Unexpected repository');
  const owner = repo.owner.login;
  if (typeof owner !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(owner) ||
      repository.split('/')[0] !== owner) throw new Error('Unexpected repository owner');
  if (eventName === 'pull_request_target') {
    const id = event.pull_request?.number;
    if (!number(id) || !trusted(event.pull_request?.author_association)) return {processed:0};
    const pr = await api('GET','/pulls/' + id);
    if (pr.number !== id) throw new Error('Unexpected pull request identity');
    const issueId = linkedIssue(pr,repository);
    if (!issueId) return {processed:0};
    const active = (await pages(api,'/pulls?state=open&base=develop')).filter(p => linkedIssue(p,repository) === issueId);
    // The current PR may have opened after the listing or closed before it.
    const distinct = active.filter(p => p.number !== id);
    if (pr.state === 'open') distinct.push(pr);
    return {processed:Number(await applyIssue(api,issueId,{owner,pr,active:distinct}))};
  }
  if (eventName === 'issues') {
    const id = event.issue?.number;
    if (!number(id) || event.issue.pull_request) return {processed:0};
    const requested = event.action === 'labeled' && event.sender?.login === owner ? event.label?.name : null;
    return {processed:Number(await applyIssue(api,id,{owner,requested}))};
  }
  if (eventName === 'push' || eventName === 'workflow_dispatch' || eventName === 'schedule') {
    if (eventName === 'push' && event.ref !== 'refs/heads/develop') throw new Error('Unexpected push ref');
    await syncCatalog(api);
    const input = event.inputs?.issue_number;
    const ids = input !== undefined && input !== '' ? [/^[1-9]\d{0,8}$/.test(input) ? Number(input) : null] :
      (await pages(api,'/issues?state=open')).filter(i => !i.pull_request).map(i => i.number);
    if (ids.some(id => !number(id))) throw new Error('Invalid issue selection');
    const open = await pages(api,'/pulls?state=open&base=develop');
    let processed = 0;
    for (const id of ids) {
      const active = open.filter(p => linkedIssue(p,repository) === id);
      processed += Number(await applyIssue(api,id,{owner,...(active.length ? {pr:active[0],active} : {})}));
    }
    return {processed};
  }
  throw new Error('Unsupported workflow event');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH,'utf8'));
    const repository = process.env.GITHUB_REPOSITORY;
    const result = await runWorkflow({eventName:process.env.GITHUB_EVENT_NAME,event,repository,api:makeApi(repository,process.env.GITHUB_TOKEN)});
    console.log(JSON.stringify(result));
  } catch {
    // No remote response bodies, titles, environment, URLs or credentials in logs.
    console.error('Issue lifecycle reconciliation failed; inspect workflow permissions or retry.');
    process.exitCode = 1;
  }
}
