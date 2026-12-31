use std::collections::HashSet;

const MAX_QUERY_TERMS: usize = 24;

/// Returns true if `c` belongs to CJK ideographs, Kana, or Hangul scripts.
#[inline]
pub fn is_cjk(c: char) -> bool {
    matches!(
        c,
        '\u{3040}'..='\u{309F}' // Hiragana
        | '\u{30A0}'..='\u{30FF}' // Katakana
        | '\u{3400}'..='\u{4DBF}' // CJK Ext A
        | '\u{4E00}'..='\u{9FFF}' // CJK Unified Ideographs
        | '\u{AC00}'..='\u{D7AF}' // Hangul Syllables
        | '\u{F900}'..='\u{FAFF}' // CJK Compatibility Ideographs
        | '\u{20000}'..='\u{2A6DF}' // CJK Ext B
        | '\u{2A700}'..='\u{2B73F}' // CJK Ext C
        | '\u{2B740}'..='\u{2B81F}' // CJK Ext D
        | '\u{2B820}'..='\u{2CEAF}' // CJK Ext E
        | '\u{2CEB0}'..='\u{2EBEF}' // CJK Ext F
        | '\u{30000}'..='\u{3134F}' // CJK Ext G
    )
}

#[inline]
fn is_ascii_word_char(c: char) -> bool {
    c.is_alphanumeric() && !is_cjk(c)
}

/// Tokenizes mixed CJK + ASCII/alphanumeric text into a space-delimited string for FTS5 indexing.
///
/// - CJK runs emit overlapping bigrams plus unigrams so both multi-character and single-character
///   queries match accurately.
/// - ASCII/alphanumeric tokens preserve internal `-` and `_` (e.g. SKUs like `EN-204`, invoice IDs)
///   lowercased, AND emit split sub-tokens (`en`, `204`) so partial queries also hit.
pub fn tokenize_for_fts(text: &str) -> String {
    let mut tokens: Vec<String> = Vec::new();
    let chars: Vec<char> = text.chars().collect();
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        if is_cjk(ch) {
            let start = i;
            while i < chars.len() && is_cjk(chars[i]) {
                i += 1;
            }
            let run = &chars[start..i];
            if run.len() == 1 {
                tokens.push(run[0].to_string());
            } else {
                for w in run.windows(2) {
                    let mut bg = String::with_capacity(w[0].len_utf8() + w[1].len_utf8());
                    bg.push(w[0]);
                    bg.push(w[1]);
                    tokens.push(bg);
                }
                for &c in run {
                    tokens.push(c.to_string());
                }
            }
        } else if is_ascii_word_char(ch) {
            let start = i;
            while i < chars.len() {
                let c = chars[i];
                if is_ascii_word_char(c) {
                    i += 1;
                } else if (c == '-' || c == '_')
                    && i + 1 < chars.len()
                    && is_ascii_word_char(chars[i + 1])
                {
                    i += 1;
                } else {
                    break;
                }
            }
            let raw: String = chars[start..i].iter().collect();
            let lower = raw.to_lowercase();
            let has_sep = lower.contains('-') || lower.contains('_');
            tokens.push(lower.clone());
            if has_sep {
                for part in lower.split(['-', '_']) {
                    if !part.is_empty() {
                        tokens.push(part.to_string());
                    }
                }
            }
        } else {
            i += 1;
        }
    }

    tokens.join(" ")
}

/// Builds a safe FTS5 MATCH expression from a raw user query.
///
/// Every token is double-quoted with internal quotes escaped so FTS5 operators (`AND`, `OR`, `NOT`,
/// `*`, `^`, `:`, `-`, `(`, `)`) can never cause syntax errors or query injection.
/// Returns `None` when the query contains no searchable terms.
pub fn build_fts_query(query: &str) -> Option<String> {
    let mut terms: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let chars: Vec<char> = query.chars().collect();
    let mut i = 0;

    let mut push_term = |t: String| {
        if terms.len() >= MAX_QUERY_TERMS || t.is_empty() {
            return;
        }
        if seen.insert(t.clone()) {
            terms.push(t);
        }
    };

    while i < chars.len() {
        let ch = chars[i];
        if is_cjk(ch) {
            let start = i;
            while i < chars.len() && is_cjk(chars[i]) {
                i += 1;
            }
            let run = &chars[start..i];
            if run.len() == 1 {
                push_term(run[0].to_string());
            } else {
                for w in run.windows(2) {
                    let mut bg = String::with_capacity(w[0].len_utf8() + w[1].len_utf8());
                    bg.push(w[0]);
                    bg.push(w[1]);
                    push_term(bg);
                }
            }
        } else if is_ascii_word_char(ch) {
            let start = i;
            while i < chars.len() {
                let c = chars[i];
                if is_ascii_word_char(c) {
                    i += 1;
                } else if (c == '-' || c == '_')
                    && i + 1 < chars.len()
                    && is_ascii_word_char(chars[i + 1])
                {
                    i += 1;
                } else {
                    break;
                }
            }
            let raw: String = chars[start..i].iter().collect();
            push_term(raw.to_lowercase());
        } else {
            i += 1;
        }
    }

    if terms.is_empty() {
        return None;
    }

    let quoted: Vec<String> = terms
        .into_iter()
        .map(|t| format!("\"{}\"", t.replace('"', "\"\"")))
        .collect();

    Some(quoted.join(" AND "))
}

/// Extracts lowercased query terms (bigrams for multi-char CJK, unigrams for 1-char CJK,
/// word/SKU tokens for ASCII) useful for checking whether OCR text matched the query.
pub fn extract_query_terms(query: &str) -> Vec<String> {
    let mut terms = Vec::new();
    let mut seen = HashSet::new();
    let chars: Vec<char> = query.chars().collect();
    let mut i = 0;

    while i < chars.len() && terms.len() < MAX_QUERY_TERMS {
        let ch = chars[i];
        if is_cjk(ch) {
            let start = i;
            while i < chars.len() && is_cjk(chars[i]) {
                i += 1;
            }
            let run = &chars[start..i];
            if run.len() == 1 {
                let t = run[0].to_string();
                if seen.insert(t.clone()) {
                    terms.push(t);
                }
            } else {
                for w in run.windows(2) {
                    let mut bg = String::with_capacity(w[0].len_utf8() + w[1].len_utf8());
                    bg.push(w[0]);
                    bg.push(w[1]);
                    if seen.insert(bg.clone()) {
                        terms.push(bg);
                    }
                }
            }
        } else if is_ascii_word_char(ch) {
            let start = i;
            while i < chars.len() {
                let c = chars[i];
                if is_ascii_word_char(c) {
                    i += 1;
                } else if (c == '-' || c == '_')
                    && i + 1 < chars.len()
                    && is_ascii_word_char(chars[i + 1])
                {
                    i += 1;
                } else {
                    break;
                }
            }
            let t: String = chars[start..i].iter().collect::<String>().to_lowercase();
            if seen.insert(t.clone()) {
                terms.push(t);
            }
        } else {
            i += 1;
        }
    }
    terms
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenizes_cjk_bigrams_and_unigrams() {
        let tok = tokenize_for_fts("珐琅耳钉");
        assert!(tok.contains("珐琅"));
        assert!(tok.contains("琅耳"));
        assert!(tok.contains("耳钉"));
        assert!(tok.contains('珐'));
        assert!(tok.contains('钉'));
    }

    #[test]
    fn tokenizes_single_cjk_char() {
        assert_eq!(tokenize_for_fts("猫"), "猫");
        assert_eq!(build_fts_query("猫"), Some("\"猫\"".to_string()));
    }

    #[test]
    fn preserves_sku_and_subtokens() {
        let tok = tokenize_for_fts("EN-204 蓝绿蝴蝶 INV_2025-09");
        assert!(tok.contains("en-204"));
        assert!(tok.contains(" en "));
        assert!(tok.contains("204"));
        assert!(tok.contains("inv_2025-09"));
        assert!(tok.contains("蓝绿"));
        assert!(tok.contains("蝴蝶"));
    }

    #[test]
    fn escapes_fts_syntax_safely() {
        assert_eq!(build_fts_query(""), None);
        assert_eq!(build_fts_query("!!! --- ***"), None);
        let q = build_fts_query("EN-204 OR NOT (\"test\"*) : ^").unwrap();
        assert_eq!(q, "\"en-204\" AND \"or\" AND \"not\" AND \"test\"");
    }
}
