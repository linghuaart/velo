import React from 'react';

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const JAPANESE_KANA_RE = /[\u3040-\u30ff]/;
const MEANINGFUL_CHAR_RE = /[A-Za-z0-9\u4e00-\u9fff\u3400-\u4dbf]/;

/**
 * Cleans legacy Vision OCR gibberish (e.g. Japanese kana / isolated symbols hallucinated
 * on enamel filigree patterns in older index rows) before rendering excerpts in UI cards.
 */
export function sanitizeDisplayExcerpt(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const kept: string[] = [];
  let totalMeaningful = 0;

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || JAPANESE_KANA_RE.test(line)) continue;
    const nonSpace = Array.from(line).filter((ch) => !/\s/.test(ch));
    if (nonSpace.length < 2) continue;
    const meaningful = nonSpace.filter((ch) => MEANINGFUL_CHAR_RE.test(ch)).length;
    if (meaningful < 2 || meaningful * 2 < nonSpace.length) continue;
    kept.push(line);
    totalMeaningful += meaningful;
  }

  if (totalMeaningful < 2 || kept.length === 0) return null;
  return kept.join('\n');
}

/**
 * Safely highlights matched query terms in filenames, OCR text, or document snippets
 * using `<mark className="velo-ai-highlight">` with zero dangerouslySetInnerHTML.
 */
export function renderHighlightedText(
  text: string,
  terms: readonly string[] | undefined,
): React.ReactNode {
  if (!text || !terms || terms.length === 0) {
    return text;
  }

  const cleaned = Array.from(
    new Set(
      terms
        .map((t) => t.trim())
        .filter((t) => t.length > 0),
    ),
  )
    .sort((a, b) => b.length - a.length)
    .slice(0, 16);

  if (cleaned.length === 0) {
    return text;
  }

  const pattern = new RegExp(`(${cleaned.map(escapeRegExp).join('|')})`, 'gi');
  const parts = text.split(pattern);
  if (parts.length <= 1) {
    return text;
  }

  const lowerSet = new Set(cleaned.map((t) => t.toLowerCase()));
  return parts.map((part, idx) =>
    lowerSet.has(part.toLowerCase()) ? (
      <mark key={idx} className="velo-ai-highlight">
        {part}
      </mark>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    ),
  );
}
