import { isExcludedProject } from '../public-project-policy.mjs';
import { ORIGIN, demand, exact, text, hash, wireDigest, boundedJson } from './contract.mjs';
const ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
export function exactSiteUrl(v) {
  if (typeof v !== 'string') return false;
  try { const u = new URL(v); return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash &&
    u.port === '' && u.hostname === u.hostname.toLowerCase(); } catch { return false; }
}
function task(t) {
  demand(exact(t, ['sourceId','projectId','title','description','status','priority','area','acceptanceCriteria','progressNote','sourceUrl','contentHash']), 'INVALID_TASK');
  demand(text(t.sourceId,200) && ID.test(t.projectId) && t.sourceId.startsWith(`agent-readiness:${t.projectId}:`) &&
    !isExcludedProject(t.projectId) && text(t.title,300) && typeof t.description === 'string' && t.description.length <= 12000 &&
    ['todo','in-progress','blocked','done'].includes(t.status) && ['P0','P1','P2'].includes(t.priority) &&
    text(t.area,200) && Array.isArray(t.acceptanceCriteria) && t.acceptanceCriteria.length <= 30 &&
    t.acceptanceCriteria.every(x => text(x,2000)) && typeof t.progressNote === 'string' && t.progressNote.length <= 4000 &&
    text(t.sourceUrl,1000) && t.sourceUrl.startsWith(ORIGIN + '/readiness#') && hash(t.contentHash), 'INVALID_TASK');
  const record = Object.fromEntries(['sourceId','projectId','title','description','status','priority','area','acceptanceCriteria','progressNote','sourceUrl'].map(k => [k,t[k]]));
  demand(wireDigest(record) === t.contentHash, 'SOURCE_CONTENT_MISMATCH');
  return structuredClone(t);
}
function snapshot(projects, revision) {
  const ids = new Set(), tasks = new Set();
  for (const p of projects) {
    demand(text(p.projectId,80) && ID.test(p.projectId) && !isExcludedProject(p.projectId) && !ids.has(p.projectId) &&
      (p.siteUrl === null || exactSiteUrl(p.siteUrl)), 'INVALID_PROJECT'); ids.add(p.projectId);
    for (const t of p.tasks) {
      demand(t.projectId === p.projectId && !tasks.has(t.sourceId), 'DUPLICATE_SOURCE_ID'); tasks.add(t.sourceId);
    }
  }
  demand(tasks.size <= 1000 && projects.length <= 100, 'INPUT_LIMIT');
  return { revision, projects: projects.map(p => ({...structuredClone(p),siteUrl:p.siteUrl === null ? null : new URL(p.siteUrl).href})) };
}
export function readFeedSnapshot(input) {
  boundedJson(input);
  const f = input?.data ?? input;
  demand(exact(f, ['schema','source','reviewedAt','syncPolicy','projects','tombstones','revision']) &&
    f.schema === 'agent.bittrees.task-feed.v1' && f.source === ORIGIN && hash(f.revision) &&
    Array.isArray(f.projects) && Array.isArray(f.tombstones), 'INVALID_FEED');
  const {revision, ...content} = f;
  demand(wireDigest(content) === revision, 'SOURCE_REVISION_MISMATCH');
  const projects = f.projects.map(p => {
    demand(exact(p, ['projectId','name','siteUrl','tasks']) && text(p.name,200) && Array.isArray(p.tasks), 'INVALID_PROJECT');
    return {projectId:p.projectId,siteUrl:p.siteUrl,tasks:p.tasks.map(task)};
  });
  // Retirements/omissions are never translated into a write or deletion.
  return snapshot(projects, revision);
}
function pages(input) {
  demand(Array.isArray(input) && input.length > 0 && input.length <= 100, 'INVALID_PAGES');
  let revision, offset = 0, total; const rows = [];
  for (let i = 0; i < input.length; i++) {
    const envelope = input[i]?.result ?? input[i];
    demand(envelope?.isError !== true && input[i]?.error === undefined, 'INVALID_PAGES');
    const p = envelope?.structuredContent ?? envelope;
    demand(p?.schema === 'bittrees.agent.public-read.v1' && p.source === ORIGIN && p.readOnly === true &&
      p.grantsAuthority === false && hash(p.sourceRevision) && Array.isArray(p.results), 'INVALID_PAGES');
    const a = p.pagination;
    demand(a && Number.isSafeInteger(a.total) && a.total >= 0 && a.total <= 1000 &&
      Number.isSafeInteger(a.limit) && a.limit > 0 && a.limit <= 20 && a.offset === offset &&
      a.returned === p.results.length && a.returned <= a.limit &&
      (a.returned > 0 || a.total === 0) && (revision === undefined || revision === p.sourceRevision) &&
      (total === undefined || total === a.total), 'INCOMPLETE_OR_CHANGED_PAGES');
    revision = p.sourceRevision; total = a.total; rows.push(...p.results); offset += a.returned;
    demand(offset <= total && a.nextOffset === (offset < total ? offset : null) &&
      (i === input.length - 1 ? a.nextOffset === null : a.nextOffset !== null), 'INCOMPLETE_OR_CHANGED_PAGES');
  }
  demand(offset === total, 'INCOMPLETE_OR_CHANGED_PAGES');
  return {revision, rows};
}
export function readMcpSnapshot(input) {
  boundedJson(input);
  demand(exact(input, ['taskPages','projectPages']), 'INVALID_MCP_SOURCE');
  const tasks = pages(input.taskPages), projects = pages(input.projectPages);
  const found = new Set();
  const metadata = projects.rows.map(p => {
    demand(text(p.id,80) && !found.has(p.id), 'INVALID_PROJECT'); found.add(p.id);
    return {projectId:p.id,siteUrl:p.publicUrl,tasks:[]};
  });
  const byId = new Map(metadata.map(p => [p.projectId,p]));
  for (const row of tasks.rows) {
    const t = task(row); demand(byId.has(t.projectId), 'MISSING_PROJECT_METADATA'); byId.get(t.projectId).tasks.push(t);
  }
  return snapshot(metadata.filter(p => p.tasks.length > 0), tasks.revision);
}
