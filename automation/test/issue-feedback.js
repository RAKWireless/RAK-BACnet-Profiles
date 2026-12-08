'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { commandBuildStatus, commandCollectSource } = require('../src/cli');
const { GitHubClient } = require('../src/github-client');
const { parseIssue } = require('../src/issue-parser');
const { buildSourceBundle } = require('../src/evidence-contract');
const { sourceFailureMarkdown } = require('../src/status');
const { validateFixtureContract, repairFailures } = require('../../scripts/lib/validation/agent-candidate');

const CLI = path.join(__dirname, '../src/cli.js');

// Run the same CLI and artifact handoff as the validation job. Only GitHub I/O is local.
async function replayIssue(number, test) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `profile-feedback-${number}-`));
  const messagePath = path.join(directory, 'message.md');
  const reportPath = path.join(directory, 'report.json');
  const combinedPath = path.join(directory, 'combined.json');
  const sourcePath = path.join(directory, 'source-bundle.json');
  const outputPath = path.join(directory, 'github-output');
  const issue = { number, title: '[Profile Request] Feedback regression', body: 'Local regression' };
  const sha = parseIssue(issue).issueBodySha;
  const comments = [];
  const client = new GitHubClient('local/profiles', 'local-only');
  client.getIssue = async () => issue;
  client.setStateLabels = async () => {};
  client.request = async (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `/issues/${number}/comments?per_page=100`) return comments;
    if (method === 'POST' && endpoint === `/issues/${number}/comments`) {
      comments.push({ id: 1, user: { type: 'Bot' }, body: body.body });
    } else {
      assert.equal(method, 'PATCH');
      assert.equal(endpoint, '/issues/comments/1');
      comments[0].body = body.body;
    }
  };
  function validate(manifest, report, attempt, sources) {
    fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify({ ...manifest, issueNumber: number, issueBodySha: sha }));
    if (report) fs.writeFileSync(reportPath, JSON.stringify(report));
    else fs.rmSync(reportPath, { force: true });
    if (sources) {
      const bundle = buildSourceBundle({ intake: { issueNumber: number, issueBodySha: sha }, ...sources });
      fs.writeFileSync(sourcePath, JSON.stringify(bundle));
    }
    fs.writeFileSync(outputPath, '');
    execFileSync(process.execPath, [CLI, 'candidate-status',
      '--candidate', directory, '--report', reportPath, '--attempt', String(attempt),
      '--output', combinedPath, '--message-output', messagePath, '--source-bundle', sourcePath, '--issue-feedback'],
    { env: { GITHUB_OUTPUT: outputPath } });
    const combined = JSON.parse(fs.readFileSync(combinedPath, 'utf8'));
    const outputs = fs.readFileSync(outputPath, 'utf8');
    if (combined.valid) assert(!outputs.includes('failure_message<<'));
    else assert(outputs.includes(fs.readFileSync(messagePath, 'utf8')));
    return combined;
  }
  const post = args => commandBuildStatus({ 'issue-number': number, 'expected-sha': sha, ...args }, client);
  try {
    await test({ validate, post, comments, messagePath, directory, sha });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function testIssue39FailureFeedback() {
  // #39 ran with HTML evidence. One revision lacked battery scale evidence, another returned prose instead of JSON.
  await replayIssue(39, async ({ validate, post, comments, messagePath, directory, sha }) => {
    const blocker = { code: 'insufficient-evidence', message: 'The 0xBB battery record has unresolved raw-versus-0.01-V scaling evidence.', retryable: false };
    const source = { url: 'https://example.test/manual', type: 'html', pages: null, sha256: null, text: 'Private document body' };
    const report = validate({ status: 'blocked', blocker, retryable: false }, null, 1, { source });
    assert.equal(report.retryable, false);
    assert.equal(report.checks.evidence.code, blocker.code);
    await post({ state: 'blocked', message: messagePath });
    assert.match(comments[0].body, /insufficient-evidence/);
    assert.match(comments[0].body, /0xBB.*0\.01-V/);
    assert.match(comments[0].body, /before retrying/);
    assert.match(comments[0].body, /Edit the original Issue/);
    assert.match(comments[0].body, /Official source: .*html/);
    assert(!comments[0].body.includes(source.text));

    const requestPath = path.join(directory, 'request.json');
    const resultPath = path.join(directory, 'agent-result.json');
    fs.writeFileSync(requestPath, JSON.stringify({ issue: { number: 39, bodySha: sha }, execution: {} }));
    fs.writeFileSync(resultPath, "I've completed the profile.");
    const captureArgs = [CLI, 'capture-agent-output', '--request', requestPath, '--result', resultPath, '--output', directory];
    execFileSync(process.execPath, captureArgs, { env: {} });
    const capture = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
    assert.equal(capture.status, 'invalid-agent-output');
    assert.match(capture.reason, /not valid JSON/);
    const invalid = validate(capture, { valid: true }, 2);
    assert.equal(invalid.valid, false);
    assert.equal(invalid.retryable, true);
    assert.equal(invalid.error, capture.reason);
    await post({ state: 'blocked', message: messagePath });
    assert.equal(comments.length, 1);
    assert.match(comments[0].body, /Attempt: 2\/2/);
    assert.match(comments[0].body, /All automatic attempts have been used/);
    assert.match(comments[0].body, /invalid-agent-output/);
    assert.match(comments[0].body, /Unexpected token.*not valid JSON/);
    assert.doesNotMatch(comments[0].body, /0xBB|report was not produced/);

    // A capture exception after JSON parsing must survive the workflow's fallback step as well.
    const staleResult = JSON.parse(fs.readFileSync(path.join(__dirname, 'golden/issue-conflict-99/agent-result.json'), 'utf8'));
    fs.writeFileSync(resultPath, JSON.stringify({ ...staleResult, issueNumber: 39, issueBodySha: 'b'.repeat(64) }));
    const captureOutput = path.join(directory, 'capture-output');
    const rejected = spawnSync(process.execPath, captureArgs, { env: { GITHUB_OUTPUT: captureOutput } });
    assert.equal(rejected.status, 1);
    const failure = fs.readFileSync(captureOutput, 'utf8').match(/^failure_reason<<([^\n]+)\n(.+)\n\1$/m);
    assert(failure && failure[2].includes('prepared Issue body SHA'));
    execFileSync(process.execPath, [CLI, 'record-capture-failure', '--request', requestPath, '--output', directory],
      { env: { PROFILE_CAPTURE_FAILURE_REASON: failure[2] } });
    const preserved = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
    assert.equal(validate(preserved, null, 2).error, failure[2]);
  });
}

async function testIssue41RepairFeedback() {
  // #41's repair report compared result mode "ignored" against fixture mode "fixed".
  await replayIssue(41, async ({ validate, post, comments, messagePath }) => {
    const ignored = { mode: 'ignored', representativeFPort: 1, reason: 'Payload selects the message' };
    const fixture = { strict: true, evidenceLevel: 'documentation-only', testCases: [],
      robustness: { checkFuzz: true, checkTruncation: true, checkUnknownFPort: true },
      fPortPolicy: { mode: 'fixed', ports: [1], citation: 'Fixture' } };
    const result = { fPortPolicy: ignored, evidenceLevel: fixture.evidenceLevel };
    const checks = { fixtureContract: validateFixtureContract(fixture, result) };
    const failures = repairFailures({ checks });
    const manifest = { status: 'candidate', retryable: true };
    const source = { url: 'https://example.test/manual.pdf', type: 'pdf', pages: 9, sha256: null, text: 'Private document body' };
    const failed = validate(manifest, { valid: false, retryable: true, checks,
      repair: { primaryFailure: failures[0], failures } }, 1, { source });
    assert.equal(failed.repair.primaryFailure.code, 'FIXTURE_FPORT_POLICY_MISMATCH');
    assert.match(fs.readFileSync(messagePath, 'utf8'), /Attempt: 1\/2/);
    // Exercise terminal reporting when the known mismatch persists through the repair attempt.
    validate(manifest, failed, 2);
    await post({ state: 'blocked', message: messagePath });
    const feedback = comments[0].body;
    assert.match(feedback, /Attempt: 2\/2/);
    assert.match(feedback, /9 pages/);
    assert.match(feedback, /FIXTURE_FPORT_POLICY_MISMATCH/);
    assert.match(feedback, /fixtureContract/);
    assert.match(feedback, /fPortPolicy/);
    assert.match(feedback, /First difference at .*mode.*expected .*ignored.*actual .*fixed/);
    assert(feedback.includes(failures[0].hint));

    fixture.fPortPolicy = ignored;
    fixture.robustness.checkUnknownFPort = false;
    const repaired = validateFixtureContract(fixture, result);
    assert.equal(repaired.valid, true);
    assert.equal(validate(manifest, { valid: true, checks: { fixtureContract: repaired } }, 1).valid, true);
    assert.equal(fs.existsSync(messagePath), false);
    await post({ state: 'review', 'pr-url': 'https://github.com/local/profiles/pull/44' });
    assert.equal(comments.length, 1);
    assert.match(comments[0].body, /Draft PR.*pull\/44/);
    assert.doesNotMatch(comments[0].body, /FIXTURE_FPORT_POLICY_MISMATCH|Automation stopped/);
  });
}

async function testDocumentedPacketConflictFeedback() {
  await replayIssue(5, async ({ validate, post, messagePath, comments }) => {
    const blocker = { code: 'evidence-conflict', retryable: false,
      message: '03671001 is a documented temperature alarm and a prefix of the 03671001046871 report at fPort 85.' };
    const report = validate({ status: 'blocked', blocker, retryable: false }, null, 1);
    assert.equal(report.retryable, false);
    await post({ state: 'blocked', message: messagePath });
    assert.match(comments[0].body, /evidence-conflict/);
    assert(comments[0].body.includes(blocker.message));
    assert.match(comments[0].body, /ask a maintainer to review that rule/);
  });
}

async function testSourceFailureFeedback() {
  const error = { stage: 'source', code: 'SOURCE_UNAVAILABLE', message: 'Source download failed with HTTP 404' };
  const decoderError = { code: 'ENOENT', message: 'Decoder unavailable for contact@example.test\n@maintainers' };
  const reason = sourceFailureMarkdown({ error, sourceError: error, decoderError });
  await replayIssue(39, async ({ post, comments, directory, validate }) => {
    await post({ state: 'blocked', reason });
    assert.match(comments[0].body, /Source collection.*SOURCE_UNAVAILABLE/);
    assert.match(comments[0].body, /HTTP 404/);
    assert.match(comments[0].body, /Decoder unavailable/);
    assert.match(comments[0].body, /Product Manual\/Datasheet/);
    assert.doesNotMatch(comments[0].body, /contact@example.test|@maintainers/);
    await post({ state: 'blocked', reason: 'obsolete feedback', 'expected-sha': 'a'.repeat(64) });
    assert.doesNotMatch(comments[0].body, /obsolete feedback/);

    const githubOutput = path.join(directory, 'collect-output');
    const previousOutput = process.env.GITHUB_OUTPUT;
    try {
      process.env.GITHUB_OUTPUT = githubOutput;
      await assert.rejects(commandCollectSource({ 'issue-number': 39 }, {
        getIssue: async () => { throw new Error('Issue request failed with HTTP 503'); }
      }), /HTTP 503/);
      const outputs = fs.readFileSync(githubOutput, 'utf8');
      assert.match(outputs, /^failure_message<</);
      assert.match(outputs, /INTAKE_UNAVAILABLE/);
      assert.match(outputs, /HTTP 503/);
    } finally {
      if (previousOutput === undefined) delete process.env.GITHUB_OUTPUT;
      else process.env.GITHUB_OUTPUT = previousOutput;
    }

    const candidate = { status: 'candidate', retryable: true };
    const missing = validate(candidate, null, 2, { decoder: { authority: 'user-provided' }, sourceError: error });
    assert.equal(missing.code, 'VALIDATION_REPORT_MISSING');
    assert.equal(missing.sourceContext.fallback.reasonCode, error.code);
    const invalid = validate(candidate, { valid: 'invalid' }, 2);
    assert.equal(invalid.code, 'VALIDATION_REPORT_INVALID');
  });
  assert.equal(sourceFailureMarkdown({ error: null, sourceError: error }), '');
}

module.exports = { testIssue39FailureFeedback, testIssue41RepairFeedback, testDocumentedPacketConflictFeedback, testSourceFailureFeedback };
