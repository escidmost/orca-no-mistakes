import assert from 'node:assert/strict'
import { withLivePass } from './live-validation-fixture.ts'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { PIPELINE_STEPS } from '../scripts/config.ts'
import { runCommand, type CommandRunner, type GithubAuthority, type GithubPullRequestObservation } from '../scripts/github.ts'
import { DomainLedger, repositoryIdentityFingerprint } from '../scripts/ledger.ts'
import { GitShell, runPipeline, type OrcaOperations } from '../scripts/orca-no-mistakes.ts'
import { bindPullRequest, PullRequestBindingError } from '../scripts/pull-request.ts'

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

type Scenario = {
  eightStage?: boolean
  failOncePollingMerge?: boolean
  failingChecksFirst?: boolean
  repairFailingCheck?: boolean
  reviewBotComment?: boolean
  crashAfterRepair?: boolean
}

async function runScenario(scenario: Scenario) {
  const temp = await mkdtemp(path.join(tmpdir(), 'onm-ci-rounds-'))
  const repo = path.join(temp, 'repo')
  const remote = path.join(temp, 'origin.git')
  const priorHome = process.env.ORCA_NO_MISTAKES_HOME
  let ledger: DomainLedger | undefined
  try {
    process.env.ORCA_NO_MISTAKES_HOME = path.join(temp, 'home')
    await mkdir(repo)
    execFileSync('git', ['-c', 'init.templateDir=', 'init', '--bare', '-b', 'main', remote])
    execFileSync('git', ['-c', 'init.templateDir=', 'init', '-b', 'main', repo])
    git(repo, 'config', 'user.email', 'test@example.com')
    git(repo, 'config', 'user.name', 'Test User')
    await writeFile(path.join(repo, 'file.txt'), 'base\n')
    git(repo, 'add', 'file.txt')
    if (scenario.reviewBotComment) {
      await mkdir(path.join(repo, '.orca'))
      await writeFile(path.join(repo, '.orca', 'no-mistakes.yaml'), 'ci:\n  review_bot_comments: true\n  instructions: Keep repairs minimal.\n')
      git(repo, 'add', '.orca/no-mistakes.yaml')
    }
    git(repo, 'commit', '-m', 'base')
    git(repo, 'remote', 'add', 'origin', remote)
    git(repo, 'push', '-u', 'origin', 'main')
    git(repo, 'switch', '-c', 'feature')
    await writeFile(path.join(repo, 'file.txt'), 'candidate\n')
    git(repo, 'commit', '-am', 'candidate')
    const repoRoot = await realpath(repo)
    const candidate = git(repo, 'rev-parse', 'HEAD')
    const repairs = scenario.repairFailingCheck === true || scenario.reviewBotComment === true
    // The CI fixer's commit, prepared off-branch so the fake worker can hand it back.
    await writeFile(path.join(repo, 'file.txt'), 'repaired\n')
    const repaired = git(repo, 'commit-tree', git(repo, 'write-tree'), '-p', candidate, '-m', 'fix: repair build')
    git(repo, 'checkout', '--', 'file.txt')
    const base = git(repo, 'rev-parse', 'origin/main')
    const destination = 'https://github.com/owner/repo.git'
    const runner: CommandRunner = (executable, args, options) => {
      if (args[0] === 'config' && args[1] === '--get-regexp') return Promise.resolve({ code: 1, stderr: '', stdout: '' })
      return runCommand(executable, args.map((arg) => arg === destination ? remote : arg), options)
    }
    ledger = new DomainLedger({ repositoryPath: repoRoot })
    let task = 0
    let dispatch = 0
    let gateWaits = 0
    const taskStages = new Map<string, string>()
    let crashed = false
    const launches: { candidate: string; prompt: string; role: string; stage: string }[] = []
    const orca: OrcaOperations = {
      createRun: async () => 'run-ci-rounds',
      createTask: async (spec) => {
        const taskId = `task-${++task}`
        taskStages.set(taskId, spec.match(/^\[([^\]]+)\]/)?.[1] ?? '')
        return taskId
      },
      startWorker: async (taskId, launch) => {
        if (scenario.crashAfterRepair && !crashed && launch.stage === 'review' && git(repo, 'rev-parse', 'HEAD') === repaired) {
          crashed = true
          throw new Error('simulated crash after CI repair')
        }
        return (launches.push({ candidate: git(repo, 'rev-parse', 'HEAD'), prompt: launch.prompt, role: launch.role, stage: launch.stage }), {
        dispatchId: `dispatch-${++dispatch}`,
        report: withLivePass(launch, { findings: [], summary: `${launch.stage} passed` }),
        shutdownConfirmed: false,
        taskId,
        terminalHandle: `term-${dispatch}`,
        worktreeId: launch.worktree === 'new-child' ? `worktree-${dispatch}` : undefined,
        worktreePath: launch.worktree === 'new-child' ? `/tmp/worktree-${dispatch}` : undefined,
      })
      },
      finishWorker: async (worker) => { worker.shutdownConfirmed = true },
      removeWorktree: async () => {},
      completeTask: async () => {},
      createGate: async () => 'gate',
      waitForGate: async () => { gateWaits += 1; return 'fix' },
      resolveGate: async () => {},
      setWorktreeStatus: async () => {},
      notifyPullRequestReady: async () => {},
    }
    let pullRequest: Record<string, unknown> | null = null
    let pollsSinceBound = 0
    let mergePollFailures = 0
    let checkObservations = 0
    const authority = {
      observeRepository: async () => ({ id: 'R_repo', nodeId: 'RN_repo' }),
      observePullRequests: async () => {
        const bound = ledger!.remoteReceipt('run-ci-rounds', 'pull-request-binding')
        if (scenario.failOncePollingMerge && bound && mergePollFailures === 0) {
          mergePollFailures += 1
          pollsSinceBound = 0
          throw new Error('simulated transient poll failure')
        }
        // The PR stays open for two polls after its binding settled, then merges.
        if (bound && pullRequest && pollsSinceBound++ >= 2 && !scenario.failingChecksFirst && !repairs) pullRequest = { ...pullRequest, state: 'MERGED' }
        if (pullRequest) pullRequest = { ...pullRequest, headOid: git(remote, 'rev-parse', 'refs/heads/feature') }
        return { exact: pullRequest, nearMatches: [] }
      },
      observePullRequestChecks: async () => {
        checkObservations += 1
        const headOid = git(remote, 'rev-parse', 'refs/heads/feature')
        const failing = scenario.repairFailingCheck
          ? headOid === candidate
          : scenario.failingChecksFirst === true && checkObservations === 1
        const bucket = failing ? (scenario.repairFailingCheck ? 'fail' : 'cancel') : 'pass'
        const observation = {
          baseRefOid: base,
          checks: [{ bucket, conclusion: failing ? bucket.toUpperCase() : 'SUCCESS', kind: 'check-run', name: 'build', status: 'COMPLETED', url: 'https://github.com/owner/repo/actions/runs/1/job/2' }],
          draft: false, headOid, mergeable: 'MERGEABLE', number: 80, state: pullRequest!.state,
        }
        if (!failing && (!repairs || headOid === repaired)) pullRequest = { ...pullRequest!, state: 'MERGED' }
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
      observeReviewBotComments: async () => [{ author: 'greptile-apps', body: 'handle the empty case', id: 11, line: 1, path: 'file.txt', url: 'https://github.com/owner/repo/pull/80#r11' }],
      readActionsJobLog: async (url: string) => `log for ${url}\nerror: build failed`,
      observeIssueComments: async () => [],
      createIssueComment: async () => {},
      updateIssueComment: async () => {},
      updatePullRequest: async ({ body, title }: { body: string; title: string }) => {
        pullRequest = { ...pullRequest!, body, title }
      },
    } as unknown as GithubAuthority
    ledger.setRepositoryPublicationRoute({
      actorId: 'A_actor', actorLogin: 'owner', actorNodeId: 'AN_actor', backend: 'gh', backendVersion: 'test',
      baseBranch: 'main', baseRepositoryId: 'R_repo', baseRepositoryName: 'owner/repo', baseRepositoryNodeId: 'RN_repo',
      credentialSource: 'GH_TOKEN', forgeHost: 'github.com', headBranch: 'feature', headOwner: 'owner',
      headRepositoryId: 'R_repo', headRepositoryName: 'owner/repo', headRepositoryNodeId: 'RN_repo',
      networkRootRepositoryId: 'R_repo', observedAt: '2026-09-02T00:00:00.000Z', repoRoot,
    })
    const options = {
      ciClock: { sleep: async () => {} },
      githubAuthority: authority,
      intent: 'ONM-96: ci rounds',
      publicationDestination: destination,
      publicationRunner: runner,
    }
    const shell = new GitShell({ repo: repoRoot })
    if (repairs) {
      Object.assign(shell, {
        assertFixerChangesAllowed: async () => ({ changed: true, guardrailViolations: [] }),
        headOf: async () => repaired,
        applyWorktreeCommits: async () => { git(repo, 'merge', '--ff-only', repaired); return true },
      })
    }
    let resumed = false
    if (scenario.crashAfterRepair) {
      await assert.rejects(runPipeline(options, orca, shell, ledger), /simulated crash after CI repair/)
      resumed = true
    }
    if (scenario.failOncePollingMerge) {
      await assert.rejects(runPipeline(options, orca, new GitShell({ repo: repoRoot }), ledger), /simulated transient poll failure/)
      const receipt = ledger.remoteReceipt('run-ci-rounds', 'pull-request-binding')!
      const parsed = JSON.parse(receipt.receipt_json)
      assert.equal((parsed.payload ?? parsed).state, 'open')
      resumed = true
    }
    const result = await runPipeline({ ...options, ...(resumed ? { resumeRunId: 'run-ci-rounds' } : {}) }, orca, shell, ledger)
    assert.equal(result.verdict, 'passed')
    assert.equal(ledger.runStatus(result.runId), 'passed')
    assert.doesNotThrow(() => ledger!.verifyRetainedCompletionAttestation(result.completionAttestation!))
    const evidence = ledger.listEvidence(result.runId)
    const rounds = (stage: string) => evidence.filter((row) => row.stage_id === stage).map((row) => row.round_index)
    const attested = (stage: string) => result.completionAttestation!.stageEvidence.filter((entry) => entry.stage === stage).map((entry) => entry.round)
    const candidates = (stage: string) => evidence.filter((row) => row.stage_id === stage).map((row) => row.candidate_commit_oid)
    return { attested, candidate, candidates, gateWaits, launches, ledger, repaired, rounds, runId: result.runId, steps: result.steps }
  } finally {
    ledger?.close()
    if (priorHome === undefined) delete process.env.ORCA_NO_MISTAKES_HOME
    else process.env.ORCA_NO_MISTAKES_HOME = priorHome
    await rm(temp, { force: true, recursive: true })
  }
}

test('ci gate fix re-runs the monitor in a fresh evidence round', async () => {
  const outcome = await runScenario({ failingChecksFirst: true })
  assert.equal(outcome.gateWaits, 1)
  assert.deepEqual(outcome.rounds('ci'), [0, 1])
  assert.deepEqual(outcome.attested('ci'), [0, 1])
})

test('a failed check is repaired, revalidated from review, republished, and monitored to merge', async () => {
  const outcome = await runScenario({ repairFailingCheck: true })
  assert.equal(outcome.gateWaits, 0, 'failed checks auto-fix without a decision')
  const fixers = outcome.launches.filter((launch) => launch.role === 'fixer')
  assert.deepEqual(fixers.map((launch) => [launch.stage, launch.candidate]), [['ci', outcome.candidate]])
  assert.match(fixers[0]!.prompt, /<untrusted_ci_logs>[\s\S]*Check "build"[\s\S]*error: build failed/)
  for (const stage of ['review', 'test', 'document', 'lint']) {
    assert.deepEqual(outcome.candidates(stage).slice(-1), [outcome.repaired], `${stage} revalidated the repair`)
  }
  assert.deepEqual(outcome.candidates('push'), [outcome.candidate, outcome.repaired])
  assert.deepEqual(outcome.rounds('push'), [0, 1])
  assert.equal(outcome.candidates('ci').at(-1), outcome.repaired)
  assert.equal(outcome.candidates('pr').at(-1), outcome.repaired, 'the PR binding was superseded for the repaired head')
})

test('a run interrupted after its CI repair resumes into revalidation and republication', async () => {
  const outcome = await runScenario({ crashAfterRepair: true, repairFailingCheck: true })
  assert.equal(outcome.launches.filter((launch) => launch.role === 'fixer').length, 1, 'the repair is not repeated')
  assert.deepEqual(outcome.candidates('push'), [outcome.candidate, outcome.repaired])
  assert.equal(outcome.candidates('pr').at(-1), outcome.repaired)
  assert.equal(outcome.candidates('ci').at(-1), outcome.repaired)
})

test('an opted-in review-bot comment is repaired once at the gate and stays dismissed after republication', async () => {
  const outcome = await runScenario({ reviewBotComment: true })
  assert.equal(outcome.gateWaits, 1, 'bot comments ask the user; the same comment is not reported again')
  const fixers = outcome.launches.filter((launch) => launch.role === 'fixer')
  assert.deepEqual(fixers.map((launch) => launch.stage), ['ci'])
  assert.match(fixers[0]!.prompt, /ci-review-bot-11/)
  assert.match(fixers[0]!.prompt, /Repository CI repair instructions \(trusted[\s\S]*Keep repairs minimal\./)
  assert.doesNotMatch(fixers[0]!.prompt, /untrusted_ci_logs/, 'no check logs are fetched for a comment repair')
  assert.deepEqual(outcome.candidates('push'), [outcome.candidate, outcome.repaired])
  assert.equal(outcome.candidates('ci').at(-1), outcome.repaired)
})

test('frozen eight-stage pr keeps the open round beside the merged round in the attestation', async () => {
  const plan = [...PIPELINE_STEPS]
  ;(PIPELINE_STEPS as unknown as string[]).splice(PIPELINE_STEPS.indexOf('ci'), 1)
  try {
    const outcome = await runScenario({ eightStage: true })
    assert.deepEqual(outcome.steps, plan.filter((stage) => stage !== 'ci'))
    assert.deepEqual(outcome.rounds('pr'), [0, 1])
    assert.deepEqual(outcome.attested('pr'), [0, 1])
  } finally {
    ;(PIPELINE_STEPS as unknown as string[]).splice(0, PIPELINE_STEPS.length, ...plan)
  }
})

test('frozen eight-stage pr resumes an open binding without binding it again', async () => {
  const plan = [...PIPELINE_STEPS]
  ;(PIPELINE_STEPS as unknown as string[]).splice(PIPELINE_STEPS.indexOf('ci'), 1)
  try {
    const outcome = await runScenario({ eightStage: true, failOncePollingMerge: true })
    assert.deepEqual(outcome.rounds('pr'), [0, 1])
    assert.deepEqual(outcome.attested('pr'), [0, 1])
  } finally {
    ;(PIPELINE_STEPS as unknown as string[]).splice(0, PIPELINE_STEPS.length, ...plan)
  }
})

const OID = 'a'.repeat(40)
const content = { body: 'complete body', title: 'feat: complete report' }

test('bindPullRequest rejects a pull request closed during the readiness notification', async () => {
  const settlements: unknown[] = []
  const ledger = {
    heartbeatLease: () => {},
    ownsLease: () => true,
    publicationRoute: () => ({
      base_branch: 'main', base_repository_id: '1', forge_host: 'github.com',
      head_branch: 'feature', head_owner: 'forker', head_repository_id: '2', route_fingerprint: 'route'
    }),
    recordMutationIntent: () => 'mutation-intent',
    recordRemoteObservation: () => 'post-read',
    remoteReceipt: (_runId: string, kind: string) => kind === 'candidate-publication'
      ? { candidate_commit_oid: OID, receipt_sha256: 'push-receipt' }
      : undefined,
    repositoryPublicationRoute: () => ({
      base_repository_name: 'acme/repo', base_repository_node_id: 'R_base',
      head_repository_name: 'forker/repo', head_repository_node_id: 'R_head',
      route_fingerprint: repositoryIdentityFingerprint({ base_repository_id: '1', forge_host: 'github.com', head_owner: 'forker', head_repository_id: '2' })
    }),
    run: () => ({ branch: 'feature', repo_root: '/repo' }),
    settleRemoteStage: (input: unknown) => { settlements.push(input); return { receiptSha256: 'pr-receipt' } }
  }
  let pr: GithubPullRequestObservation = {
    baseBranch: 'main', baseOid: 'b'.repeat(40), baseRepositoryId: '1', baseRepositoryNodeId: 'R_base',
    body: content.body, draft: false, headBranch: 'feature', headOid: OID, headRepositoryId: '2',
    headRepositoryNodeId: 'R_head', id: 'PR_node', number: 7, state: 'OPEN', title: content.title,
    url: 'https://github.com/acme/repo/pull/7'
  }
  const authority = {
    createPullRequest: async () => assert.fail('unexpected PR creation'),
    observePullRequests: async () => ({ exact: pr, nearMatches: [] }),
    updatePullRequest: async () => assert.fail('unexpected PR update')
  }
  await assert.rejects(
    bindPullRequest({
      artifactPath: '/tmp/unwritten', attemptId: 'attempt', authority, candidateCommitOid: OID, content,
      generationToken: 1, ledger: ledger as never,
      onReady: async () => { pr = { ...pr, state: 'CLOSED' } },
      pipelineEvidenceRoot: 'c'.repeat(64), runId: 'run', workerIdentity: 'coordinator'
    }),
    (error: unknown) => error instanceof PullRequestBindingError && /closed without merging/.test(error.message)
  )
  assert.equal(settlements.length, 0)
})
