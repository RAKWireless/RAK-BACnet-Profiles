'use strict';

const { MAX_SOURCE_TEXT } = require('./config');
const { scrubPII } = require('./pii-scrubber');

// Independent column roles in a single header line, together with actual data rows,
// distinguish a wire-format table from a chapter title or table of contents entry.
const COLUMN_ROLES = [
  /\b(?:field|item|quantity|parameter|description)\b|字段|参数|描述/i,
  /\b(?:reg|register|addr|address|channel|offset|bit|bytes?|length)\b|地址|通道|字节|偏移/i,
  /\b(?:type|format|encoding|s\/u)\b|类型|编码/i,
  /\b(?:units?|resolution|scale|scaling|factor|sf)\b|单位|分辨率|倍率/i
];
const ENCODED_VALUE = /\b(?:0x[\da-f]+|u?int(?:8|16|24|32|64)|float(?:32|64)|little[- ]endian|big[- ]endian)\b/i;
const PROTOCOL_SECTION = /\b(?:payload|uplink|downlink|registers?|telegram|frame format|data format|protocol)\b|载荷|协议|寄存器/i;

function tableScore(text, names) {
  const lines = text.split('\n');
  let columns = 0;
  let dataRows = 0;
  for (const line of lines) {
    if (!line.includes('\t')) continue;
    columns = Math.max(columns, COLUMN_ROLES.filter(pattern => pattern.test(line)).length);
    if (ENCODED_VALUE.test(line) || (/\d/.test(line) && line.split('\t').length >= 3)) dataRows++;
  }
  const encoded = ENCODED_VALUE.test(text);
  if (!dataRows || (columns < 2 && !(encoded && dataRows >= 2))) return 0;
  if (!encoded && !PROTOCOL_SECTION.test(text) && columns < 3) return 0;
  const lower = text.toLowerCase();
  const matched = names.filter(name => lower.includes(name)).length;
  return columns * 2 + Math.min(dataRows, 5) + (encoded ? 3 : 0) + Math.min(matched, 3) * 2;
}

function selectPdfPages(pageTexts, intake = {}, budget = MAX_SOURCE_TEXT, { retainFullText = false } = {}) {
  const names = (intake.requestedMappings || []).map(row => String(row.name || '').trim().toLowerCase()).filter(Boolean);
  const ranges = (intake.bacnetMappingReferences || []).map(ref => /^(\d+)(?:-(\d+))?$/.exec(ref.pages))
    .filter(Boolean).map(([, start, end]) => [Number(start), Number(end || start)]);
  const pages = pageTexts.map((raw, index) => {
    const number = index + 1;
    const text = scrubPII(raw || '');
    const cited = ranges.some(([start, end]) => number >= start && number <= end);
    return { number, text, score: tableScore(text, names), cited };
  });
  const targets = pages.filter(page => page.cited || page.score > 0)
    .sort((a, b) => Number(b.cited) - Number(a.cited) || b.score - a.score || a.number - b.number);
  const selected = new Set();
  let used = 0;
  function include(page) {
    if (!page?.text || selected.has(page.number)) return;
    const length = page.text.length + (selected.size ? 2 : 0);
    if (used + length <= budget) {
      selected.add(page.number);
      used += length;
    }
  }
  for (const page of targets) include(page);
  for (const page of targets) {
    if (!selected.has(page.number)) continue;
    include(pages[page.number - 2]);
    include(pages[page.number]);
  }
  for (const page of pages) include(page);
  const kept = pages.filter(page => selected.has(page.number));
  const text = kept.map(page => page.text).join('\n\n');
  if (!retainFullText && !kept.some(page => page.text.includes('\n'))) {
    throw Object.assign(new Error('No readable PDF page fits within the source text budget'), { code: 'PDF_PAGE_BUDGET_EXCEEDED' });
  }
  return {
    text,
    ...(retainFullText ? { pdfCitationVersion: 1, pdfPageTexts: pages.map(page => page.text) } : {}),
    pdfSelection: {
      tableCandidates: pages.filter(page => page.score > 0).map(page => page.number),
      omittedPages: pages.filter(page => !selected.has(page.number)).map(page => page.number)
    }
  };
}

module.exports = { selectPdfPages };
