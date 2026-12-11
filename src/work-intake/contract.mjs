import { createHash } from 'node:crypto';
import { canonical } from '../../shared/signed-action.mjs';
export { canonical };
export const ORIGIN = 'https://agent.bittrees.org';
export const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const HASH = /^[a-f0-9]{64}$/;
export const RISK = ['internal-draft', 'internal-write', 'external-write', 'financial', 'governance'];
export const REVIEW = ['agent-reviewer', 'human', 'agent+human-sample'];
export const EVIDENCE = ['source-receipt', 'citation', 'exact-outcome', 'human-decision'];
export const demand = (ok, code) => { if (!ok) throw Object.assign(Error(code), { code }); };
export const text = (v, max = 500) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
export const uuid = v => typeof v === 'string' && UUID.test(v);
export const hash = v => typeof v === 'string' && HASH.test(v);
export const positive = v => Number.isSafeInteger(v) && v > 0;
export const iso = v => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v;
export const exact = (v, fields) => v && Object.getPrototypeOf(v) === Object.prototype &&
  Object.keys(v).length === fields.length && fields.every(k => Object.hasOwn(v, k));
export const digest = v => createHash('sha256').update(canonical(v)).digest('hex');
export const wireDigest = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export function proposedId(...parts) {
  const b = createHash('sha256').update('Bittrees Agent proposed work v1\n' + canonical(parts)).digest().subarray(0, 16);
  b[6] = (b[6] & 15) | 128; b[8] = (b[8] & 63) | 128;
  const h = b.toString('hex');
  return `${h.slice(0,8)}-${h.slice(8,12)}-${h.slice(12,16)}-${h.slice(16,20)}-${h.slice(20)}`;
}
export function boundedJson(value, maxBytes = 2 * 1024 * 1024) {
  function walk(v, depth) {
    demand(depth <= 12, 'INVALID_JSON');
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return;
    if (typeof v === 'number') { demand(Number.isFinite(v), 'INVALID_JSON'); return; }
    if (Array.isArray(v)) { demand(v.length <= 1000, 'INVALID_JSON'); v.forEach(x => walk(x, depth + 1)); return; }
    demand(v && Object.getPrototypeOf(v) === Object.prototype && Object.keys(v).length <= 100, 'INVALID_JSON');
    for (const [k, x] of Object.entries(v)) {
      demand(!['__proto__', 'constructor', 'prototype'].includes(k), 'INVALID_JSON'); walk(x, depth + 1);
    }
  }
  walk(value, 0); demand(Buffer.byteLength(JSON.stringify(value)) <= maxBytes, 'INPUT_LIMIT');
}
export function assertRole(role) {
  demand(exact(role, ['label', 'resource', 'workflowId', 'workflowRevision']) && text(role.label, 100) &&
    text(role.resource) && !role.resource.includes('*') && text(role.workflowId,128) && /^[A-Za-z0-9_-]{1,128}$/.test(role.workflowId) && positive(role.workflowRevision), 'INVALID_ROLE');
}
export function assertWorkItem(w) {
  boundedJson(w, 64 * 1024);
  demand(exact(w, ['version','workId','revision','source','sourceRef','title','description','projectId','ownerId','requiredRole',
    'acceptanceCriteria','riskClass','reviewMode','priority','dueAt','expiresAt','dependsOn','parentWorkId','status','createdAt','updatedAt']), 'INVALID_WORK_ITEM');
  demand(w.version === 1 && uuid(w.workId) && positive(w.revision) && w.source === 'agent' &&
    exact(w.sourceRef, ['kind','id','revision','projectId']) && w.sourceRef.kind === 'task' && uuid(w.sourceRef.id) &&
    positive(w.sourceRef.revision) && uuid(w.sourceRef.projectId) && text(w.title, 200) && typeof w.description === 'string' &&
    w.description.length <= 4000 && uuid(w.projectId) && uuid(w.ownerId), 'INVALID_WORK_ITEM');
  assertRole(w.requiredRole);
  demand(Array.isArray(w.acceptanceCriteria) && w.acceptanceCriteria.length > 0 && w.acceptanceCriteria.length <= 30, 'INVALID_CRITERIA');
  const seen = new Set();
  for (const a of w.acceptanceCriteria) {
    demand(exact(a, ['id','statement','evidenceType','required']) && text(a.id, 100) && !seen.has(a.id) &&
      text(a.statement, 2000) && EVIDENCE.includes(a.evidenceType) && typeof a.required === 'boolean', 'INVALID_CRITERIA');
    seen.add(a.id);
  }
  demand(RISK.includes(w.riskClass) && REVIEW.includes(w.reviewMode) &&
    (!['external-write','financial','governance'].includes(w.riskClass) || w.reviewMode === 'human'), 'INVALID_REVIEW');
  demand(['low','normal','high','urgent'].includes(w.priority) && [w.dueAt,w.expiresAt].every(x => x === null || iso(x)) &&
    Array.isArray(w.dependsOn) && w.dependsOn.length <= 100 && w.dependsOn.every(uuid) &&
    new Set(w.dependsOn).size === w.dependsOn.length && !w.dependsOn.includes(w.workId) &&
    (w.parentWorkId === null || (uuid(w.parentWorkId) && w.parentWorkId !== w.workId)) &&
    ['open','assigned','in_progress','needs_review','blocked','done','cancelled'].includes(w.status) &&
    iso(w.createdAt) && iso(w.updatedAt) && w.updatedAt >= w.createdAt &&
    (w.expiresAt === null || w.expiresAt > w.createdAt), 'INVALID_WORK_ITEM');
}
