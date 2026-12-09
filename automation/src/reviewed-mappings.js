'use strict';

const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const catalog = require('../config/reviewed-mappings.json');

function digest(text) {
  return createHash('sha256').update(text).digest('hex');
}

// Match the old request's mapping scope. A newer request may include different
// payloads or measurements. Those remain independent evidence.
function matchingRecord(intake, source, records = catalog) {
  if (!source?.sha256 || !intake.bacnetMapping) return null;
  const scope = digest(intake.bacnetMapping.trim().replace(/\s+/gu, ' '));
  const matches = records.filter(record => record.vendor === intake.vendor && record.model === intake.model &&
    record.sourceSha256 === source.sha256 && record.mappingSha256 === scope);
  return matches.length === 1 ? matches[0] : null;
}

function verifiedDecision(record, rows, issueSha) {
  if (!record || !Array.isArray(rows) || digest(JSON.stringify(rows)) !== record.rowsSha256) return null;
  return {
    pullRequest: `https://github.com/${record.repository}/pull/${record.pullNumber}`,
    mergeCommit: record.mergeCommit,
    sourceSha256: record.sourceSha256,
    ...(record.readback && { readback: record.readback }),
    ...(issueSha && record.unmeasuredIssueBodySha === issueSha && { documentationOnlyFields: record.fields }),
    rows
  };
}

function verifyPreparedReview(intake, source, review) {
  const verified = verifiedDecision(matchingRecord(intake, source), review.rows, intake.issueBodySha || intake.bodySha);
  // Earlier frozen review bundles predate the optional readback and provenance properties.
  if (verified && !Object.hasOwn(review, 'readback')) delete verified.readback;
  if (verified && !Object.hasOwn(review, 'documentationOnlyFields')) delete verified.documentationOnlyFields;
  if (!verified || !isDeepStrictEqual(review, verified)) throw new Error('Reviewed mapping does not match its registered source, request and review');
}

async function collectReviewedMappings(bundle, records = catalog, fetchPull = fetch) {
  const record = matchingRecord(bundle.intake, bundle.source, records);
  if (!record) return null;
  try {
    const url = `https://api.github.com/repos/${record.repository}/pulls/${record.pullNumber}`;
    const response = await fetchPull(url, { signal: AbortSignal.timeout(10000), redirect: 'error' });
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
    const pr = await response.json();
    if (!pr.merged_at || pr.merge_commit_sha !== record.mergeCommit || pr.base?.repo?.full_name !== record.repository ||
        pr.number !== record.pullNumber) throw new Error('merged review identity changed');
    // Read just the field name and official-document interpretation. Never
    // include fixture vectors, observed outputs, code, or free-form PR text.
    const matrix = String(pr.body || '').split('### Evidence matrix\n\n')[1]?.split('\n\n')[0] || '';
    const rows = matrix.split('\n').filter(line => line.startsWith('| ')).map(line => {
      const [field, interpretation] = line.slice(2).split(' | ');
      return { field, interpretation };
    }).filter(row => record.fields.includes(row.field));
    const decision = verifiedDecision(record, rows, bundle.intake.issueBodySha);
    if (!decision) throw new Error('registered review rows changed');
    return decision;
  } catch (error) {
    console.warn(`Optional reviewed mapping unavailable for ${record.repository}#${record.pullNumber}: ${error.message}`);
    return null;
  }
}

module.exports = { collectReviewedMappings, verifyPreparedReview };
