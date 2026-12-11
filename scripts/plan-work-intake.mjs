import { createWorkItemPlanner } from '../src/work-intake/planner.mjs';
import { boundedJson } from '../src/work-intake/contract.mjs';
// One local JSON request on stdin; bounded read, no URLs, output file or write mode.
try {
  if (process.argv.length !== 2) throw Error('INVALID_ARGUMENTS');
  const chunks = []; let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length; if (size > 2 * 1024 * 1024) throw Error('INPUT_LIMIT'); chunks.push(chunk);
  }
  const request = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
  boundedJson(request);
  const result = createWorkItemPlanner().plan(request);
  process.stdout.write(JSON.stringify(result) + '\n');
} catch {
  process.stdout.write(JSON.stringify({version:1,mode:'dry-run',status:'held',reasonCode:'INVALID_INTAKE_REQUEST',writeAllowed:false,deliveryAllowed:false}) + '\n');
  process.exitCode = 2;
}
