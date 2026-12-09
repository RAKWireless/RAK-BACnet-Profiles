'use strict';

const fs = require('node:fs');
const { resolvePdfCitation } = require('./pdf-citations');

function words(text) {
  return text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
}

function lookupPdf(pages, command, value, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Offset must be a non-negative integer');
  if (command === 'read') {
    const page = Number(value);
    if (!Number.isSafeInteger(page) || page < 1 || page > pages.length) throw new Error('Unknown physical PDF page');
    const body = pages[page - 1];
    if (offset > body.length) throw new Error('Offset exceeds page length');
    const text = body.slice(offset, offset + 6000);
    const end = offset + text.length;
    return { page, offset, text, nextOffset: end < body.length ? end : null };
  }
  const terms = [...new Set(words(String(value)))];
  if (command !== 'search' || !terms.length) throw new Error('Use search with field words, or read with a physical page number');
  const matches = [];
  for (const [index, body] of pages.entries()) {
    const seen = new Set();
    let lineScore = 0;
    let position = body.indexOf('\n') + 1;
    let best;
    // The opening physical-page marker is metadata, not searchable evidence.
    for (const [index, line] of body.split('\n').slice(1).entries()) {
      const lineWords = new Set(words(line));
      const hits = terms.filter(term => lineWords.has(term));
      for (const term of hits) seen.add(term);
      if (hits.length > lineScore) {
        lineScore = hits.length;
        best = { line: index + 1, snippet: line.slice(0, 240), offset: position };
      }
      position += line.length + 1;
    }
    if (best) matches.push({ page: index + 1, matched: seen.size, lineScore,
      line: best.line, snippet: best.snippet, offset: best.offset });
  }
  matches.sort((a, b) => b.matched - a.matched || b.lineScore - a.lineScore || a.page - b.page);
  const end = offset + 8;
  return { total: matches.length, matches: matches.slice(offset, end), nextOffset: end < matches.length ? end : null };
}

if (require.main === module) {
  try {
    const [command, value, offset, endLine] = process.argv.slice(2);
    if (!value) throw new Error('Usage: node automation/src/pdf-lookup.js search QUERY [offset] | read PAGE [offset] | quote PAGE FIRST_LINE LAST_LINE');
    const pages = JSON.parse(fs.readFileSync('.profile-agent/input/official-document-pages.json', 'utf8'));
    const result = command === 'quote'
      ? resolvePdfCitation(pages, { page: Number(value), startLine: Number(offset), endLine: Number(endLine) })
      : lookupPdf(pages, command, value, Number(offset || 0));
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { lookupPdf };
