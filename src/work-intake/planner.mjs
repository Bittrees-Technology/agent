import { ORIGIN, demand, exact, text, uuid, hash, iso, digest, proposedId, boundedJson, assertRole,
  assertWorkItem, RISK, REVIEW, EVIDENCE } from './contract.mjs';
import { readFeedSnapshot, readMcpSnapshot, exactSiteUrl } from './public-source.mjs';

export function validateMappingFile(file) {
  boundedJson(file, 256 * 1024);
  demand(exact(file, ['version','mappings']) && file.version === 1 && Array.isArray(file.mappings) && file.mappings.length <= 100, 'INVALID_MAPPING_FILE');
  // Invalid entries are retained for per-project holds, never silently dropped.
  return structuredClone(file);
}
function mappingHold(m, project, now) {
  if (!exact(m, ['sourceProjectId','sourceSiteUrl','destination','approved','expiresAt','requiredRole','riskClass','reviewMode','evidenceType'])) return 'INVALID_MAPPING';
  if (!text(m.sourceProjectId,80) || !exactSiteUrl(m.sourceSiteUrl) || !exact(m.destination,['workspaceId','projectId','ownerId']) ||
    !Object.values(m.destination).every(uuid) || typeof m.approved !== 'boolean' || !iso(m.expiresAt)) return 'INVALID_MAPPING';
  if (!project.siteUrl || m.sourceSiteUrl !== project.siteUrl) return 'SITE_URL_MISMATCH';
  if (!m.approved) return 'MAPPING_UNAPPROVED';
  if (Date.parse(m.expiresAt) <= now) return 'MAPPING_EXPIRED';
  try { assertRole(m.requiredRole); } catch { return 'INVALID_ROLE'; }
  if (!RISK.includes(m.riskClass) || !REVIEW.includes(m.reviewMode) || !EVIDENCE.includes(m.evidenceType)) return 'INVALID_MAPPING';
  if (['external-write','financial','governance'].includes(m.riskClass) && m.reviewMode !== 'human') return 'HUMAN_REVIEW_REQUIRED';
  return null;
}

/** Pure local rehearsal state. There is deliberately no writer/transport callback. */
export function createWorkItemPlanner({ clock = Date.now, baseline = [] } = {}) {
  boundedJson(baseline, 256 * 1024);
  demand(Array.isArray(baseline) && baseline.length <= 1000, 'INVALID_BASELINE');
  const observed = new Map(), operations = new Map();
  for (const row of baseline) {
    demand(exact(row,['sourceId','contentHash']) && text(row.sourceId,200) && hash(row.contentHash) && !observed.has(row.sourceId), 'INVALID_BASELINE');
    observed.set(row.sourceId,row.contentHash);
  }
  function plan(request) {
    boundedJson(request);
    demand(exact(request, ['operationId','source','mappings']) && uuid(request.operationId) &&
      exact(request.source,['kind','value']) && ['feed','mcp'].includes(request.source.kind), 'INVALID_PLAN');
    const source = request.source.kind === 'feed' ? readFeedSnapshot(request.source.value) : readMcpSnapshot(request.source.value);
    const mappings = validateMappingFile(request.mappings);
    const requestDigest = digest(request);
    const now = clock(); demand(Number.isSafeInteger(now) && now >= 0 && now <= 8_640_000_000_000_000, 'INVALID_CLOCK');
    const previous = operations.get(request.operationId);
    if (previous) {
      demand(previous.requestDigest === requestDigest, 'OPERATION_CONFLICT');
      demand(now >= previous.at && now < previous.expiresAt, 'PLAN_EXPIRED');
      return structuredClone(previous.result);
    }
    demand(operations.size < 256, 'OPERATION_LIMIT');
    const nextObserved = new Map(observed);
    for (const p of source.projects) for (const t of p.tasks) if (!nextObserved.has(t.sourceId)) nextObserved.set(t.sourceId,t.contentHash);
    demand(nextObserved.size <= 1000, 'BASELINE_LIMIT');
    const at = new Date(now).toISOString(); const entries = [];
    let expiresAt = now + 15 * 60 * 1000;
    for (const project of source.projects) {
      const matches = mappings.mappings.filter(m => m?.sourceProjectId === project.projectId);
      const m = matches[0];
      const hold = matches.length > 1 ? 'AMBIGUOUS_MAPPING' : matches.length === 0 ? 'MISSING_MAPPING' : mappingHold(m, project, now);
      if (!hold) expiresAt = Math.min(expiresAt, Date.parse(m.expiresAt));
      for (const task of project.tasks) {
        let reason = hold;
        if (!reason && observed.has(task.sourceId) && observed.get(task.sourceId) !== task.contentHash) reason = 'SOURCE_CONTENT_CHANGED';
        if (!reason && task.status !== 'todo') reason = 'SOURCE_NOT_OPEN';
        if (!reason && task.acceptanceCriteria.length === 0) reason = 'MISSING_ACCEPTANCE_CRITERIA';
        if (!reason && (task.title.length > 200 || task.description.length > 4000)) reason = 'SOURCE_TEXT_LIMIT';
        const entry = { sourceId:task.sourceId, contentHash:task.contentHash, sourceProjectId:project.projectId,
          sourceUrl:task.sourceUrl,sourceSiteUrl:project.siteUrl,
          state:reason ? 'held' : 'planned', reasonCode:reason, writeAllowed:false, workIdAuthority:'proposed-only-crm-must-assign', payload:null };
        if (!reason) {
          const workId = proposedId('work',ORIGIN,task.sourceId,m.destination.workspaceId,m.destination.projectId);
          const payload = {
            version:1,workId,revision:1,source:'agent',
            sourceRef:{kind:'task',id:proposedId('source-task',ORIGIN,task.sourceId,m.destination.workspaceId,m.destination.projectId),revision:1,projectId:m.destination.projectId},
            title:task.title,description:task.description,projectId:m.destination.projectId,ownerId:m.destination.ownerId,
            requiredRole:structuredClone(m.requiredRole),
            acceptanceCriteria:task.acceptanceCriteria.map((statement,i) => ({id:`source-criterion-${i+1}`,statement,evidenceType:m.evidenceType,required:true})),
            riskClass:m.riskClass,reviewMode:m.reviewMode,priority:{P0:'urgent',P1:'high',P2:'normal'}[task.priority],
            dueAt:null,expiresAt:m.expiresAt,dependsOn:[],parentWorkId:null,status:'open',createdAt:at,updatedAt:at,
          };
          assertWorkItem(payload);
          Object.assign(entry,{payload,payloadDigest:digest(payload),destination:structuredClone(m.destination)});
        }
        entries.push(entry);
      }
    }
    const result = {version:1,mode:'dry-run',operationId:request.operationId,source:'agent',sourceRevision:source.revision,
      plannedAt:at,validUntil:new Date(expiresAt).toISOString(),writeAllowed:false,deliveryAllowed:false,
      summary:{projects:source.projects.length,tasks:entries.length,planned:entries.filter(e=>e.state==='planned').length,held:entries.filter(e=>e.state==='held').length},
      entries,baseline:[...nextObserved].sort(([a],[b])=>a.localeCompare(b)).map(([sourceId,contentHash])=>({sourceId,contentHash})),
    };
    demand(Buffer.byteLength(JSON.stringify(result)) <= 4 * 1024 * 1024, 'PLAN_LIMIT');
    for (const [sourceId,contentHash] of nextObserved) observed.set(sourceId,contentHash);
    operations.set(request.operationId,{requestDigest,result:structuredClone(result),at:now,expiresAt});
    return result;
  }
  return {plan};
}
