import React from 'react';

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
