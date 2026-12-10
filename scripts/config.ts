import fs from 'node:fs'
import path from 'node:path'
import { homedir } from 'node:os'
import { z } from 'zod'
import YAML from 'yaml'

export const PIPELINE_STEPS = [
  'intent',
  'rebase',
  'review',
  'test',
  'document',
  'lint',
  'push',
  'pr',
  'ci'
] as const
export type CoreStageName = (typeof PIPELINE_STEPS)[number]
export type StageName = CoreStageName | `command-${string}`

export const CommandGateSchema = z.strictObject({
  name: z.string().max(40).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
    .refine((name) => !PIPELINE_STEPS.includes(name as CoreStageName), 'name must not be a core stage'),
  after: z.enum(['rebase', 'review', 'test', 'document', 'lint']),
  command: z.string().trim().min(1)
})
export const CommandGatesSchema = z.array(CommandGateSchema).max(16).superRefine((gates, context) => {
  const names = new Set<string>()
  for (const [index, gate] of gates.entries()) {
    if (names.has(gate.name)) context.addIssue({ code: 'custom', path: [index, 'name'], message: 'duplicate gate name' })
    names.add(gate.name)
  }
})
export type CommandGate = z.infer<typeof CommandGateSchema>

export function commandGateStage(name: string): `command-${string}` {
  return `command-${name}`
}

export function withCommandGates(stages: readonly CoreStageName[], gates: readonly CommandGate[]): StageName[] {
  return stages.flatMap((stage) => [stage, ...gates.filter((gate) => gate.after === stage).map((gate) => commandGateStage(gate.name))])
}

export const ROLES = ['reviewer', 'fixer'] as const
export type RoleName = (typeof ROLES)[number]

export const AgentSpecSchema = z.strictObject({
  harness: z.string().min(1),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  variant: z.string().min(1).optional(),
  timeout_ms: z.number().int().positive().optional()
})
export type AgentSpec = z.infer<typeof AgentSpecSchema>

export const AgentEntrySchema = z.union([z.string().min(1), AgentSpecSchema])
export type AgentEntry = z.infer<typeof AgentEntrySchema>

export const AgentConfigSchema = z.union([AgentEntrySchema, z.array(AgentEntrySchema).nonempty()])
export type AgentConfig = z.infer<typeof AgentConfigSchema>

export const GuardrailModeSchema = z.enum(['strict', 'advisory'])
export type GuardrailMode = z.infer<typeof GuardrailModeSchema>

const autoFixShape = {
  enabled: z.boolean().optional(),
  max_rounds: z.number().int().nonnegative().optional(),
  allow_review_autofix: z.boolean().optional()
}
// Guardrail mode is a run-wide trusted-policy decision, so the key exists only
// on the top-level auto_fix block; a role-level `guardrails` fails closed as
// an unrecognized key instead of being silently ignored.
export const AutoFixConfigSchema = z.strictObject({
  ...autoFixShape,
  guardrails: GuardrailModeSchema.optional()
})
export type AutoFixConfig = z.infer<typeof AutoFixConfigSchema>

const RoleAutoFixConfigSchema = z.strictObject(autoFixShape)

export const AgentArgsOverrideSchema = z.record(
  z.string(),
  z.union([z.array(z.string()), z.record(z.string(), z.string())])
)
export type AgentArgsOverride = z.infer<typeof AgentArgsOverrideSchema>

export const RoleConfigSchema = z.strictObject({
  agent: AgentConfigSchema.optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  variant: z.string().min(1).optional(),
  timeout_ms: z.number().int().positive().optional(),
  agent_args_override: AgentArgsOverrideSchema.optional(),
  auto_fix: RoleAutoFixConfigSchema.optional()
})
export type RoleConfig = z.infer<typeof RoleConfigSchema>

export const StageConfigSchema = RoleConfigSchema.extend({
  reviewer: RoleConfigSchema.optional(),
  fixer: RoleConfigSchema.optional()
})
export type StageConfig = z.infer<typeof StageConfigSchema>

export const DefaultsConfigSchema = StageConfigSchema
export type DefaultsConfig = z.infer<typeof DefaultsConfigSchema>

export const StagesConfigSchema = z.strictObject(
  Object.fromEntries(PIPELINE_STEPS.map((s) => [s, StageConfigSchema.optional()])) as Record<
    CoreStageName,
    ReturnType<typeof StageConfigSchema.optional>
  >
)
export type StagesConfig = z.infer<typeof StagesConfigSchema>

export const CiConfigSchema = z.strictObject({
  instructions: z.string().optional(),
  no_ci: z.boolean().optional(),
  review_bot_comments: z.boolean().optional(),
  timeout_ms: z.number().int().nonnegative().optional()
})

export const OrcaNoMistakesConfigSchema = z.strictObject({
  command_gates: CommandGatesSchema.optional(),
  defaults: DefaultsConfigSchema.optional(),
  stages: StagesConfigSchema.optional(),
  auto_fix: AutoFixConfigSchema.optional(),
  ci: CiConfigSchema.optional(),
  media_publication: z.strictObject({
    enabled: z.boolean().optional(),
    approved_sha256: z.array(z.string().regex(/^[a-f0-9]{64}$/)).optional()
  }).optional(),
  evaluation: z.strictObject({ capture_on_completion: z.boolean().optional() }).optional(),
  agent_args_override: AgentArgsOverrideSchema.optional(),
  intent: z.string().optional(),
  protected_paths: z.array(z.string().min(1).refine(
    (pattern) => !pattern.startsWith('./') && !pattern.startsWith('/') && !pattern.endsWith('/') && !pattern.includes('\\'),
    'protected_paths must be repository-relative globs without ./ or / prefixes, trailing /, or backslashes'
  )).optional(),
  test_runbook: z.string().optional(),
  worktree_roots: z.record(z.string(), z.string()).superRefine((roots, context) => {
    for (const [checkout, root] of Object.entries(roots)) {
      if (!path.isAbsolute(checkout)) {
        context.addIssue({
          code: 'custom',
          message: 'repository path must be absolute',
          path: [checkout]
        })
      }
      if (!path.isAbsolute(root)) {
        context.addIssue({
          code: 'custom',
          message: 'worktree root must be absolute',
          path: [checkout]
        })
      }
    }
  }).optional()
})
export type OrcaNoMistakesConfig = z.infer<typeof OrcaNoMistakesConfigSchema>

export const CliFlagsSchema = RoleConfigSchema.extend({
  max_fix_rounds: z.number().int().nonnegative().optional(),
  intent: z.string().optional(),
  reviewer: RoleConfigSchema.optional(),
  fixer: RoleConfigSchema.optional()
})
export type CliFlags = z.infer<typeof CliFlagsSchema>

export const BASELINE_AUTO_FIX = {
  enabled: true,
  max_rounds: 3,
  allow_review_autofix: false,
  guardrails: 'advisory'
} as const

/** Idle CI monitoring timeout: seven days, re-armed when the base branch advances. */
export const DEFAULT_CI_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000

export interface ResolvedCiConfig {
  /** Trusted base-branch guidance appended to the CI fixer prompt. */
  instructions?: string
  /** Trusted base-branch declaration that the repository has no CI. */
  no_ci: boolean
  /** Trusted base-branch opt-in to report unresolved review-bot comments as findings. */
  review_bot_comments: boolean
  /** Idle timeout in milliseconds; 0 means unlimited. */
  timeout_ms: number
}

export interface ResolvedAutoFixConfig {
  enabled: boolean
  max_rounds: number
  allow_review_autofix: boolean
  guardrails: GuardrailMode
}

/**
 * Formats Zod validation issues as a concise configuration error message.
 *
 * @param error - The Zod validation error to format
 * @returns A formatted message describing the invalid configuration
 */
export function formatZodError(error: z.ZodError): string {
  const issues = error.issues.map((issue) => {
    const path = issue.path.join('.')
    if (issue.code === 'unrecognized_keys') {
      const keys = issue.keys.map((k: string) => `'${k}'`).join(', ')
      return path ? `Unrecognized key(s) ${keys} at '${path}'` : `Unrecognized key(s) ${keys}`
    }
    return path ? `Invalid value at '${path}': ${issue.message}` : issue.message
  })
  return `Invalid configuration: ${issues.join('; ')}`
}

export function parseConfig(input: unknown): OrcaNoMistakesConfig {
  if (input === null || input === undefined) return {}
  const result = OrcaNoMistakesConfigSchema.safeParse(input)
  if (!result.success) throw new Error(formatZodError(result.error))
  return result.data
}

export function parseConfigYaml(yamlStr: string): OrcaNoMistakesConfig {
  if (!yamlStr.trim()) return {}
  try {
    return parseConfig(YAML.parse(yamlStr))
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Invalid configuration:')) throw err
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(`YAML parse error: ${msg}`)
  }
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function cloneSafe<T = unknown>(value: unknown): T {
  if (Array.isArray(value)) return value.map((item) => cloneSafe(item)) as T
  if (value === null || typeof value !== 'object') return structuredClone(value) as T
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (UNSAFE_KEYS.has(key)) continue
    out[key] = cloneSafe(val)
  }
  return out as T
}

export function deepMerge<T = unknown>(target: unknown, source: unknown): T {
  if (source === undefined) return target !== undefined ? cloneSafe<T>(target) : (undefined as T)
  if (
    target === undefined ||
    typeof target !== 'object' ||
    target === null ||
    Array.isArray(target) ||
    typeof source !== 'object' ||
    source === null ||
    Array.isArray(source)
  ) {
    return cloneSafe<T>(source)
  }

  const result: Record<string, unknown> = cloneSafe<Record<string, unknown>>(target)
  for (const [key, val] of Object.entries(source as Record<string, unknown>)) {
    if (UNSAFE_KEYS.has(key)) continue
    if (val !== undefined) {
      result[key] = Object.hasOwn(result, key) && result[key] !== undefined ? deepMerge(result[key], val) : cloneSafe(val)
    }
  }
  return result as T
}

function extractBase(config: StageConfig | DefaultsConfig | undefined): RoleConfig | undefined {
  if (!config) return undefined
  const { reviewer, fixer, ...base } = config
  return base
}

/**
 * Completes partial auto-fix settings with baseline defaults.
 *
 * @param partial - Optional auto-fix settings that override the baseline values
 * @returns Complete auto-fix settings with enabled, round limit, review auto-fix, and guardrail values
 */
function withAutoFixDefaults(partial: AutoFixConfig | undefined): ResolvedAutoFixConfig {
  return {
    enabled: partial?.enabled ?? BASELINE_AUTO_FIX.enabled,
    max_rounds: partial?.max_rounds ?? BASELINE_AUTO_FIX.max_rounds,
    allow_review_autofix: partial?.allow_review_autofix ?? BASELINE_AUTO_FIX.allow_review_autofix,
    guardrails: partial?.guardrails ?? BASELINE_AUTO_FIX.guardrails
  }
}

export interface ResolverOptions {
  userGlobalConfig?: OrcaNoMistakesConfig
  repoGlobalConfig?: OrcaNoMistakesConfig
  cliFlags?: CliFlags
}

export interface ResolvedRoleConfig {
  agent?: AgentConfig
  model?: string
  effort?: string
  variant?: string
  timeout_ms?: number
  agent_args_override?: AgentArgsOverride
  auto_fix: ResolvedAutoFixConfig
}

/**
 * Resolves the effective configuration for a pipeline stage and role.
 *
 * Configuration layers are applied from baseline through user, repository, stage, and CLI settings, with higher-precedence values overriding lower-precedence values. Guardrail mode is taken from the repository-level auto-fix configuration or the advisory baseline.
 *
 * @param stage - The pipeline stage to resolve.
 * @param role - The role whose configuration is resolved.
 * @param options - Optional user, repository, and CLI configuration sources.
 * @returns The resolved agent, execution, argument override, and auto-fix settings.
 */
export function resolveRoleConfig(
  stage: CoreStageName,
  role: RoleName,
  options: ResolverOptions = {}
): ResolvedRoleConfig {
  const { userGlobalConfig: u, repoGlobalConfig: r, cliFlags: c } = options
  const directCli = c
    ? { ...c, reviewer: undefined, fixer: undefined, max_fix_rounds: undefined }
    : undefined

  // 5-Tier precedence layers from lowest (Tier 5: User Global) to highest (Tier 1: CLI Flags)
  const layers: [RoleConfig | undefined, string?, string?][] = [
    [{ auto_fix: { ...BASELINE_AUTO_FIX } }],
    // Tier 5: User Global
    [u?.auto_fix ? { auto_fix: u.auto_fix } : undefined],
    [u?.agent_args_override ? { agent_args_override: u.agent_args_override } : undefined],
    [extractBase(u?.defaults), 'user-global defaults', 'user-global'],
    [u?.defaults?.[role], `user-global defaults.${role}`, 'user-global'],
    [extractBase(u?.stages?.[stage]), `user-global stages.${stage}`, 'user-global'],
    [u?.stages?.[stage]?.[role], `user-global stages.${stage}.${role}`, 'user-global'],
    // Tier 4: Repo Global
    [r?.auto_fix ? { auto_fix: r.auto_fix } : undefined],
    [r?.agent_args_override ? { agent_args_override: r.agent_args_override } : undefined],
    [extractBase(r?.defaults), 'repository defaults', 'repository'],
    [r?.defaults?.[role], `repository defaults.${role}`, 'repository'],
    // Tier 3: Stage Default
    [extractBase(r?.stages?.[stage]), `repository stages.${stage}`, 'repository'],
    // Tier 2: Stage Role
    [r?.stages?.[stage]?.[role], `repository stages.${stage}.${role}`, 'repository'],
    // Tier 1: CLI Flags
    [directCli, 'CLI flags', 'CLI'],
    [c?.max_fix_rounds !== undefined ? { auto_fix: { max_rounds: c.max_fix_rounds } } : undefined],
    [c?.[role], `CLI ${role}`, 'CLI']
  ]

  const selectionKeys = ['model', 'effort', 'variant'] as const
  const selectionOrigins: Partial<
    Record<(typeof selectionKeys)[number], { name: string; source: string }>
  > = {}
  let agentOrigin: { name: string; source: string } | undefined
  let merged: RoleConfig = {}
  for (const [config, name, source] of layers) {
    if (!config) continue
    if (config.agent === undefined && name && source && merged.agent !== undefined && agentOrigin?.name !== name) {
      const agents = Array.isArray(merged.agent) ? merged.agent : [merged.agent]
      const conflicts = selectionKeys.filter(
        (key) => config[key] !== undefined && agents.some((agent) => typeof agent === 'string' || agent[key] === undefined)
      )
      if (conflicts.length > 0) {
        throw new Error(
          `Configuration conflict: ${name} sets ${conflicts.join(', ')} but would apply to agent from ${agentOrigin?.name ?? 'a lower layer'}`
        )
      }
    }
    if (config.agent !== undefined && name && source) {
      const agents = Array.isArray(config.agent) ? config.agent : [config.agent]
      const conflicts: string[] = []
      for (const key of selectionKeys) {
        const origin = selectionOrigins[key]
        const usesFallback = agents.some((agent) => typeof agent === 'string' || agent[key] === undefined)
        if (config[key] !== undefined || !usesFallback || merged[key] === undefined) continue
        if (origin?.source !== source) conflicts.push(`${key} from ${origin?.name ?? 'a lower layer'}`)
        else delete merged[key]
      }
      if (conflicts.length > 0) {
        throw new Error(`Configuration conflict: ${name} sets agent but would inherit ${conflicts.join(', ')}`)
      }
    }
    merged = deepMerge(merged, config)
    if (config.agent !== undefined) {
      merged.agent = cloneSafe(config.agent)
      if (name && source) agentOrigin = { name, source }
    }
    for (const key of selectionKeys) {
      if (config[key] !== undefined && name && source) selectionOrigins[key] = { name, source }
    }
  }

  return {
    agent: merged.agent,
    model: merged.model,
    effort: merged.effort,
    variant: merged.variant,
    timeout_ms: merged.timeout_ms,
    agent_args_override: merged.agent_args_override,
    auto_fix: {
      ...withAutoFixDefaults(merged.auto_fix),
      guardrails: r?.auto_fix?.guardrails ?? BASELINE_AUTO_FIX.guardrails
    }
  }
}

export interface ResolvedPipelineConfig {
  command_gates: CommandGate[]
  intent?: string
  test_runbook?: string
  protected_paths: string[]
  auto_fix: ResolvedAutoFixConfig
  ci: ResolvedCiConfig
  media_publication: { enabled: boolean; approved_sha256: string[] }
  agent_args_override: AgentArgsOverride
  stages: Record<CoreStageName, {
    reviewer: ResolvedRoleConfig
    fixer: ResolvedRoleConfig
  }>
}

/**
 * Resolves the complete pipeline configuration from user, repository, and CLI settings.
 *
 * CLI settings take precedence over repository and user settings where applicable. Auto-fix
 * guardrails are resolved from the repository configuration or the advisory baseline.
 *
 * @param options - Configuration sources used to resolve pipeline settings
 * @returns The resolved intent, auto-fix policy, agent argument overrides, and per-stage role configurations
 */
export function resolvePipelineConfig(options: ResolverOptions = {}): ResolvedPipelineConfig {
  const { userGlobalConfig: u, repoGlobalConfig: r, cliFlags: c } = options
  const autoFix = [
    { ...BASELINE_AUTO_FIX },
    u?.auto_fix,
    u?.defaults?.auto_fix,
    r?.auto_fix,
    r?.defaults?.auto_fix,
    c?.auto_fix,
    c?.max_fix_rounds !== undefined ? { max_rounds: c.max_fix_rounds } : undefined
  ].reduce<AutoFixConfig>((acc, item) => (item ? deepMerge(acc, item) : acc), {})

  const agentArgs = [
    u?.agent_args_override,
    u?.defaults?.agent_args_override,
    r?.agent_args_override,
    r?.defaults?.agent_args_override,
    c?.agent_args_override
  ].reduce<AgentArgsOverride>((acc, item) => (item ? deepMerge(acc, item) : acc), {})

  const stages = Object.fromEntries(
    PIPELINE_STEPS.map((stage) => [
      stage,
      {
        reviewer: resolveRoleConfig(stage, 'reviewer', options),
        fixer: resolveRoleConfig(stage, 'fixer', options)
      }
    ])
  ) as Record<CoreStageName, { reviewer: ResolvedRoleConfig; fixer: ResolvedRoleConfig }>

  return {
    command_gates: structuredClone(r?.command_gates ?? []),
    intent: c?.intent ?? r?.intent ?? u?.intent,
    media_publication: {
      enabled: r?.media_publication?.enabled ?? u?.media_publication?.enabled ?? false,
      approved_sha256: [...new Set([
        ...(u?.media_publication?.approved_sha256 ?? []),
        ...(r?.media_publication?.approved_sha256 ?? [])
      ])]
    },
    ...(r?.test_runbook ? { test_runbook: r.test_runbook } : {}),
    // Repository-only: user-global config cannot widen or narrow fixer protection.
    protected_paths: [...(r?.protected_paths ?? [])],
    auto_fix: {
      ...withAutoFixDefaults(autoFix),
      guardrails: r?.auto_fix?.guardrails ?? BASELINE_AUTO_FIX.guardrails
    },
    agent_args_override: agentArgs,
    // no_ci, instructions, and review_bot_comments are trust decisions, so only
    // the repository config (extracted from the trusted base ref) may set them.
    ci: {
      ...(r?.ci?.instructions?.trim() ? { instructions: r.ci.instructions.trim() } : {}),
      no_ci: r?.ci?.no_ci ?? false,
      review_bot_comments: r?.ci?.review_bot_comments ?? false,
      timeout_ms: r?.ci?.timeout_ms ?? u?.ci?.timeout_ms ?? DEFAULT_CI_TIMEOUT_MS
    },
    stages
  }
}

export function normalizeAgentSpec(
  agent: AgentConfig | undefined,
  fallbackDefaults?: Partial<AgentSpec>
): AgentSpec[] {
  if (!agent) return []
  const list = Array.isArray(agent) ? agent : [agent]
  return list.map((item) => {
    const base = typeof item === 'string' ? { harness: item } : item
    return Object.fromEntries(
      Object.entries({ ...fallbackDefaults, ...base }).filter(([_, v]) => v !== undefined)
    ) as unknown as AgentSpec
  })
}

export const DEFAULT_CONFIG_TEMPLATE = `# ==============================================================================
# orca-no-mistakes Configuration Template
# ==============================================================================
# Location: ~/.config/orca-no-mistakes/config.yaml (User Global)
#           .orca/no-mistakes.yaml (Repository Global)
#
# Note: The configuration uses strict schema validation (Zod). Any unrecognized
# keys will cause the runner to fail closed.
# ==============================================================================

# Optional default task intent or objective statement
# intent: "Ensure zero regressions and complete test coverage"

# Trusted-base startup and focused end-user testing instructions (default: empty).
# Inline the runbook here; proposed-branch instructions cannot redefine validation.
test_runbook: ""

# Required commands from the trusted base only; frozen for each run. Default: none.
# Up to 16 unique names: lowercase letters/digits with inner hyphens, max 40
# characters, excluding core-stage names. Anchors: rebase, review, test, document, lint.
# Commands run under /bin/sh in a disposable candidate worktree. Install any
# dependencies in the command. Branch-owned scripts remain code under review.
# Failure requires an explicit fix or stop; optional/agent gates are unsupported.
command_gates: []
# command_gates:
#   - name: architecture
#     after: test
#     command: "npm ci && npm run check:architecture"

# Opt-in GitHub media attachments. Repository settings come from the trusted base.
# Uploads require an exact SHA-256 approval, including on resume. Review the bytes
# before listing their digest: binary media cannot be secret-redacted.
media_publication:
  enabled: false
  approved_sha256: []

# User-global only: retain self-contained review cases after successful completion.
# Default false. Local storage can contain code; replay sends it to the selected provider.
# Manual pruning and explicit capture/replay: docs/review-evaluation.md.
evaluation:
  capture_on_completion: false

# Optional user-global placement for coordinator run worktrees. Keys are
# absolute registered checkout paths and values are absolute operator-owned
# directories. Repository-local config cannot choose operator placement.
worktree_roots: {}

# ------------------------------------------------------------------------------
# Global Auto-Fix Settings
# ------------------------------------------------------------------------------
auto_fix:
  # Toggle for durable pipeline automatic repair attempts across stages (default: true).
  # Controls durable pipeline auto-fix only and does not enable the TUI-local responder.
  enabled: true

  # Maximum number of fix/retry rounds before requiring human intervention (default: 3)
  max_rounds: 3

  # Whether to allow auto-fixing during the review stage (default: false)
  # Keeping this false prevents circular automated reviewer-fixer churn (ADR-0007).
  allow_review_autofix: false

  # Fixer guardrail mode: advisory (default) records content-heuristic warnings
  # in run evidence, gate audit, and attestation, then reruns review.
  # Strict rejects protected-content changes pending an explicit human decision.
  # Both modes enforce branch ownership, authorized writes, history, and identity.
  # Run-wide and resolved from the trusted base policy; the key is rejected on
  # per-stage or per-role auto_fix blocks.
  # guardrails: advisory

# ------------------------------------------------------------------------------
# Protected Paths
# ------------------------------------------------------------------------------
# Repository-relative glob patterns (Node path.matchesGlob syntax) that fixer
# commits must not touch, on top of the built-in validation-policy files.
# Wildcards also match dotfiles and dot-prefixed directories.
# Use repository-relative globs without ./ or / prefixes, trailing /, or backslashes.
# A matching fixer commit is kept on its recovery ref and waits for an explicit
# human decision in both guardrail modes. Honored only from the trusted
# base-branch repository config and included in the effective policy hash.
# Example: ["AGENTS.md", "**/package-lock.json", "generated/**"]
protected_paths: []

# ------------------------------------------------------------------------------
# CI Monitoring (ci stage)
# ------------------------------------------------------------------------------
ci:
  # Treat a pull request with no registered checks as all checks passed
  # (default: false). Honored only from the trusted base-branch repository
  # config; the stage still monitors until the PR is merged or closed.
  no_ci: false

  # Report unresolved review-thread comments from GitHub App bots (such as
  # Greptile) as ask-user findings once checks pass (default: false). Select
  # fix to repair them or approve to dismiss them and keep monitoring. Honored
  # only from the trusted base-branch repository config.
  review_bot_comments: false

  # Extra guidance appended to the CI fixer prompt when it repairs failing
  # checks (default: unset). Honored only from the trusted base-branch
  # repository config; it adds to the fixer rules and never relaxes them.
  # instructions: |
  #   Run npm run lint before committing a CI repair.

  # Idle timeout in milliseconds before the ci stage opens a gate
  # (default: 604800000 = 7 days; 0 = unlimited). Re-armed whenever the
  # PR base branch tip advances.
  timeout_ms: 604800000

# ------------------------------------------------------------------------------
# Agent CLI Arguments & Environment Overrides
# ------------------------------------------------------------------------------
# Custom flags or environment variables passed to specific agent harnesses.
# Flags no-mistakes manages itself are reserved. This includes \`agy\` permission,
# prompt, print, and conversation controls, plus \`pi\` one-shot, mode, and session
# controls (including \`PI_CODING_AGENT_SESSION_DIR\`); supplying one fails the launch.
# agent_args_override:
#   opencode:
#     - "--agent"
#     - "custom-reviewer"
#   gemini:
#     TEMPERATURE: "0.2"

# ------------------------------------------------------------------------------
# Global Defaults
# ------------------------------------------------------------------------------
# These settings apply to all pipeline stages unless overridden.
defaults:
  # Default agent harness. Can be:
  # 1. Shorthand string: "claude", "opencode", "gemini"
  # 2. Structured object: { harness: "claude", model: "claude-3-7-sonnet", effort: "high" }
  # 3. Fallback chain array: ["claude", { harness: "opencode", model: "anthropic/claude-sonnet-5" }]
  agent: "claude"

  # Optional model override
  # opencode: the effective explicit model (a raw --model/-m pin in
  # agent_args_override takes precedence over this setting) must be
  # provider/model, e.g. "openai/gpt-6-astra"; nested paths such as
  # "openrouter/openai/gpt-6-astra" are valid. A bare identifier like
  # "sonnet" fails the launch before the startup command is sent; no
  # provider is inferred. Omitting the model keeps the harness default.
  # model: "claude-3-7-sonnet"

  # Reasoning effort (e.g. "low", "medium", "high"). Mapped per harness:
  # cursor -> Orca worker-start --model/--effort,
  # codex -> -c model_reasoning_effort=...,
  # claude/agy -> --effort,
  # grok -> --reasoning-effort, pi -> --thinking,
  # opencode -> inline agent variant config (model-scoped: needs a model, a raw
  # model pin, or an explicit variant),
  # acp:<target> -> acpx --model (effort is refused).
  # A raw agent_args_override flag that already pins a knob wins over this
  # value; overrides reach terminal-spawned CLI launches only - Orca native
  # workers and acp targets do not take them.
  # effort: "high"

  # Harness variant (optional)
  # variant: "default"

  # Execution timeout in milliseconds per agent invocation -- each reviewer
  # or fixer attempt is bounded independently, not the run as a whole
  # (e.g. 120000 = 2 minutes).
  # Defaults to 1800000 (30 minutes) when unset, so a stalled worker fails
  # its stage instead of hanging the run.
  # timeout_ms: 120000

  # Role-specific default overrides across all stages
  # reviewer:
  #   agent: { harness: "opencode", model: "anthropic/claude-sonnet-5" }
  #   effort: "high"
  #   timeout_ms: 180000

  # fixer:
  #   agent: "claude"
  #   effort: "medium"
  #   timeout_ms: 120000

# ------------------------------------------------------------------------------
# Stage-Specific Overrides
# ------------------------------------------------------------------------------
# Supported stages: intent, rebase, review, test, document, lint, push, pr, ci.
# push and ci are coordinator-owned remote stages; agent settings do not apply. pr configures the drafting reviewer.
# stages:
#   intent:
#     agent: "claude"
#     timeout_ms: 60000
#
#   rebase:
#     timeout_ms: 60000
#
#   review:
#     reviewer:
#       effort: "high"
#       timeout_ms: 240000
#     fixer:
#       effort: "high"
#
#   test:
#     reviewer:
#       timeout_ms: 300000
#     fixer:
#       timeout_ms: 180000
#
#   document:
#     agent: "claude"
#     effort: "medium"
#
#   lint:
#     timeout_ms: 60000
#
#   push: {}
#
#   pr: {}
#
#   ci: {}
`

export function defaultUserConfigDir(): string {
  if (process.env.ORCA_NO_MISTAKES_CONFIG_DIR) {
    return process.env.ORCA_NO_MISTAKES_CONFIG_DIR
  }
  if (process.env.XDG_CONFIG_HOME) {
    return path.join(process.env.XDG_CONFIG_HOME, 'orca-no-mistakes')
  }
  return path.join(homedir(), '.config', 'orca-no-mistakes')
}

export function defaultUserConfigPath(): string {
  if (process.env.ORCA_NO_MISTAKES_USER_CONFIG) {
    return process.env.ORCA_NO_MISTAKES_USER_CONFIG
  }
  return path.join(defaultUserConfigDir(), 'config.yaml')
}

export function loadUserConfig(configPath = defaultUserConfigPath()): OrcaNoMistakesConfig {
  if (!fs.existsSync(configPath)) return {}
  return parseConfigYaml(fs.readFileSync(configPath, 'utf8'))
}

export interface InstallConfigOptions {
  destinationPath?: string
  force?: boolean
  templateContent?: string
}

export interface InstallConfigResult {
  installed: boolean
  path: string
  reason?: 'already_exists' | 'created' | 'overwritten'
}

export function installDefaultUserConfig(options: InstallConfigOptions = {}): InstallConfigResult {
  const targetPath = options.destinationPath ?? defaultUserConfigPath()
  const content = options.templateContent ?? DEFAULT_CONFIG_TEMPLATE
  const targetDir = path.dirname(targetPath)

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true })
  }

  const exists = fs.existsSync(targetPath)
  if (exists && !options.force) {
    return {
      installed: false,
      path: targetPath,
      reason: 'already_exists'
    }
  }

  fs.writeFileSync(targetPath, content, 'utf8')
  return {
    installed: true,
    path: targetPath,
    reason: exists ? 'overwritten' : 'created'
  }
}
