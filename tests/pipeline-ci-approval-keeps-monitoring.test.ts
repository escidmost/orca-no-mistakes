import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { runCommand, type CommandRunner, type GithubAuthority } from '../scripts/github.ts'
import { DomainLedger } from '../scripts/ledger.ts'
import { GitShell, reconcileReportWithPreservedDispositions, runPipeline, type OrcaOperations, type StageReport, type WorkerLaunch } from '../scripts/orca-no-mistakes.ts'
import { PresentationPublisher, type PresentationSnapshot } from '../scripts/presentation.ts'
import { withLivePass } from './live-validation-fixture.ts'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

test('CI findings remain actionable after legacy approvals and selective fixes', () => {
  const ledger = new DomainLedger(':memory:')
  try {
    const runId = 'ci-legacy-approval'
    ledger.startRun({
      baseBranch: 'main', branch: 'feature', intent: 'Keep CI monitoring',
      policySha256: '0'.repeat(64), repoRoot: '/repo', runId, submissionCommitOid: '1'.repeat(40),
    })
    const publisher = new PresentationPublisher(ledger, runId)
    const report: StageReport = {
      findings: [
        { id: 'ci-build', action: 'auto-fix', description: 'build failed (FAILURE)', severity: 'error' },
        { id: 'ci-test', action: 'auto-fix', description: 'test failed (FAILURE)', severity: 'error' },
        { id: 'ci-cancel', action: 'ask-user', description: 'check was cancelled', severity: 'error' },
        { id: 'ci-timeout', action: 'ask-user', description: 'CI monitoring timed out', severity: 'error' },
      ],
      summary: 'CI needs attention',
    }
    publisher.publish('ci-findings', {
      actionable: 4, findings: report.findings, kind: 'findings-recorded', round: 0, stage: 'ci', total: 4,
    })
    const legacy = {
      ...publisher.current,
      sequence: publisher.current.sequence + 1,
      stages: publisher.current.stages.map((stage) => stage.id === 'ci' ? {
        ...stage,
        findings: stage.findings!.map((finding) => ({ ...finding, disposition: 'approved' as const })),
      } : stage),
    } satisfies PresentationSnapshot
    assert.deepEqual(reconcileReportWithPreservedDispositions(report, 'ci', legacy), report)
    assert.equal(ledger.recordPresentationSnapshot(runId, 'legacy-approval', legacy), true)
    const resumed = new PresentationPublisher(ledger, runId)
    resumed.publish('ci-reported-again', {
      actionable: 4, findings: report.findings, kind: 'findings-recorded', round: 1, stage: 'ci', total: 4,
    })
    resumed.publish('ci-selective-fix', {
      decision: 'fix', gateId: 'selective-fix', kind: 'gate-resolved', round: 1, stage: 'ci', targetFindingIds: ['ci-build'],
    })
    const ci = resumed.current.stages.find((stage) => stage.id === 'ci')!
    assert.equal(ci.openFindings, 4)
    assert.ok(ci.findings!.slice(-4).every((finding) => finding.disposition === 'open'))
    assert.deepEqual(reconcileReportWithPreservedDispositions(report, 'ci', resumed), report)
  } finally {
    ledger.close()
  }
})

test('CI approval of an unchanged failure keeps monitoring until the PR merges', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'onm-ci-approval-'))
  const repo = path.join(temp, 'repo')
  const remote = path.join(temp, 'origin.git')
  const priorHome = process.env.ORCA_NO_MISTAKES_HOME
  let ledger: DomainLedger | undefined
  try {
    process.env.ORCA_NO_MISTAKES_HOME = path.join(temp, 'home')
    await mkdir(repo)
    git(temp, '-c', 'init.templateDir=', 'init', '--bare', '-b', 'main', remote)
    git(repo, '-c', 'init.templateDir=', 'init', '-b', 'main')
    git(repo, 'config', 'user.email', 'test@example.com')
    git(repo, 'config', 'user.name', 'Test User')
    await writeFile(path.join(repo, 'file.txt'), 'base\n')
    git(repo, 'add', 'file.txt')
    git(repo, 'commit', '-m', 'base')
    git(repo, 'remote', 'add', 'origin', remote)
    git(repo, 'push', '-u', 'origin', 'main')
    git(repo, 'switch', '-c', 'feature')
    await writeFile(path.join(repo, 'file.txt'), 'candidate\n')
    git(repo, 'commit', '-am', 'candidate')
    const repoRoot = await realpath(repo)
    const candidate = git(repo, 'rev-parse', 'HEAD')
    const base = git(repo, 'rev-parse', 'origin/main')
    const destination = 'https://github.com/owner/repo.git'
    const runner: CommandRunner = (executable, args, options) => {
      if (args[0] === 'config' && args[1] === '--get-regexp') return Promise.resolve({ code: 1, stderr: '', stdout: '' })
      return runCommand(executable, args.map((arg) => arg === destination ? remote : arg), options)
    }
    ledger = new DomainLedger({ repositoryPath: repoRoot })
    const runId = 'run-ci-no-change'
    const summary = 'Infrastructure outage; no code change is needed'
    const launches: WorkerLaunch[] = []
    const questions: string[] = []
    let index = 0
    let rerunPassed = false
    let checkObservations = 0
    const orca: OrcaOperations = {
      createRun: async () => runId,
      createTask: async () => `task-${++index}`,
      startWorker: async (taskId, launch) => {
        launches.push(launch)
        return {
          dispatchId: `dispatch-${++index}`, taskId,
          report: withLivePass(launch, { findings: [], summary: launch.role === 'fixer' ? summary : `${launch.stage} passed` }),
          terminalHandle: `term-${index}`,
          worktreeId: launch.worktree === 'new-child' ? `worktree-${index}` : undefined,
          worktreePath: launch.worktree === 'new-child' ? '/fake-ci-fixer' : undefined,
        }
      },
      finishWorker: async (worker) => { worker.shutdownConfirmed = true },
      removeWorktree: async () => {},
      completeTask: async () => {},
      createGate: async (_task, question, options) => {
        questions.push(question)
        assert.deepEqual(options, ['approve', 'fix', 'stop'])
        assert.match(question, /fixer-no-change/)
        assert.ok(question.includes(summary))
        assert.equal(launches.filter((launch) => launch.role === 'fixer').length, questions.length)
        assert.equal(checkObservations, questions.length * 2)
        assert.ok(questions.length <= 2, 'unchanged failures must reach a new gate')
        assert.equal(git(repo, 'rev-parse', 'HEAD'), candidate)
        return `ci-approval-gate-${questions.length}`
      },
      waitForGate: async () => { rerunPassed = questions.length === 2; return 'approve' },
      resolveGate: async () => {},
      setWorktreeStatus: async () => {},
      notifyPullRequestReady: async () => {},
    }
    let pullRequest: Record<string, unknown> | null = null
    const authority = {
      observeRepository: async () => ({ id: 'R_repo', nodeId: 'RN_repo' }),
      observePullRequests: async () => ({ exact: pullRequest, nearMatches: [] }),
      observePullRequestChecks: async () => {
        checkObservations += 1
        const observation = {
          baseRefOid: base,
          checks: [{ bucket: rerunPassed ? 'pass' : 'fail', conclusion: rerunPassed ? 'SUCCESS' : 'FAILURE', kind: 'check-run', name: 'build', status: 'COMPLETED', url: 'https://github.com/owner/repo/actions/runs/1/job/2' }],
          draft: false, headOid: candidate, mergeable: 'MERGEABLE', number: 80, state: pullRequest!.state,
        }
        if (rerunPassed) pullRequest = { ...pullRequest!, state: 'MERGED' }
        return observation
      },
      createPullRequest: async ({ body, title }: { body: string; title: string }) => {
        pullRequest = {
          baseBranch: 'main', baseOid: base, baseRepositoryId: 'R_repo', baseRepositoryNodeId: 'RN_repo',
          body, draft: false, headBranch: 'feature', headOid: candidate, headRepositoryId: 'R_repo',
          headRepositoryNodeId: 'RN_repo', id: 'PR_node', number: 80, state: 'OPEN', title,
          url: 'https://github.com/owner/repo/pull/80',
        }
      },
      readActionsJobLog: async () => 'Infrastructure unavailable',
      observeIssueComments: async () => [],
      createIssueComment: async () => {},
      updateIssueComment: async () => {},
      updatePullRequest: async ({ body, title }: { body: string; title: string }) => { pullRequest = { ...pullRequest!, body, title } },
    } as unknown as GithubAuthority
    ledger.setRepositoryPublicationRoute({
      actorId: 'A_actor', actorLogin: 'owner', actorNodeId: 'AN_actor', backend: 'gh', backendVersion: 'test',
      baseBranch: 'main', baseRepositoryId: 'R_repo', baseRepositoryName: 'owner/repo', baseRepositoryNodeId: 'RN_repo',
      credentialSource: 'GH_TOKEN', forgeHost: 'github.com', headBranch: 'feature', headOwner: 'owner',
      headRepositoryId: 'R_repo', headRepositoryName: 'owner/repo', headRepositoryNodeId: 'RN_repo',
      networkRootRepositoryId: 'R_repo', observedAt: '2026-09-02T00:00:00.000Z', repoRoot,
    })
    const shell = new GitShell({ repo: repoRoot })
    Object.assign(shell, { headOf: async () => candidate, anchorRecoveryRef: async () => {} })
    const result = await runPipeline({
      ciClock: { sleep: async () => {} }, githubAuthority: authority,
      intent: 'ONM-105: Handle unchanged CI fixer results',
      publicationDestination: destination, publicationRunner: runner,
    }, orca, shell, ledger)
    assert.equal(result.verdict, 'passed')
    assert.equal(questions.length, 2, 'approval alone cannot settle failing CI')
    assert.deepEqual(launches.filter((launch) => launch.role === 'fixer').map((launch) => launch.stage), ['ci', 'ci'])
    const evidence = ledger.listEvidence(runId).filter((row) => row.stage_id === 'ci')
    assert.deepEqual(evidence.map((row) => row.round_index), [0, 1, 2, 3, 4])
    assert.equal(evidence[1]!.worker_identity, 'coordinator:fixer-no-change')
    assert.equal(evidence[1]!.exit_code, 1)
    assert.equal(evidence[2]!.exit_code, 1, 'the same check still fails after approval')
    assert.equal(evidence[4]!.exit_code, 0)
    assert.ok(evidence.every((row) => row.candidate_commit_oid === candidate))
    assert.deepEqual(ledger.listGateAudit(runId).filter((audit) => audit.gate_id.startsWith('ci-approval-gate-')).map((audit) => audit.decision), ['approve', 'approve'])
    assert.equal(JSON.parse(ledger.remoteReceipt(runId, 'pull-request-binding')!.receipt_json).state, 'merged')
    assert.ok(!ledger.listGateAudit(runId).some((audit) => audit.stage_id === 'ci' && audit.gate_id.endsWith(':preserved-approval')))
    const firstApproval = ledger.listPresentationSnapshots(runId).find((snapshot) => snapshot.transition.kind === 'gate-resolved' && snapshot.transition.gateId === 'ci-approval-gate-1')!
    assert.ok(firstApproval.stages.find((stage) => stage.id === 'ci')!.findings!.every((finding) => finding.disposition === 'open'))
    assert.doesNotThrow(() => ledger!.verifyRetainedCompletionAttestation(result.completionAttestation!))
  } finally {
    ledger?.close()
    if (priorHome === undefined) delete process.env.ORCA_NO_MISTAKES_HOME
    else process.env.ORCA_NO_MISTAKES_HOME = priorHome
    await rm(temp, { force: true, recursive: true })
  }
})
