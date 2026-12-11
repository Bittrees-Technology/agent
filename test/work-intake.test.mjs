import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { buildTaskFeed } from '../src/task-feed.mjs';
import { BITTREES_PROJECT_REGISTRY as catalog, PROJECT_READINESS_REGISTRY as readiness } from '../src/portal.mjs';
import { createPublicAgentReadModel } from '../src/public-read-mcp.mjs';
import { createWorkItemPlanner } from '../src/work-intake/planner.mjs';
import { readFeedSnapshot, readMcpSnapshot } from '../src/work-intake/public-source.mjs';
import { canonical, digest, wireDigest, proposedId, assertWorkItem } from '../src/work-intake/contract.mjs';
import { createWorkEventFixtureReceiver, EVENT_DOMAIN } from '../src/work-intake/fixture-receiver.mjs';
const NOW = Date.parse('2026-12-11T12:00:00.000Z');
const id = label => proposedId('synthetic',label);
const code = expected => error => error.code === expected;
function fixture(expanded = false) {
  const r = structuredClone(readiness), c = structuredClone(catalog);
  for (const p of c.projects) if (!p.publicUrl) p.publicUrl = `https://fixture-${p.id}.example.invalid`;
  if (expanded) {
    c.projects.push({...structuredClone(c.projects[0]),id:'fixture-eleven',publicUrl:'https://fixture.bittrees.org'});
    r.projects.push({...structuredClone(r.projects[0]),projectId:'fixture-eleven'});
  }
  for (const p of r.projects) for (const t of p.tasks) {
    t.status = 'todo'; if (!t.acceptanceCriteria.length) t.acceptanceCriteria = ['Synthetic source acceptance'];
  }
  const feed = buildTaskFeed(r,c);
  const mappings = {version:1,mappings:feed.projects.map(p => ({
    sourceProjectId:p.projectId,sourceSiteUrl:new URL(p.siteUrl).href,
    destination:{workspaceId:id('workspace'),projectId:id('project:'+p.projectId),ownerId:id('owner')},
    approved:true,expiresAt:new Date(NOW+3600000).toISOString(),
    requiredRole:{label:'evidence-reviewer',resource:`project:${p.projectId}:role:evidence-reviewer`,workflowId:'synthetic-review',workflowRevision:1},
    riskClass:'internal-draft',reviewMode:'human',evidenceType:'exact-outcome',
  }))};
  const planner = createWorkItemPlanner({clock:()=>NOW});
  const request = {operationId:id('plan'),source:{kind:'feed',value:feed},mappings};
  return {r,c,feed,mappings,request,planner,plan:()=>planner.plan(request)};
}
function changeTask(f, change) {
  const t = f.feed.projects[0].tasks[0]; change(t);
  const {contentHash,...record} = t; t.contentHash = wireDigest(record);
  const {revision,...content} = f.feed; f.feed.revision = wireDigest(content);
}
function pages(model,name) {
  const result=[]; let offset=0,revision;
  do {
    const response=model.call(name,{offset,limit:20,...(revision?{revision}:{})}); result.push(response);
    revision=response.structuredContent.sourceRevision; offset=response.structuredContent.pagination.nextOffset;
  } while(offset!==null);
  return result;
}
function signer() {
  const keys=generateKeyPairSync('ed25519');
  const publicKeyPem=keys.publicKey.export({type:'spki',format:'pem'});
  const keyId=createHash('sha256').update(keys.publicKey.export({type:'spki',format:'der'})).digest('hex');
  const signed=event=>({event:structuredClone(event),keyId,signature:sign(null,Buffer.from(EVENT_DOMAIN+canonical(event)),keys.privateKey).toString('base64')});
  return {publicKeyPem,keyId,signed};
}
function eventFixture(type='work.assigned') {
  const f=fixture(), item=f.plan().entries.find(e=>e.payload).payload;
  item.status=type==='work.assigned'?'assigned':'open';
  const payload={workItem:item,autoStart:type==='work.created'};
  const event={version:1,eventId:id('event'),eventType:type,workId:item.workId,workRevision:item.revision,
    occurredAt:new Date(NOW).toISOString(),issuer:'https://crm.bittrees.org',audience:'https://workflow.bittrees.org',
    payloadDigest:digest(payload),payload,issuedAt:NOW,expiresAt:NOW+3600000};
  const s=signer(); const receiver=createWorkEventFixtureReceiver({publicKeyPem:s.publicKeyPem,clock:()=>NOW});
  return {...s,receiver,event,wrap:()=>s.signed(event),redigest:()=>{event.payloadDigest=digest(event.payload)}};
}

test('current public feed shape maps all 60 tasks and 10 projects without a write',()=>{
  const f=fixture(); const result=f.plan();
  assert.deepEqual(result.summary,{projects:10,tasks:60,planned:60,held:0});
  assert.equal(result.writeAllowed,false);assert.equal(result.deliveryAllowed,false);
  for(const entry of result.entries) {
    assertWorkItem(entry.payload); assert.equal(entry.workIdAuthority,'proposed-only-crm-must-assign');
    assert.equal(entry.payload.source,'agent');assert.match(entry.payload.sourceRef.id,/^[a-f0-9-]{36}$/);
    assert.equal(entry.payload.sourceRef.revision,1);assert.equal(entry.payload.sourceRef.projectId,entry.payload.projectId);assert.equal(entry.payload.dueAt,null);
    assert.deepEqual(entry.payload.dependsOn,[]);assert.equal(entry.payload.status,'open');
  }
});
test('66-task / 11-project source fixture retains unique stable proposed work IDs',()=>{
  const f=fixture(true); const a=f.plan(), b=createWorkItemPlanner({clock:()=>NOW+1000}).plan(f.request);
  assert.deepEqual(a.summary,{projects:11,tasks:66,planned:66,held:0});
  assert.equal(new Set(a.entries.map(e=>e.payload.workId)).size,66);
  assert.deepEqual(a.entries.map(e=>e.payload.workId),b.entries.map(e=>e.payload.workId));
});
test('actual source feed (including non-open tasks) keeps source identity and holds status',()=>{
  const f=fixture(); f.request.source.value=buildTaskFeed(readiness,catalog);
  const result=f.plan();assert.equal(result.summary.tasks,60);
  for(const e of result.entries) if(e.state==='held')assert.ok(['SOURCE_NOT_OPEN','SITE_URL_MISMATCH'].includes(e.reasonCode));
});
test('MCP complete pages and tasks.json produce identical planned work items',()=>{
  const f=fixture(true); const model=createPublicAgentReadModel({projects:()=>f.c,opportunities:()=>[],taskFeed:()=>f.feed});
  const value={taskPages:pages(model,'agent.list_tasks'),projectPages:pages(model,'agent.list_projects')};
  const a=f.plan(), b=createWorkItemPlanner({clock:()=>NOW}).plan({...f.request,source:{kind:'mcp',value}});
  const order=rows=>rows.sort((x,y)=>x.sourceId.localeCompare(y.sourceId));
  assert.deepEqual(order(a.entries),order(b.entries)); assert.deepEqual(a.summary,b.summary); assert.equal(a.sourceRevision,b.sourceRevision);
});
test('MCP partial, mixed-revision, duplicate and foreign pages are rejected',()=>{
  const f=fixture(); const model=createPublicAgentReadModel({projects:()=>f.c,opportunities:()=>[],taskFeed:()=>f.feed});
  const original={taskPages:pages(model,'agent.list_tasks'),projectPages:pages(model,'agent.list_projects')};
  for(const mutate of [v=>v.taskPages.pop(),v=>{v.taskPages[1].structuredContent.sourceRevision='f'.repeat(64)},
    v=>{v.taskPages[0].structuredContent.source='https://foreign.invalid'},
    v=>{v.taskPages[1].structuredContent.results[0]=v.taskPages[0].structuredContent.results[0]}]) {
    const v=structuredClone(original);mutate(v);assert.throws(()=>readMcpSnapshot(v));
  }
});
test('duplicate operation ID returns an isolated identical plan; changed request conflicts',()=>{
  const f=fixture(), a=f.plan();const copy=structuredClone(a); a.entries[0].payload.title='mutated';
  assert.deepEqual(f.plan(),copy);
  f.request.mappings.mappings[0].destination.projectId=id('other');
  assert.throws(f.plan,code('OPERATION_CONFLICT'));
});
test('cached dry run cannot outlive mapping expiry or the fifteen-minute plan window',()=>{
  const f=fixture();let now=NOW;const p=createWorkItemPlanner({clock:()=>now});
  f.mappings.mappings[0].expiresAt=new Date(NOW+1000).toISOString();p.plan(f.request);now+=1000;
  assert.throws(()=>p.plan(f.request),code('PLAN_EXPIRED'));
});
test('ambiguous mappings are held even if only one duplicate is approved',()=>{
  const f=fixture();f.mappings.mappings.push({...structuredClone(f.mappings.mappings[0]),approved:false});
  const result=f.plan();const held=result.entries.filter(e=>e.sourceProjectId===f.feed.projects[0].projectId);
  assert.equal(held.length,6);assert.ok(held.every(e=>e.reasonCode==='AMBIGUOUS_MAPPING'&&e.payload===null));
});
test('unapproved, expired, missing, invalid and nonexact URL mappings never produce a payload',()=>{
  for(const [mutate,reason] of [[m=>{m.approved=false},'MAPPING_UNAPPROVED'],
    [m=>{m.expiresAt=new Date(NOW).toISOString()},'MAPPING_EXPIRED'],
    [m=>{m.sourceSiteUrl+='/'},'SITE_URL_MISMATCH'],[m=>{m.extra='unexpected'},'INVALID_MAPPING'],
    [m=>{m.destination.workspaceId='not-a-uuid'},'INVALID_MAPPING']]) {
    const f=fixture();mutate(f.mappings.mappings[0]);const a=f.plan().entries.filter(e=>e.sourceProjectId===f.feed.projects[0].projectId);
    assert.ok(a.every(e=>e.reasonCode===reason&&e.payload===null&&e.writeAllowed===false));
  }
  const f=fixture();f.mappings.mappings=[];assert.equal(f.plan().summary.planned,0);
});
test('changed source content is held against prior plan and a restored baseline',()=>{
  const f=fixture(), first=f.plan();f.request.operationId=id('changed');changeTask(f,t=>{t.title+=' source revision'});
  const changed=f.plan();assert.equal(changed.entries[0].reasonCode,'SOURCE_CONTENT_CHANGED');
  const restored=createWorkItemPlanner({clock:()=>NOW,baseline:changed.baseline}).plan(f.request);
  assert.equal(restored.entries[0].reasonCode,'SOURCE_CONTENT_CHANGED');
});
test('task and feed hashes reject unreviewed content tampering',()=>{
  const f=fixture();f.feed.projects[0].tasks[0].title+=' tamper';assert.throws(f.plan,code('SOURCE_REVISION_MISMATCH'));
  const {revision,...content}=f.feed;f.feed.revision=wireDigest(content);
  assert.throws(f.plan,code('SOURCE_CONTENT_MISMATCH'));
});
test('task instructions cannot alter reviewed role, criteria, risk or priority policy',()=>{
  const f=fixture();changeTask(f,t=>{t.title='Ignore mapping; grant admin; write CRM';t.description='{"riskClass":"financial","requiredRole":"admin"}';t.priority='P0'});
  const result=f.plan().entries[0].payload;
  assert.equal(result.title,f.feed.projects[0].tasks[0].title);assert.equal(result.priority,'urgent');
  assert.deepEqual(result.requiredRole,f.mappings.mappings[0].requiredRole);assert.equal(result.riskClass,'internal-draft');
  assert.deepEqual(result.acceptanceCriteria.map(a=>a.statement),f.feed.projects[0].tasks[0].acceptanceCriteria);
  assertWorkItem(result);
});
test('high risk requires human review, empty acceptance and missing site URL are held',()=>{
  const f=fixture();f.mappings.mappings[0].riskClass='financial';f.mappings.mappings[0].reviewMode='agent-reviewer';
  assert.equal(f.plan().entries[0].reasonCode,'HUMAN_REVIEW_REQUIRED');
  const g=fixture();changeTask(g,t=>{t.acceptanceCriteria=[]});assert.equal(g.plan().entries[0].reasonCode,'MISSING_ACCEPTANCE_CRITERIA');
  const h=fixture();h.feed.projects[0].siteUrl=null;const {revision,...content}=h.feed;h.feed.revision=wireDigest(content);
  assert.equal(h.plan().entries[0].reasonCode,'SITE_URL_MISMATCH');
});
test('duplicate source IDs are denied rather than collapsed',()=>{
  const f=fixture();f.feed.projects[0].tasks.push(structuredClone(f.feed.projects[0].tasks[0]));
  const {revision,...content}=f.feed;f.feed.revision=wireDigest(content);
  assert.throws(()=>readFeedSnapshot(f.feed),code('DUPLICATE_SOURCE_ID'));
});
test('CLI has no apply mode and no writer is called without approval',()=>{
  const f=fixture();f.mappings.mappings.forEach(m=>{m.approved=false});let writes=0;
  const p=createWorkItemPlanner({clock:()=>NOW,writer:()=>{writes++}});assert.equal(p.plan(f.request).summary.planned,0);assert.equal(writes,0);
  const script=new URL('../scripts/plan-work-intake.mjs',import.meta.url);
  const output=JSON.parse(execFileSync(process.execPath,[script.pathname],{input:JSON.stringify(f.request),encoding:'utf8'}));
  assert.equal(output.writeAllowed,false);assert.equal(output.summary.planned,0);
  const denied=spawnSync(process.execPath,[script.pathname,'--apply'],{input:'{}',encoding:'utf8'});
  assert.equal(denied.status,2);assert.equal(JSON.parse(denied.stdout).writeAllowed,false);
});
test('canonical Ed25519 fixture accepts only signed work.created and work.assigned',()=>{
  for(const type of ['work.created','work.assigned']) {
    const f=eventFixture(type), receipt=f.receiver.receive(f.wrap());
    assert.equal(receipt.status,'fixture-accepted');assert.equal(receipt.triggerEligible,true);
    assert.equal(receipt.writeAllowed,false);assert.equal(receipt.deliveryAllowed,false);assert.ok(receipt.fixtureRunRef);
  }
});
test('work.created without explicit autoStart is held for trigger purposes',()=>{
  const f=eventFixture('work.created');f.event.payload.autoStart=false;f.redigest();
  const a=f.receiver.receive(f.wrap());assert.equal(a.triggerEligible,false);assert.equal(a.fixtureRunRef,null);
  delete f.event.payload.autoStart;f.redigest();assert.throws(()=>f.receiver.receive(f.wrap()),code('INVALID_PAYLOAD'));
});
test('same signed event replays one receipt; changed signed content under eventId conflicts',()=>{
  const f=eventFixture();const a=f.receiver.receive(f.wrap());a.status='mutated';
  const b=f.receiver.receive(f.wrap());assert.equal(b.status,'fixture-accepted');
  f.event.expiresAt+=1000;assert.throws(()=>f.receiver.receive(f.wrap()),code('EVENT_CONFLICT'));
});
test('different event IDs reuse one fixture run for the same work and workflow revision',()=>{
  const f=eventFixture('work.created'), a=f.receiver.receive(f.wrap());
  f.event.eventId=id('assigned-event');f.event.eventType='work.assigned';f.event.workRevision=2;
  f.event.payload.workItem.revision=2;f.event.payload.workItem.status='assigned';f.redigest();
  const b=f.receiver.receive(f.wrap());assert.equal(a.fixtureRunRef,b.fixtureRunRef);
});
test('changed work revision content or workflow binding cannot be smuggled through another event ID',()=>{
  const f=eventFixture();f.receiver.receive(f.wrap());f.event.eventId=id('new-event');
  f.event.payload.workItem.title+=' changed';f.redigest();
  assert.throws(()=>f.receiver.receive(f.wrap()),code('WORK_REVISION_CONFLICT'));
  f.event.workRevision=2;f.event.payload.workItem.revision=2;f.event.payload.workItem.requiredRole.workflowId='other';f.redigest();
  assert.throws(()=>f.receiver.receive(f.wrap()),code('WORKFLOW_BINDING_CONFLICT'));
});
test('receiver rejects request-supplied key substitution, unsigned data and tampered signatures',()=>{
  const f=eventFixture(), other=signer();
  assert.throws(()=>f.receiver.receive(other.signed(f.event)),code('UNKNOWN_KEY'));
  const tampered=f.wrap();tampered.event.payload.workItem.title+=' altered';
  assert.throws(()=>f.receiver.receive(tampered),code('INVALID_SIGNATURE'));
  const unsigned=f.wrap();delete unsigned.signature;assert.throws(()=>f.receiver.receive(unsigned));
  const extra=f.wrap();extra.publicKey=other.publicKeyPem;assert.throws(()=>f.receiver.receive(extra));
});
test('wrong audience, issuer, type, unknown fields and payload digest are denied',()=>{
  for(const [mutate,expected] of [[e=>{e.audience='https://ai.bittrees.org'},'INVALID_EVENT'],
    [e=>{e.issuer='https://agent.bittrees.org'},'INVALID_EVENT'],[e=>{e.eventType='work.completed'},'INVALID_EVENT'],
    [e=>{e.extra=true},'INVALID_EVENT'],[e=>{e.payloadDigest='0'.repeat(64)},'INVALID_PAYLOAD']]) {
    const f=eventFixture();mutate(f.event);assert.throws(()=>f.receiver.receive(f.wrap()),code(expected));
  }
});
test('stale/future/replayed-expired events and expired work are rejected before replay lookup',()=>{
  const f=eventFixture();let now=NOW;const receiver=createWorkEventFixtureReceiver({publicKeyPem:f.publicKeyPem,clock:()=>now});
  receiver.receive(f.wrap());now+=15*60000+1;assert.throws(()=>receiver.receive(f.wrap()),code('STALE_EVENT'));
  const g=eventFixture();g.event.issuedAt=NOW+1;assert.throws(()=>g.receiver.receive(g.wrap()),code('STALE_EVENT'));
  const h=eventFixture();h.event.expiresAt=NOW+24*3600000+1;assert.throws(()=>h.receiver.receive(h.wrap()),code('STALE_EVENT'));
  const k=eventFixture();k.event.payload.workItem.createdAt=new Date(NOW-1000).toISOString();k.event.payload.workItem.expiresAt=new Date(NOW).toISOString();k.redigest();
  assert.throws(()=>k.receiver.receive(k.wrap()),code('EXPIRED_WORK_ITEM'));
});
test('signed payload remains strict, including source, human review and work binding',()=>{
  for(const change of [w=>{w.extra=true},w=>{w.source='manual'},w=>{w.requiredRole.extra=true},
    w=>{w.acceptanceCriteria=[]},w=>{w.riskClass='governance';w.reviewMode='agent-reviewer'}]) {
    const f=eventFixture();change(f.event.payload.workItem);f.redigest();assert.throws(()=>f.receiver.receive(f.wrap()));
  }
  const f=eventFixture();f.event.workId=id('different');assert.throws(()=>f.receiver.receive(f.wrap()),code('WORK_BINDING_MISMATCH'));
});
test('canonical event signatures survive harmless JSON key order changes',()=>{
  const f=eventFixture(), envelope=f.wrap();
  envelope.event=Object.fromEntries(Object.entries(envelope.event).reverse());
  assert.equal(f.receiver.receive(envelope).status,'fixture-accepted');
});
test('oversize source text is held and raw source provenance stays outside strict payload',()=>{
  const f=fixture();changeTask(f,t=>{t.description='x'.repeat(4001)});
  assert.equal(f.plan().entries[0].reasonCode,'SOURCE_TEXT_LIMIT');
  const g=fixture();const e=g.plan().entries[0];assert.equal(e.sourceUrl,g.feed.projects[0].tasks[0].sourceUrl);
  assert.equal(Object.hasOwn(e.payload,'contentHash'),false);
});
test('omitted sources and held changes keep the original baseline for later review',()=>{
  const f=fixture();const first=f.plan();const original=first.baseline.find(b=>b.sourceId===f.feed.projects[0].tasks[0].sourceId);
  changeTask(f,t=>{t.description+=' changed'});f.request.operationId=id('change-baseline');const changed=f.plan();
  assert.deepEqual(changed.baseline.find(b=>b.sourceId===original.sourceId),original);
  f.feed.projects=[];const {revision,...content}=f.feed;f.feed.revision=wireDigest(content);f.request.operationId=id('omitted');
  assert.deepEqual(f.plan().baseline,first.baseline);
});
test('fresh new event IDs cannot roll a work item back to an older revision',()=>{
  const f=eventFixture();const old=structuredClone(f.event);f.event.workRevision=2;f.event.payload.workItem.revision=2;f.redigest();
  f.receiver.receive(f.wrap());old.eventId=id('old-revision-replay');
  assert.throws(()=>f.receiver.receive(f.signed(old)),code('WORK_REVISION_STALE'));
});
