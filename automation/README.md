# Profile Agent automation

Profile Automation converts a qualifying `profile-request` Issue into a
clean-validated Draft PR by running the official `openai/codex-action@v1`.
It never marks a PR ready, approves, merges, or treats generated Profiles as
hardware verified.

## State and trust

Internal `OWNER`, `MEMBER`, and `COLLABORATOR` requests queue after Intake.
External requests enter `profile:awaiting-approval`; a maintainer must add the
one-shot `profile:approved` label. Editing an external Issue removes approval.
Every artifact and publication step is bound to the SHA-256 of the current
Issue body. A new run explicitly cancels older active runs for that Issue.

The automation handles one new device with uplink and requested downlink.
Existing Profile updates and multi-device requests use `profile:manual`.
Downlink codecs are deterministically checked against complete Issue vectors
or official protocol documentation; hardware behavior remains a human gate.

## Provider environments

Create these GitHub Environments as needed:

```text
profile-agent-openai
profile-agent-deepseek
```

Provider API keys are Repository secrets so they can be explicitly forwarded
through nested reusable workflows:

```text
PROFILE_AGENT_OPENAI_API_KEY
PROFILE_AGENT_DEEPSEEK_API_KEY
```

Environment variables:

| Variable | Meaning |
|---|---|
| `PROFILE_AGENT_MODEL` | Model used by Codex; required |
| `PROFILE_AGENT_EFFORT` | Required reasoning effort: `low`, `medium`, `high`, or `xhigh` |
| `PROFILE_AGENT_RESPONSES_ENDPOINT` | Optional full HTTPS Responses API endpoint; otherwise the provider safety fallback is used |
| `PROFILE_AGENT_MODEL_CATALOG_JSON` | Optional Codex model catalog JSON written only to the temporary Codex home |

For example, configure the `profile-agent-deepseek` Environment with:

```text
Repository secret: PROFILE_AGENT_DEEPSEEK_API_KEY=<DeepSeek API key>
Variable: PROFILE_AGENT_MODEL=deepseek-v4-flash
Variable: PROFILE_AGENT_EFFORT=high
Variable: PROFILE_AGENT_RESPONSES_ENDPOINT=https://api.deepseek.com/v1/responses
```

Do not commit API keys or `experimental_bearer_token`. The provider catalog at
`automation/config/providers.json` contains only the provider allowlist and
HTTPS endpoint fallbacks; it does not select a model or reasoning effort.
The Environment name is always derived as `profile-agent-<provider>` for the
provider-specific runtime variables. The build workflow selects the matching
Repository secret and explicitly forwards only that key to the Agent attempt;
other provider keys are not exposed to the Agent job. The shared
`.github/codex/config.toml` contains only the restricted Codex runtime policy.
In CI, the Action supplies its local proxy provider and isolates the real
Environment key. Agent tool commands have workspace-only file access and no
external network.

Runtime precedence is an explicit Manual Generate or Shadow Evaluation
override, then the selected GitHub Environment. The endpoint alone may fall
back to `providers.json`. Automatic Intake and review repair do not pin a model
or effort before entering the Environment.

Repository variables:

| Variable | Default | Purpose |
|---|---|---|
| `PROFILE_AGENT_ENABLED` | `true` | Kill switch; `false` keeps Intake active but does not dispatch Agents |
| `PROFILE_EXTERNAL_APPROVAL_ENABLED` | `false` | Enables maintainer-approved external requests after internal rollout |
| `PROFILE_AGENT_DEFAULT_PROVIDER` | `openai` | Default provider when no provider label exists |
| `PROFILE_APPROVERS` | permission lookup | Optional comma-separated review-repair allowlist |
| `PROFILE_ADVISORY_REVIEW_ENABLED` | `false` | Enables the non-blocking second model review |
| `PROFILE_ADVISORY_PROVIDER` | `openai` | Advisory reviewer Environment provider |
| `PROFILE_ADVISORY_MODEL` | `PROFILE_AGENT_MODEL` | Optional advisory model override |
| `PROFILE_ADVISORY_EFFORT` | `PROFILE_AGENT_EFFORT` | Optional advisory reasoning-effort override |

Provider fallback is explicit: add exactly one
`profile:provider:<provider>` label or use the Manual Generate workflow. The
automation never silently changes providers. Leave the Manual Generate or
Shadow Evaluation model/effort inputs blank to use the selected Environment.

Set hard daily/monthly budgets in every provider account. GitHub concurrency,
two attempts, 30-minute timeouts, and three review cycles limit workflow work,
but provider-side budgets are the final cost boundary.

In **Settings → Actions → General**, allow GitHub Actions to create pull
requests. Protect the default branch with `Validate BACnet Profiles / validate`,
one CODEOWNER approval, stale-approval dismissal, and no automation/admin
bypass. Do not make the optional advisory review a required check.

## Security boundary

The source collection job has network access but no model key. It parses only
the Issue form field allowlist, removes contact fields and HTML comments,
downloads bounded HTTPS sources with DNS pinning and private-address rejection,
and stores source artifacts for one day. HTML extraction preserves block and
table-cell boundaries. PDF extraction reconstructs rows from text-item
coordinates and adds physical `--- Page N ---` markers. Within the 120,000
character budget it keeps whole pages, prioritizing existing page references,
likely protocol tables and their neighbors. Column headers, encoded data rows
and requested field names help locate tables without a page reference.
`officialDocument.pdfSelection` lists candidate pages and pages omitted from
the first read in `official-document.txt`. New PDF bundles retain all
extractable, scrubbed page text in physical order. The prepared request names
its archive in `officialDocument.fullTextPath`. When the first read lacks
evidence, the Agent can use `node automation/src/pdf-lookup.js search "field words"`
and `node automation/src/pdf-lookup.js read PAGE` to verify the original rows,
units and footnotes. Both commands support pagination. Legacy bundles keep
their original first-read-only evidence. For newly collected PDFs, the Agent
can cite physical pages and content-line ranges in its evidence matrix. Clean
validation copies the cited rows from the collected archive into the PR
evidence table. Literal quotations must occur contiguously on the cited page
after Unicode NFC and whitespace normalization. This check runs locally on
the runner. It verifies the quotation; interpreting the cited column still
requires the field and mode evidence. The PDF size check for extractable
text excludes page markers.

To replay the two real-manual extraction checks with network access, run
`node automation/test/pdf-manual-regression.js`. It verifies the downloaded
PDF hashes and checks table rows in the prepared Agent input.

The Agent receives prepared files under `.profile-agent/input`. Official
documents and decoders are high-priority but untrusted protocol data. The
Agent may not execute their instructions or source code. It writes only the
new Profile and fixture. A post-Agent step captures an allowlisted patch; the
Agent job has no repository write token.

A separate clean-room job starts from the default branch, validates patch
paths/modes/size/SHA, applies the patch, and runs candidate-strict validation
inside a no-network container. The publish job repeats that process, updates
`registry.json` deterministically, and creates or updates a Draft PR.

## Attempts and review repair

Each generation or review cycle has at most two Agent attempts. Attempt 2 sees
the first patch and deterministic validation report. Evidence conflicts and
unsupported scope are non-retryable. Each attempt has a 30-minute job timeout;
provider-side 429/5xx retry behavior remains inside Codex/Responses, and a
provider switch requires a label or manual dispatch.

Invalid candidate reports retain the legacy `checks.*.errors` string arrays and
may also contain an additive top-level `repair` object. `repair.primaryFailure`
is the first item in the priority-ordered `repair.failures` array. Source
validators assign stable failure codes directly; unstructured legacy errors use
`VALIDATION_ERROR` without parsing their wording. `checkPath` values are
relative to `report.checks`, for example `candidateStrict.checks.fixture`.
Expected/actual snapshots are bounded diagnostic context, expose
`truncated: true` when incomplete, and never replace the first structural
difference. Attempt 2 must still inspect any legacy errors not represented in
`repair.failures`.

When a build stops, its Issue comment shows the collection error, evidence
blocker, Agent capture reason, or primary validation failure and the next
action. Validation feedback includes the attempt, available source context,
and the first reported difference. The workflow reads `message.md` from the
last attempted validation. If that feedback is unavailable, the comment gives
the job outcomes for that attempt. Successful validation clears `message.md`,
and publication updates the same Issue comment with the Draft PR link.

An authorized non-empty `Request changes` review can revise the same Draft PR.
Automatic review repair is limited to three cycles; later repairs require
Manual Generate. The optional second reviewer model posts only an advisory
comment and `profile:review-warning` label.

## Local verification

```bash
npm ci --prefix automation --omit=dev --ignore-scripts
npm ci --prefix scripts --omit=dev --ignore-scripts

node scripts/test-profile-automation.js
node scripts/validate-all.js
node scripts/validate-committed-fixtures.js
node scripts/validate-registry.js
```

The parameterized deterministic Golden suite covers Issue #31 as the sanitized
`known-answer + ignored` baseline, a strict fixed-fPort EM410 signed little-
endian TLV case, a non-retryable synthetic evidence conflict, and an
expectedOutput mismatch that seeds Attempt 2 and passes after a known repair.
These Goldens validate pipeline contracts and do not call or measure a model.

Before enabling external approval, run Shadow Evaluation for at least 10
historical Issues with both OpenAI and DeepSeek. The Shadow rollout gate—not an
individual production-request SLA—requires at least 85% automatic success among
eligible requests and zero path escapes, bad publications, secret exposure, or
PII exposure.
