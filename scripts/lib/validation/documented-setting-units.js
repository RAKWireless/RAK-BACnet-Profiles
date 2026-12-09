'use strict';

const { isWritableMapping } = require('./profile-semantics');
const { normalizeUnit, parseRequestedMappings } = require('./requested-mapping');

const DURATION_UNITS = new Set(['milliseconds', 'seconds', 'minutes', 'hours', 'days']);

function rawRequests(mappingText) {
  const exceptions = new Set();
  let name = '*'; // Text before the first mapping can apply to the entire request.
  const raw = /\b(?:raw|counts?|dimensionless|unitless|no\s*units?)\b|\(\s*(?:nil|n\/a|none)\s*\)/i;
  if (raw.test(mappingText)) {
    for (const line of mappingText.split(/\r?\n/)) {
      const [mapping] = parseRequestedMappings(line);
      if (mapping) name = mapping.name.toLowerCase();
      if (raw.test(line)) exceptions.add(name);
    }
  }
  return exceptions;
}

function citedDuration(parameter, pair, evidenceMatrix, excerpts) {
  const names = new Set(pair.map(([, entry]) => entry.name.toLowerCase()));
  // Position and width bind the unit to this parameter even when a quoted PDF
  // table has been normalized to a single line.
  const pattern = new RegExp('(?:^|\\s)\\d+(?:[-–]\\d+)?\\s+\\d+\\s+' + RegExp.escape(parameter) +
    '\\s+(?:\\(([^()]{1,40})\\)|units?\\s*:\\s*([^.;\\n]{1,40})(?=[.;\\n]|$))', 'gi');
  const units = new Map();
  for (const [index, row] of evidenceMatrix.entries()) {
    if (!names.has(String(row.field || '').trim().toLowerCase())) continue;
    for (const {quote, page} of excerpts[index] || []) {
      for (const match of quote.matchAll(pattern)) {
        units.set(normalizeUnit((match[1] || match[2]).trim()), page);
      }
    }
  }
  if (units.size !== 1) return null;
  const [[unit, page]] = units;
  return DURATION_UNITS.has(unit) ? {unit, page} : null;
}

function validateSettingUnits(profile, evidenceMatrix, citations, mappingText) {
  const failures = [];
  if (!citations.valid || !citations.excerpts?.length) {
    return { valid: true, errors: [], failures };
  }
  const raw = rawRequests(mappingText || '');
  const entries = Object.entries(profile.datatype || {});
  for (const [writeKey, write] of entries) {
    const match = /^set\s+(.+)$/i.exec(write?.name || '');
    if (!match || !isWritableMapping(write) || !/^Analog/.test(write.type)) continue;
    const parameter = match[1].trim();
    const reads = entries.filter(([, entry]) => !isWritableMapping(entry) && /^Analog/.test(entry?.type) &&
      String(entry.name).replace(/^get\s+/i, '').trim().toLowerCase() === parameter.toLowerCase());
    if (reads.length !== 1) continue;
    const pair = [reads[0], [writeKey, write]];
    if (raw.has('*') || pair.some(([, entry]) => raw.has(entry.name.toLowerCase()))) continue;
    const duration = citedDuration(parameter, pair, evidenceMatrix || [], citations.excerpts);
    if (!duration) continue;
    for (const [channel, entry] of pair) {
      if (entry.units && entry.units !== 'noUnits') continue;
      failures.push({
        code: 'DOCUMENTED_SETTING_UNIT_MISSING', checkPath: 'documentedSettingUnits',
        field: entry.name, channel: Number(channel),
        message: `'${entry.name}' omits a unit. Its cited PDF table gives '${parameter}' in ${duration.unit} on page ${duration.page}.`,
        rule: 'A physical duration setting with an unambiguous cited unit must declare its engineering unit',
        hint: 'Check the table and keep datatype, decoded values, resolved mappings and fixture consistent, including readback.'
      });
    }
  }
  return { valid: !failures.length, errors: failures.map(failure => failure.message), failures };
}

module.exports = { validateSettingUnits };
