'use strict';

const fs = require('fs');
const path = require('path');
const { readJson, writeText, appendGithubOutput } = require('./io');
const { MAX_ATTEMPTS } = require('./config');
const { scrubPII } = require('./pii-scrubber');

function safeMarkdown(value) {
  return String(value ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').replace(/@/g, '@\u200b');
}

function intakeComment(intake, decision) {
  if (decision.state === 'queued') {
    const warnings = (intake.warnings || []).map(item => `- ${safeMarkdown(item)}`).join('\n');
    const paused = decision.paused
      ? '\n\nProfile Agent execution is currently disabled by the repository kill switch; Intake remains active and this request will stay queued.'
      : '\n\nA new run is bound to the current Issue body SHA. Editing the Issue cancels and replaces that run.';
    return `The request passed the Profile Intake gate and is queued for Profile Agent generation.${warnings ? `\n\nDeferred evidence checks:\n\n${warnings}` : ''}${paused}`;
  }
  if (decision.state === 'awaiting-approval') {
    const warnings = (intake.warnings || []).map(item => `- ${safeMarkdown(item)}`).join('\n');
    return `The request passed the content gate, but it was opened by an external contributor. A maintainer must review the current Issue body and add \`profile:approved\`. Editing the Issue invalidates that approval.${warnings ? `\n\nCurrent rollout notes:\n\n${warnings}` : ''}`;
  }
  if (decision.state === 'manual') {
    const manualReasons = intake.manualReasons || [];
    const diagnostics = [...(intake.errors || []), ...(intake.warnings || [])];
    if (manualReasons.length === 0) {
      return `This request is outside the first Profile Automation scope and requires manual handling.\n\n${diagnostics.map(item => `- ${safeMarkdown(item)}`).join('\n')}`;
    }
    const reasons = manualReasons.map(item => `- ${safeMarkdown(item)}`).join('\n');
    const additional = diagnostics.length > 0
      ? `\n\nAdditional Intake diagnostics (these do not change the manual routing):\n\n${diagnostics.map(item => `- ${safeMarkdown(item)}`).join('\n')}`
      : '';
    return `This request is outside the first Profile Automation scope and requires manual handling.\n\nManual scope reasons:\n\n${reasons}${additional}`;
  }
  return `Please edit the original Issue to resolve these items; answers added only in comments are not used.\n\n${(intake.errors || []).map(item => `- ${safeMarkdown(item)}`).join('\n')}`;
}

function reportErrors(report) {
  if (!report) return ['Validation report was not produced'];
  const errors = [];
  function collectChecks(checks, prefix = '') {
    for (const [name, check] of Object.entries(checks || {})) {
      const checkPath = `${prefix}${name}`;
      if (Array.isArray(check?.errors)) {
        for (const error of check.errors) errors.push(`${checkPath}: ${error}`);
      }
      if (check?.checks) collectChecks(check.checks, `${checkPath}.checks.`);
    }
  }
  collectChecks(report.checks);
  if (Array.isArray(report.errors)) {
    for (const error of report.errors) errors.push(error);
  }
  if (report.error) errors.push(report.error);
  return errors;
}

// Diagnostics can contain excerpts from user-supplied evidence or invalid Agent output.
// Render bounded, single-line literals inside the bot's own Markdown.
function diagnosticLiteral(value, limit = 800) {
  const text = scrubPII(String(value))
    .replace(/https?:\/\/[^\s<>"`]+/gi, '[URL omitted]')
    .replace(/<!--/g, '<\u200b!--')
    .replace(/@/g, '@\u200b')
    .replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim();
  const excerpt = text.length > limit ? `${text.slice(0, limit)}…` : text;
  const ticks = excerpt.match(/`+/g) || [];
  const fence = '`'.repeat(1 + Math.max(0, ...ticks.map(run => run.length)));
  return `${fence} ${excerpt} ${fence}`;
}

function sourceFailureMarkdown(bundle) {
  const { error, sourceError, decoderError } = bundle;
  if (!error) return '';
  const intake = error.stage === 'intake';
  const lines = ['## Profile Automation stopped', '',
    `**${intake ? 'Issue intake' : 'Source collection'}** · ${diagnosticLiteral(error.code || 'SOURCE_COLLECTION_FAILED')}`,
    '', diagnosticLiteral(error.message)];
  for (const [label, cause] of [['Official document', sourceError], ['Decoder', decoderError]]) {
    if (cause && (cause.code !== error.code || cause.message !== error.message)) {
      lines.push('', `**${label}** ${cause.code ? diagnosticLiteral(cause.code) + ' ' : ''}${diagnosticLiteral(cause.message)}`);
    }
  }
  let action = 'Check the Product Manual/Datasheet link in the original Issue and supply an accessible machine-readable document or a decoder with verified payload examples.';
  if (error.code === 'PDF_INVALID_STRUCTURE') action = 'Replace the Product Manual/Datasheet link in the original Issue with a complete PDF that opens successfully, then retry generation.';
  if (error.code === 'PDF_DOWNLOAD_INCOMPLETE') action = 'Check that the Product Manual/Datasheet link serves the entire PDF. Update the link in the original Issue if needed, then retry generation.';
  if (intake) action = error.code === 'INTAKE_NOT_READY'
    ? 'Edit the original Issue to address the intake diagnostics and run generation for that revision.'
    : 'Check that the collect job can read the current Issue revision and rerun it.';
  return [...lines, '', action, ''].join('\n');
}

function validationFeedback(report) {
  if (report?.code === 'VALIDATION_REPORT_MISSING' || report?.code === 'VALIDATION_REPORT_INVALID') {
    return [`**Validation report** · ${diagnosticLiteral(report.code)}`, '', diagnosticLiteral(report.error), '',
      'Inspect the clean validation job and its report artifact before retrying generation.'];
  }
  const primary = report?.repair?.primaryFailure;
  const lines = [`**Candidate validation** · ${diagnosticLiteral(primary?.code || 'VALIDATION_ERROR')}`];
  if (primary) {
    lines.push('', diagnosticLiteral(primary.message));
    for (const [key, label] of [['checkPath', 'Check'], ['field', 'Field'], ['testCase', 'Test case'],
      ['payload', 'Payload'], ['channel', 'Channel'], ['fPort', 'fPort'], ['value', 'Control value']]) {
      if (primary[key] != null) lines.push(`- ${label} ${diagnosticLiteral(primary[key])}`);
    }
    const difference = primary.difference;
    if (difference) {
      let detail = `- First difference at ${diagnosticLiteral(difference.path)}`;
      for (const key of ['expected', 'actual']) {
        const value = difference[key];
        if (value === undefined) continue;
        detail += `, ${key} ${diagnosticLiteral(typeof value === 'object' ? JSON.stringify(value) : value, 160)}`;
      }
      lines.push(detail);
    }
  }
  const represented = primary ? [primary.message, `${primary.checkPath}: ${primary.message}`,
    `${primary.checkPath}: ${primary.testCase}: ${primary.message}`] : [];
  const errors = reportErrors(report).filter(error => !represented.includes(error));
  if (errors.length) {
    lines.push('', ...errors.slice(0, 4).map(error => `- ${diagnosticLiteral(error)}`));
    if (errors.length > 4) lines.push(`- See the validation report for ${errors.length - 4} more diagnostics.`);
  } else if (!primary) {
    lines.push('', 'The candidate failed validation without a diagnostic. Inspect the validation job.');
  }
  lines.push('', primary?.hint ? `**Next step** ${diagnosticLiteral(primary.hint)}` :
    'Review the reported check and correct the candidate or fixture against the Issue evidence.');
  return lines;
}

function failureMarkdown(manifest, report, attempt = 1) {
  const lines = ['## Profile Automation stopped', '', `Attempt: ${attempt}/${MAX_ATTEMPTS}`, ''];
  if (report?.retryable === false) lines.push('This failure requires a change to the request or maintainer intervention before retrying.', '');
  else if (report?.retryable === true) {
    lines.push(attempt >= MAX_ATTEMPTS ? 'All automatic attempts have been used.' : 'This failure is repairable.', '');
  }
  const source = report?.sourceContext;
  if (source?.type) {
    lines.push(`Official source: ${diagnosticLiteral(source.type)}${Number.isInteger(source.pages) ? ` (${source.pages} pages)` : ''}`, '');
  } else if (source?.fallback?.used) {
    lines.push(`Using decoder fallback after official source failure ${diagnosticLiteral(source.fallback.reasonCode || 'SOURCE_UNAVAILABLE')}.`, '');
  }
  if (manifest.status === 'blocked') {
    const { code, message } = manifest.blocker;
    const actions = {
      'insufficient-evidence': 'Edit the original Issue with the missing official reference or a verified payload and its expected values for the named mapping.',
      'evidence-conflict': 'Please clarify the disputed mapping in the original Issue. Keep the other information already supplied. If a documented device message conflicts with a validation rule, ask a maintainer to review that rule before retrying.',
      'unsupported-scope': 'Ask a maintainer to handle the request manually or narrow it to a supported device.'
    };
    lines.push(`**Evidence review** · ${diagnosticLiteral(code)}`, '', diagnosticLiteral(message, 1800), '',
      actions[code] || 'Review the blocker and update the original Issue before retrying.');
  } else if (manifest.status === 'invalid-agent-output') {
    lines.push(`**Agent output** · ${diagnosticLiteral(manifest.status)}`, '', diagnosticLiteral(manifest.reason || report?.error || 'Agent output could not be captured.'), '',
      'Check the Agent result against the output schema and the allowed candidate paths before rerunning generation.');
  } else {
    lines.push(...validationFeedback(report));
  }
  return [...lines, ''].join('\n');
}

function syncFailureMessage(outputPath, manifest, report, attempt = 1) {
  const target = path.resolve(outputPath);
  if (report && report.valid === true) {
    if (fs.existsSync(target)) fs.unlinkSync(target);
    return false;
  }
  writeText(target, failureMarkdown(manifest, report, attempt));
  return true;
}

function officialEvidenceCell(row, excerpts) {
  if (!Array.isArray(row.officialDocument)) return safeMarkdown(row.officialDocument || '—');
  if (!excerpts || excerpts.length !== row.officialDocument.length || !excerpts.length) {
    throw new Error('Verified PDF excerpts are missing from the clean validation report');
  }
  return excerpts.map(({ page, startLine, endLine, quote }) => {
    const location = startLine ? `p. ${page}, L${startLine}–${endLine}` : `p. ${page}`;
    const text = quote.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/\|/g, '&#124;').replace(/@/g, '&#64;').replace(/\r?\n/g, '<br>');
    return `${location} <code>${text}</code>`;
  }).join('<br>');
}

function evidenceTable(rows, verified) {
  const body = (rows || []).map((row, index) => (
    `| ${safeMarkdown(row.field)} | ${officialEvidenceCell(row, verified?.[index])} | ${safeMarkdown(row.decoder || '—')} | ${safeMarkdown(row.knownPayload || '—')} | ${safeMarkdown(row.resolution)} | ${safeMarkdown(row.resolvedValue)} | ${safeMarkdown(row.rationale)} |`
  ));
  return `| Field | Official document | Decoder | Known payload | Resolution | Value | Rationale |\n|---|---|---|---|---|---|---|\n${body.length ? body.join('\n') : '| — | — | — | — | — | — | No rows returned |'}`;
}

function automationMeta(body) {
  const match = String(body || '').match(/<!-- profile-automation:meta (\{[^\n]+\}) -->/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function preparePublish(candidateDirectory, validationReportPath, options = {}) {
  const directory = path.resolve(candidateDirectory);
  const manifest = readJson(path.join(directory, 'manifest.json'));
  const result = readJson(path.join(directory, 'agent-result.json'));
  const report = readJson(validationReportPath);
  if (manifest.status !== 'candidate' || report.valid !== true) throw new Error('Only a clean-validated candidate can be published');
  const reviewCycle = Number(options.reviewCycle || 0);
  const meta = {
    schemaVersion: 1,
    issueNumber: manifest.issueNumber,
    issueBodySha: manifest.issueBodySha,
    provider: options.provider,
    model: options.model,
    reviewCycle
  };
  const warnings = result.warnings && result.warnings.length
    ? result.warnings.map(item => `- ${safeMarkdown(item)}`).join('\n')
    : '- None.';
  const review = report.checks?.reviewedMapping;
  const reviewSource = review?.valid
    ? `- Matched merged review: ${review.pullRequest} (${review.fields.map(safeMarkdown).join(', ')})\n` +
      (review.readback ? `- Reviewed readback: ${safeMarkdown(review.readback.writableField)} mirrors ${safeMarkdown(review.readback.reportedField)}. ${review.readback.source}\n` : '')
    : '';
  const body = `<!-- profile-automation:meta ${JSON.stringify(meta)} -->\n` +
    `## Automated Profile evidence\n\n` +
    `- Issue: #${manifest.issueNumber}\n` +
    `- Issue body SHA: \`${manifest.issueBodySha}\`\n` +
    `- Provider/model: \`${safeMarkdown(options.provider)} / ${safeMarkdown(options.model)}\`\n` +
    `- Evidence level: **${safeMarkdown(result.evidenceLevel)}**\n` +
    `- fPort policy: \`${safeMarkdown(JSON.stringify(result.fPortPolicy))}\`\n` +
    reviewSource +
    `- Clean validation: **passed**\n` +
    `- Hardware verified: **no**\n\n` +
    `### Evidence matrix\n\n${evidenceTable(result.evidenceMatrix, report.checks?.pdfCitations?.excerpts)}\n\n` +
    `### Agent summary\n\n${safeMarkdown(result.summary)}\n\n` +
    `### Warnings\n\n${warnings}\n\n` +
    `> The automation will never mark this PR ready, approve it, or merge it.\n\n` +
    `Closes #${manifest.issueNumber}\n`;
  const prBodyPath = path.join(directory, 'pr-body.md');
  writeText(prBodyPath, body);
  appendGithubOutput('branch', `auto-profile-${manifest.issueNumber}`);
  appendGithubOutput('title', `Add: ${path.basename(manifest.profilePath, '.yaml')} BACnet profile`);
  appendGithubOutput('body_path', prBodyPath);
  appendGithubOutput('issue_number', manifest.issueNumber);
  appendGithubOutput('profile_path', manifest.profilePath);
  appendGithubOutput('fixture_path', manifest.fixturePath);
  return { manifest, result, report, prBodyPath, meta };
}

module.exports = {
  safeMarkdown,
  intakeComment,
  sourceFailureMarkdown,
  failureMarkdown,
  syncFailureMessage,
  reportErrors,
  evidenceTable,
  automationMeta,
  preparePublish
};
