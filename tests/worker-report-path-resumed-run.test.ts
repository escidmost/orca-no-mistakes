import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CliOrca } from '../scripts/orca-no-mistakes.ts';

for (const bound of [true, false]) {
test(`a resumed run's worker report under the pipeline run is ${bound ? 'accepted' : 'unsafe without binding'}`, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'resumed-report-'));
  const pipelineRunId = `${path.basename(root)}-pipeline`;
  const evidence = path.join(homedir(), '.orca-no-mistakes', 'artifacts', pipelineRunId);
  const reportPath = path.join(evidence, 'review.json');
  const command = path.join(root, 'orca');
  try {
    await mkdir(evidence, { recursive: true });
    await writeFile(command, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const out = result => console.log(JSON.stringify({ result }));
if (args[1] === 'worker-start') out({ terminal: { handle: 'worker' } });
else if (args[1] === 'dispatch') out({ dispatch: { id: 'dispatch', status: 'dispatched' }, injected: true, preamble: 'authenticated' });
else if (args[1] === 'check' && args.includes('--wait')) {
  fs.writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({ findings: [], summary: 'Reviewed' }));
  out({ deliveryId: 'done', messages: [{ type: 'worker_done', payload: { taskId: 'task', dispatchId: 'dispatch', outcome: 'succeeded', reportPath: ${JSON.stringify(reportPath)} } }] });
} else out({ ok: true });
`);
    await chmod(command, 0o755);
    // A resume gets a fresh Orca orchestration run but keeps the pipeline run's artifacts.
    const orca = new CliOrca({ command, cwd: root, runId: `${path.basename(root)}-orca` });
    if (bound) orca.bindArtifactsRun(pipelineRunId);
    const worker = orca.startWorker('task', {
      agent: { harness: 'cursor' }, name: 'resumed-review', prompt: 'Review', reportPath,
      role: 'reviewer', stage: 'review', worktree: 'current',
    });
    if (bound) assert.equal((await worker).report.summary, 'Reviewed');
    else await assert.rejects(worker, /unsafe report path/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(evidence, { recursive: true, force: true });
  }
});
}
