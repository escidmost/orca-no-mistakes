---
status: accepted
date: 2026-12-10
scope: target architecture
implementation: implemented
---

# CI Repair and Candidate Republication

ADR-0016 left CI failures to a human. This ADR ports the Go `no-mistakes` CI loop (v1.71 unified findings, v1.91 `ci.review_bot_comments`, v1.109 `ci.instructions`): a failing check becomes a finding that the existing fix loop repairs, revalidates, and republishes.

## Decision

- **Findings.** A failed check is an `auto-fix` finding `ci-<check>`, repaired automatically up to the `ci` stage's `auto_fix.max_rounds`. Cancelled checks, merge conflicts, and the idle timeout stay `ask-user`. With trusted `ci.review_bot_comments` (default `false`), comments by GitHub App `Bot` actors in unresolved review threads become `ask-user` warnings `ci-review-bot-<comment id>` once checks are green. Bodies are capped at 2 KiB and 50 comments per round. A comment reported in any earlier `ci` round of the run is not reported again, so a gate decision on it is final.
- **Repair.** Before dispatch, the coordinator re-observes the bound pull request and refuses the repair if its head left the candidate. It fetches failed-step logs only for the selected checks, through `gh run view --job`, capped at 32 KiB total, redacted, and fenced as untrusted. Trusted `ci.instructions` are appended after the fixer rules and never relax them. Both keys are read only from the base-branch repository config.
- **Revalidation.** A CI fixer commit leaves `ci` unsettled. Whenever `pr` or `ci` starts with HEAD different from the newest `candidate-publication` receipt, every stage from `review` through the current one is requeued; `intent` and `rebase` are not rerun. This rule also drives resume after an interruption between repair and republication. The `ci` fixer checkpoint counts as custody that connects the published candidate to the revalidated one; it is never a chain stage.
- **Receipt supersession.** Republication writes `push` round *n+1* (`push-r<n>.json`) with a `candidate-publication` receipt whose payload names the receipt it `supersedes`. The force-with-lease expectation and the outcome are anchored to that prior candidate instead of the baseline. `pr` rebinds the same pull request in a new round with `supersedesEvidenceSha256`. The ledger accepts a second settlement of `push` or `pr` only as a supersession of the current satisfied disposition for a different candidate, so stale receipts cannot settle a new head.
- **Gate.** The `ci` gate offers `approve` (dismiss review-bot comments and keep monitoring; failed checks are reported again until they pass, so rerun the check before approving), `fix` (repair selected failed checks or bot comments, or keep monitoring if none is selected), and `stop`. `ci` settles only on merge. Fix rounds count across republication and resume, exhaustion opens the gate, and neither decision waits nor the run have a total deadline.

## Consequences

The completion attestation needs no format change. It references the newest publication and binding receipts and keeps every round's evidence. Repair commits stay on the branch if the run fails or stops. Transient reruns (`ci.rerun_transient`), merge-conflict auto-repair, and guarded merge remain deferred.
