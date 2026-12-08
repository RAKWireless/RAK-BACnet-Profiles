'use strict';

function normalized(text) {
  return text.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

function resolvePdfCitation(pages, citation) {
  const page = citation?.page;
  if (!Array.isArray(pages) || !Number.isSafeInteger(page) || page < 1 || page > pages.length) {
    throw new Error(`PDF page ${page} is unavailable`);
  }
  const [marker, ...lines] = pages[page - 1].split('\n');
  if (marker !== `--- Page ${page} ---` || !lines.length) throw new Error(`PDF page ${page} has no readable text`);

  if (Object.hasOwn(citation, 'quote')) {
    if (Object.hasOwn(citation, 'startLine') || Object.hasOwn(citation, 'endLine')) {
      throw new Error('Use a literal quote or a source line range');
    }
    const quote = typeof citation.quote === 'string' && normalized(citation.quote);
    if (!quote || !normalized(lines.join('\n')).includes(quote)) {
      throw new Error(`Quote does not occur contiguously on PDF page ${page}. Read the source and cite the exact passage or its line range.`);
    }
    return { page, quote };
  }

  const { startLine, endLine } = citation;
  if (!Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) ||
      startLine < 1 || endLine < startLine || endLine > lines.length) {
    throw new Error(`Invalid source lines ${startLine}–${endLine} on PDF page ${page}`);
  }
  const quote = lines.slice(startLine - 1, endLine).join('\n');
  if (!quote.trim() || quote.length > 1000) throw new Error(`Select a nonempty excerpt of at most 1000 characters on PDF page ${page}`);
  return { page, startLine, endLine, quote };
}

function validatePdfCitations(rows, source) {
  const errors = [];
  const excerpts = (rows || []).map((row, index) => {
    const citations = row.officialDocument;
    const label = `Evidence row ${index + 1} (${row.field})`;
    if (!Array.isArray(citations)) {
      if (source?.pdfCitationVersion === 1 &&
          (citations !== null || ['agreed', 'documentation-only'].includes(row.resolution))) {
        errors.push(`${label}: supply a page quote or source lines for the official PDF evidence`);
      }
      return null;
    }
    if (!citations.length) errors.push(`${label}: PDF citations are empty`);
    const verified = [];
    for (const citation of citations) {
      try {
        verified.push(resolvePdfCitation(source?.type === 'pdf' && source.pdfPageTexts, citation));
      } catch (error) {
        errors.push(`${label}: ${error.message}`);
      }
    }
    return verified;
  });
  return { valid: errors.length === 0, errors, excerpts };
}

module.exports = { resolvePdfCitation, validatePdfCitations };
