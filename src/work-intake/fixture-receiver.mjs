import { createPublicKey, createHash, verify } from 'node:crypto';
import { canonical, demand, exact, uuid, iso, digest, boundedJson, assertWorkItem, proposedId } from './contract.mjs';
export const EVENT_DOMAIN = 'Bittrees Work Item Event v1\n';
const ISSUER = 'https://crm.bittrees.org', AUDIENCE = 'https://workflow.bittrees.org';

/** In-memory fixture only; no server, outbox, CRM, Workflow or Roles adapter. */
export function createWorkEventFixtureReceiver({ publicKeyPem, clock = Date.now }) {
  demand(typeof publicKeyPem === 'string' && publicKeyPem.startsWith('-----BEGIN PUBLIC KEY-----'), 'INVALID_PIN');
  const key = createPublicKey(publicKeyPem); demand(key.asymmetricKeyType === 'ed25519', 'INVALID_PIN');
  const keyId = createHash('sha256').update(key.export({type:'spki',format:'der'})).digest('hex');
  const events = new Map(), revisions = new Map(), runs = new Map(), latestRevision = new Map();
  function receive(envelope) {
    boundedJson(envelope, 128 * 1024);
    demand(exact(envelope,['event','signature','keyId']) && envelope.keyId === keyId, 'UNKNOWN_KEY');
    const e = envelope.event;
    demand(exact(e,['version','eventId','eventType','workId','workRevision','occurredAt','issuer','audience','payloadDigest','payload','issuedAt','expiresAt']) &&
      e.version === 1 && uuid(e.eventId) && ['work.created','work.assigned'].includes(e.eventType) &&
      e.issuer === ISSUER && e.audience === AUDIENCE && iso(e.occurredAt), 'INVALID_EVENT');
    demand(typeof envelope.signature === 'string' && /^[A-Za-z0-9+/]{86}==$/.test(envelope.signature), 'INVALID_SIGNATURE');
    const signature = Buffer.from(envelope.signature,'base64');
    demand(signature.toString('base64') === envelope.signature && verify(null,Buffer.from(EVENT_DOMAIN + canonical(e)),key,signature), 'INVALID_SIGNATURE');
    demand(e.payloadDigest === digest(e.payload) && exact(e.payload,['workItem','autoStart']) && typeof e.payload.autoStart === 'boolean', 'INVALID_PAYLOAD');
    const w = e.payload.workItem; assertWorkItem(w);
    const now = clock();
    demand(Number.isSafeInteger(now) && now >= 0 && Number.isSafeInteger(e.issuedAt) && Number.isSafeInteger(e.expiresAt) &&
      e.issuedAt <= now && now - e.issuedAt <= 15 * 60 * 1000 && e.expiresAt > now && e.expiresAt > e.issuedAt &&
      e.expiresAt - e.issuedAt <= 24 * 60 * 60 * 1000 && Date.parse(e.occurredAt) <= e.issuedAt &&
      Date.parse(w.createdAt) <= e.issuedAt && Date.parse(w.updatedAt) <= e.issuedAt, 'STALE_EVENT');
    demand(w.expiresAt === null || Date.parse(w.expiresAt) > now, 'EXPIRED_WORK_ITEM');
    demand(e.workId === w.workId && e.workRevision === w.revision &&
      (e.eventType === 'work.assigned' ? w.status === 'assigned' : w.status === 'open'), 'WORK_BINDING_MISMATCH');
    const eventDigest = digest(e), prior = events.get(e.eventId);
    if (prior) { demand(prior.eventDigest === eventDigest, 'EVENT_CONFLICT'); return structuredClone(prior.receipt); }
    demand(events.size < 256, 'FIXTURE_LIMIT');
    demand(!latestRevision.has(w.workId) || w.revision >= latestRevision.get(w.workId), 'WORK_REVISION_STALE');
    const revisionKey = `${w.workId}:${w.revision}`, workDigest = digest(w);
    demand(!revisions.has(revisionKey) || revisions.get(revisionKey) === workDigest, 'WORK_REVISION_CONFLICT');
    const triggerEligible = e.eventType === 'work.assigned' || e.payload.autoStart === true;
    const runKey = `${w.workId}:${w.requiredRole.workflowRevision}`;
    const binding = digest({sourceRef:w.sourceRef,projectId:w.projectId,ownerId:w.ownerId,requiredRole:w.requiredRole,
      acceptanceCriteria:w.acceptanceCriteria,riskClass:w.riskClass,reviewMode:w.reviewMode});
    const existing = runs.get(runKey);
    demand(!existing || existing.binding === binding, 'WORKFLOW_BINDING_CONFLICT');
    const fixtureRunRef = triggerEligible ? existing?.id ?? proposedId('fixture-run',runKey) : null;
    const receipt = {version:1,mode:'fixture-only',eventId:e.eventId,workId:w.workId,workRevision:w.revision,
      payloadDigest:e.payloadDigest,status:'fixture-accepted',triggerEligible,fixtureRunRef,writeAllowed:false,deliveryAllowed:false};
    revisions.set(revisionKey,workDigest);
    latestRevision.set(w.workId,w.revision);
    if (triggerEligible) runs.set(runKey,{id:fixtureRunRef,binding});
    events.set(e.eventId,{eventDigest,receipt:structuredClone(receipt)});
    return receipt;
  }
  return {receive,keyId};
}
