use crate::SegmentKind;
use hashbrown::HashMap;
use pinyin::ToPinyinMulti;
use std::sync::{LazyLock, RwLock};

/// Per-generation upper bound on cached filename pinyin entries.
/// The 2-generation cache holds at most `2 * MAX_CACHE_GEN_ENTRIES` entries
/// and rotates smoothly without clearing hot entries all at once.
const MAX_CACHE_GEN_ENTRIES: usize = 32_768;

#[derive(Clone, Debug)]
enum CharTokens {
    Pinyin {
        full: Box<[&'static str]>,
        initials: Box<[&'static str]>,
    },
    Literal(Box<str>),
}

impl CharTokens {
    #[inline]
    fn for_each_reading(&self, use_initials: bool, mut f: impl FnMut(&str)) {
        match self {
            CharTokens::Pinyin { full, initials } => {
                let readings = if use_initials { initials } else { full };
                for &r in readings.iter() {
                    f(r);
                }
            }
            CharTokens::Literal(lit) => f(lit.as_ref()),
        }
    }
}

#[derive(Default)]
struct BoundedPinyinCache {
    curr: HashMap<String, Box<[CharTokens]>>,
    prev: HashMap<String, Box<[CharTokens]>>,
}

impl BoundedPinyinCache {
    #[inline]
    fn get(&self, key: &str) -> Option<&[CharTokens]> {
        self.curr
            .get(key)
            .or_else(|| self.prev.get(key))
            .map(Box::as_ref)
    }

    fn insert(&mut self, key: String, value: Box<[CharTokens]>) {
        if self.curr.contains_key(&key) {
            return;
        }
        if self.curr.len() >= MAX_CACHE_GEN_ENTRIES {
            self.prev = std::mem::take(&mut self.curr);
        }
        self.curr.insert(key, value);
    }
}

static PINYIN_CACHE: LazyLock<RwLock<BoundedPinyinCache>> =
    LazyLock::new(|| RwLock::new(BoundedPinyinCache::default()));

/// Fast CJK check. Pure-ASCII strings return `false` immediately without iterating chars.
#[inline]
pub(crate) fn has_cjk(s: &str) -> bool {
    if s.is_ascii() {
        return false;
    }
    s.chars().any(is_cjk_char)
}

#[inline]
fn is_cjk_char(ch: char) -> bool {
    matches!(
        ch,
        '\u{4E00}'..='\u{9FFF}'
            | '\u{3400}'..='\u{4DBF}'
            | '\u{F900}'..='\u{FAFF}'
            | '\u{20000}'..='\u{2CEAF}'
            | '\u{2CEB0}'..='\u{2EBEF}'
            | '\u{30000}'..='\u{3134F}'
    )
}

/// Returns true when `s` is a valid pinyin query token: non-empty, ASCII alphanumeric only,
/// and containing at least one ASCII letter (e.g. `ht`, `hetong`, `2026ht`, `xmgl`).
/// Rejects wildcards (`*`, `?`), path separators (`/`), pure digits (`2026`), and non-ASCII text.
#[inline]
pub(crate) fn is_pinyin_query(s: &str) -> bool {
    !s.is_empty()
        && s.bytes().all(|b| b.is_ascii_alphanumeric())
        && s.bytes().any(|b| b.is_ascii_alphabetic())
}

/// Matches a filename candidate against a lowercased ASCII pinyin query.
/// Pure-ASCII and non-CJK candidates immediately return `false`.
pub(crate) fn matches_pinyin(candidate: &str, needle_lower: &str, kind: SegmentKind) -> bool {
    if candidate.is_ascii() || needle_lower.is_empty() {
        return false;
    }
    if !has_cjk(candidate) {
        return false;
    }

    if let Ok(cache) = PINYIN_CACHE.read()
        && let Some(tokens) = cache.get(candidate)
    {
        return tokens_match(tokens, needle_lower, kind);
    }

    let tokens = tokenize_pinyin(candidate);
    let matched = tokens_match(&tokens, needle_lower, kind);

    if let Ok(mut cache) = PINYIN_CACHE.write() {
        cache.insert(candidate.to_owned(), tokens);
    }

    matched
}

fn tokenize_pinyin(candidate: &str) -> Box<[CharTokens]> {
    let mut tokens = Vec::with_capacity(candidate.chars().count());

    for ch in candidate.chars() {
        if let Some(multi) = ch.to_pinyin_multi() {
            let mut full: Vec<&'static str> = Vec::with_capacity(multi.count());
            let mut initials: Vec<&'static str> = Vec::with_capacity(multi.count());
            for py in multi {
                let plain = py.plain();
                if !full.contains(&plain) {
                    full.push(plain);
                }
                let first = py.first_letter();
                if !initials.contains(&first) {
                    initials.push(first);
                }
            }
            tokens.push(CharTokens::Pinyin {
                full: full.into_boxed_slice(),
                initials: initials.into_boxed_slice(),
            });
        } else if ch.is_ascii() {
            let mut buf = [0u8; 4];
            let lower = ch.to_ascii_lowercase().encode_utf8(&mut buf);
            tokens.push(CharTokens::Literal(lower.into()));
        } else {
            let lower: String = ch.to_lowercase().collect();
            tokens.push(CharTokens::Literal(lower.into_boxed_str()));
        }
    }

    tokens.into_boxed_slice()
}

#[inline]
fn tokens_match(tokens: &[CharTokens], needle_lower: &str, kind: SegmentKind) -> bool {
    let m = needle_lower.len();
    let mut states = vec![false; m + 1];
    let mut next = vec![false; m + 1];
    match_stream(tokens, needle_lower, kind, false, &mut states, &mut next)
        || match_stream(tokens, needle_lower, kind, true, &mut states, &mut next)
}

/// NFA/DP matcher over per-character multi-reading tokens.
/// Runs in O(chars * avg_readings * needle_len) with zero exponential variant expansion.
fn match_stream(
    tokens: &[CharTokens],
    needle_lower: &str,
    kind: SegmentKind,
    use_initials: bool,
    states: &mut [bool],
    next: &mut [bool],
) -> bool {
    let needle = needle_lower.as_bytes();
    let m = needle.len();
    states.fill(false);
    states[0] = true;

    match kind {
        SegmentKind::Exact => {
            for tok in tokens {
                next.fill(false);
                let mut any = false;
                for p in 0..m {
                    if !states[p] {
                        continue;
                    }
                    let rem = &needle[p..];
                    tok.for_each_reading(use_initials, |r| {
                        let rb = r.as_bytes();
                        if rem.starts_with(rb) {
                            next[p + rb.len()] = true;
                            any = true;
                        }
                    });
                }
                if !any {
                    return false;
                }
                states.copy_from_slice(next);
            }
            states[m]
        }
        SegmentKind::Prefix => {
            for tok in tokens {
                next.fill(false);
                let mut matched_full = false;
                let mut any = false;
                for p in 0..m {
                    if !states[p] {
                        continue;
                    }
                    let rem = &needle[p..];
                    tok.for_each_reading(use_initials, |r| {
                        if matched_full {
                            return;
                        }
                        let rb = r.as_bytes();
                        if rb.len() >= rem.len() {
                            if rb.starts_with(rem) {
                                matched_full = true;
                            }
                        } else if rem.starts_with(rb) {
                            next[p + rb.len()] = true;
                            any = true;
                        }
                    });
                    if matched_full {
                        return true;
                    }
                }
                if !any {
                    return false;
                }
                states.copy_from_slice(next);
            }
            false
        }
        SegmentKind::Suffix => {
            for tok in tokens {
                next.fill(false);
                for p in 0..m {
                    if !states[p] {
                        continue;
                    }
                    let rem = &needle[p..];
                    tok.for_each_reading(use_initials, |r| {
                        let rb = r.as_bytes();
                        if rem.starts_with(rb) {
                            next[p + rb.len()] = true;
                        }
                    });
                }
                // Allow suffix matches starting strictly inside a reading.
                tok.for_each_reading(use_initials, |r| {
                    let rb = r.as_bytes();
                    for k in 1..rb.len() {
                        if !r.is_char_boundary(k) {
                            continue;
                        }
                        let suffix = &rb[k..];
                        if needle.starts_with(suffix) {
                            next[suffix.len()] = true;
                        }
                    }
                });
                states.copy_from_slice(next);
                states[0] = true;
            }
            states[m]
        }
        SegmentKind::Substr => {
            for tok in tokens {
                next.fill(false);
                let mut matched_full = false;
                tok.for_each_reading(use_initials, |r| {
                    if !matched_full && r.len() >= m && r.contains(needle_lower) {
                        matched_full = true;
                    }
                });
                if matched_full {
                    return true;
                }
                for p in 0..m {
                    if !states[p] {
                        continue;
                    }
                    let rem = &needle[p..];
                    tok.for_each_reading(use_initials, |r| {
                        if matched_full {
                            return;
                        }
                        let rb = r.as_bytes();
                        if rb.len() >= rem.len() {
                            if rb.starts_with(rem) {
                                matched_full = true;
                            }
                        } else if rem.starts_with(rb) {
                            next[p + rb.len()] = true;
                        }
                    });
                    if matched_full {
                        return true;
                    }
                }
                // Allow substring matches starting strictly inside a reading.
                tok.for_each_reading(use_initials, |r| {
                    let rb = r.as_bytes();
                    for k in 1..rb.len() {
                        if !r.is_char_boundary(k) {
                            continue;
                        }
                        let suffix = &rb[k..];
                        if suffix.len() < m && needle.starts_with(suffix) {
                            next[suffix.len()] = true;
                        }
                    }
                });
                states.copy_from_slice(next);
                states[0] = true;
            }
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{SearchCache, SearchOptions};
    use search_cancel::CancellationToken;
    use std::fs;
    use tempdir::TempDir;

    fn search_paths(
        cache: &mut SearchCache,
        query: &str,
        options: SearchOptions,
    ) -> Vec<String> {
        let outcome = cache
            .search_with_options(query, options, CancellationToken::noop())
            .expect("search should succeed");
        let indices = outcome.nodes.expect("should not cancel");
        indices
            .into_iter()
            .filter_map(|idx| cache.node_path(idx))
            .map(|p| p.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn has_cjk_checks() {
        assert!(!has_cjk(""));
        assert!(!has_cjk("hello_world.txt"));
        assert!(!has_cjk("café-naïve.pdf"));
        assert!(!has_cjk("ひらがなカタカナ"));
        assert!(has_cjk("合同.pdf"));
        assert!(has_cjk("2026委托合同.docx"));
        assert!(has_cjk("report_报告.md"));
        assert!(has_cjk("㐀")); // CJK Extension A
    }

    #[test]
    fn is_pinyin_query_checks() {
        assert!(is_pinyin_query("ht"));
        assert!(is_pinyin_query("hetong"));
        assert!(is_pinyin_query("2026ht"));
        assert!(is_pinyin_query("XMGL"));
        assert!(!is_pinyin_query(""));
        assert!(!is_pinyin_query("2026"));
        assert!(!is_pinyin_query("ht*"));
        assert!(!is_pinyin_query("h?"));
        assert!(!is_pinyin_query("xm/ht"));
        assert!(!is_pinyin_query("合同"));
        assert!(!is_pinyin_query("ht.pdf"));
    }

    #[test]
    fn matches_full_pinyin_and_initials() {
        assert!(matches_pinyin(
            "委托合同2026.docx",
            "weituohetong2026",
            SegmentKind::Substr
        ));
        assert!(matches_pinyin("委托合同2026.docx", "hetong", SegmentKind::Substr));
        assert!(matches_pinyin("委托合同2026.docx", "wtht2026", SegmentKind::Substr));
        assert!(matches_pinyin("委托合同2026.docx", "wtht", SegmentKind::Prefix));
        assert!(!matches_pinyin("委托合同2026.docx", "ht", SegmentKind::Prefix));
        assert!(matches_pinyin("项目管理", "xmgl", SegmentKind::Exact));
        assert!(matches_pinyin("项目管理", "xiangmuguanli", SegmentKind::Exact));
        assert!(!matches_pinyin("项目管理", "xm", SegmentKind::Exact));
        assert!(matches_pinyin("合同", "hetong", SegmentKind::Suffix));
        assert!(matches_pinyin("合同", "ht", SegmentKind::Suffix));
        // Partial reading prefix/substr/suffix parity with string matching
        assert!(matches_pinyin("银行账单.pdf", "yinh", SegmentKind::Prefix));
        assert!(matches_pinyin("银行", "ang", SegmentKind::Suffix));
        assert!(matches_pinyin("银行", "nha", SegmentKind::Substr));
        assert!(!matches_pinyin("银行", "nha", SegmentKind::Suffix));
        assert!(matches_pinyin("银行", "in", SegmentKind::Substr));
        // Pure ASCII always returns false
        assert!(!matches_pinyin("hetong.docx", "hetong", SegmentKind::Substr));
    }

    #[test]
    fn matches_heteronym_readings() {
        // 银行 can be read as yinhang (yh) or yinxing (yx)
        assert!(matches_pinyin("银行账单.pdf", "yinhang", SegmentKind::Prefix));
        assert!(matches_pinyin("银行账单.pdf", "yinxing", SegmentKind::Prefix));
        assert!(matches_pinyin("银行账单.pdf", "yhzd", SegmentKind::Prefix));
        assert!(matches_pinyin("银行账单.pdf", "yxzd", SegmentKind::Prefix));

        // 重庆 can be read as chongqing (cq) or zhongqing (zq)
        assert!(matches_pinyin("重庆出差.docx", "chongqing", SegmentKind::Prefix));
        assert!(matches_pinyin("重庆出差.docx", "cqcc", SegmentKind::Prefix));

        // Multiple consecutive polyphonic characters must match ALL combinations (no 16-cap drop)
        assert!(matches_pinyin("重重重银行", "yinhang", SegmentKind::Substr));
        assert!(matches_pinyin("重重重银行", "yinhang", SegmentKind::Suffix));
        assert!(matches_pinyin("重重重银行", "cccyh", SegmentKind::Exact));
        assert!(matches_pinyin("重重重银行", "zccyh", SegmentKind::Exact));
        assert!(matches_pinyin("重重重银行", "zccyx", SegmentKind::Exact));
        assert!(matches_pinyin(
            "重重重银行",
            "chongchongzhongyinhang",
            SegmentKind::Exact
        ));
    }

    #[test]
    fn handles_many_polyphonic_chars_without_truncation_or_blowup() {
        // 2^8+ combinations on the 8 重 chars alone plus 银行 at the tail.
        let name = "重重重重重重重重重重重重银行";
        assert!(matches_pinyin(name, "yinhang", SegmentKind::Suffix));
        assert!(matches_pinyin(name, "zcczcczcczccyh", SegmentKind::Exact));
        assert!(matches_pinyin(name, "ccczzzccczzzyx", SegmentKind::Exact));
        assert!(matches_pinyin(
            "重行长还乐朝调发干和着假降觉卡乐模宁铺强盛数说宿系校兴咽载藏银行.txt",
            "yinhang",
            SegmentKind::Substr
        ));
    }

    #[test]
    fn bounded_cache_rotates_without_clearing_hot_generation() {
        let mut cache = BoundedPinyinCache::default();
        let tokens = tokenize_pinyin("合同");
        for i in 0..MAX_CACHE_GEN_ENTRIES {
            cache.insert(format!("k{i}"), tokens.clone());
        }
        assert_eq!(cache.curr.len(), MAX_CACHE_GEN_ENTRIES);
        assert!(cache.prev.is_empty());

        // Inserting one more rotates curr -> prev instead of dropping everything.
        cache.insert("new".into(), tokens);
        assert_eq!(cache.curr.len(), 1);
        assert_eq!(cache.prev.len(), MAX_CACHE_GEN_ENTRIES);
        assert!(cache.get("k0").is_some());
        assert!(cache.get("new").is_some());
    }

    #[test]
    fn integration_search_cache_pinyin_and_filters() {
        let temp = TempDir::new("cardinal_pinyin_search").unwrap();
        let root = temp.path();
        fs::create_dir_all(root.join("项目管理")).unwrap();
        fs::write(root.join("制作合同.docx"), b"contract").unwrap();
        fs::write(root.join("合同.pdf"), b"pdf").unwrap();
        fs::write(root.join("2026合同.pdf"), b"2026").unwrap();
        fs::write(root.join("contract.txt"), b"english").unwrap();
        fs::write(root.join("项目管理/需求文档.md"), b"doc").unwrap();
        fs::write(root.join("项目管理/预算合同.pdf"), b"budget").unwrap();

        let mut cache = SearchCache::walk_fs(root);
        let ci = SearchOptions {
            case_insensitive: true,
            ..Default::default()
        };
        let cs = SearchOptions {
            case_insensitive: false,
            ..Default::default()
        };

        // Full pinyin substring
        let paths = search_paths(&mut cache, "hetong", ci);
        assert!(paths.iter().any(|p| p.ends_with("/制作合同.docx")));
        assert!(paths.iter().any(|p| p.ends_with("/合同.pdf")));
        assert!(paths.iter().any(|p| p.ends_with("/2026合同.pdf")));
        assert!(paths.iter().any(|p| p.ends_with("/项目管理/预算合同.pdf")));
        assert!(!paths.iter().any(|p| p.ends_with("/contract.txt")));

        // Initials
        let paths = search_paths(&mut cache, "ht", ci);
        assert_eq!(paths.len(), 4, "expected 4 contract files, got {paths:?}");

        // Mixed digits + initials
        let paths = search_paths(&mut cache, "2026ht", ci);
        assert_eq!(paths.len(), 1, "expected 1 file, got {paths:?}");
        assert!(paths[0].ends_with("/2026合同.pdf"));

        // Prefix query `/xm` -> 项目管理
        let paths = search_paths(&mut cache, "/xm", ci);
        assert_eq!(paths.len(), 1, "expected 项目管理 dir, got {paths:?}");
        assert!(paths[0].ends_with("/项目管理"));

        // Multi-segment query combining pinyin dir + pinyin file
        let paths = search_paths(&mut cache, "xmgl/ysht", ci);
        assert_eq!(paths.len(), 1, "expected 预算合同.pdf, got {paths:?}");
        assert!(paths[0].ends_with("/项目管理/预算合同.pdf"));

        // Combined with Everything filter `ext:pdf ht`
        let paths = search_paths(&mut cache, "ext:pdf ht", ci);
        assert_eq!(
            paths.len(),
            3,
            "expected 3 pdf contract files, got {paths:?}"
        );
        assert!(paths.iter().all(|p| p.ends_with(".pdf")));

        // Case-insensitive uppercase pinyin query
        let paths = search_paths(&mut cache, "HT", ci);
        assert_eq!(
            paths.len(),
            4,
            "uppercase HT should match in CI mode: {paths:?}"
        );

        // Case-sensitive mode must NOT trigger pinyin matching
        assert!(search_paths(&mut cache, "hetong", cs).is_empty());
        assert!(search_paths(&mut cache, "ht", cs).is_empty());
        assert!(search_paths(&mut cache, "2026ht", cs).is_empty());
        assert!(search_paths(&mut cache, "/xm", cs).is_empty());

        // Case-insensitive with pinyin_enabled: false must NOT trigger pinyin matching,
        // while keeping ASCII case-insensitive matching intact.
        let ci_no_pinyin = SearchOptions {
            case_insensitive: true,
            pinyin_enabled: false,
            ..Default::default()
        };
        assert!(search_paths(&mut cache, "hetong", ci_no_pinyin).is_empty());
        assert!(search_paths(&mut cache, "ht", ci_no_pinyin).is_empty());
        assert!(search_paths(&mut cache, "2026ht", ci_no_pinyin).is_empty());
        assert!(search_paths(&mut cache, "/xm", ci_no_pinyin).is_empty());
        let ascii_paths = search_paths(&mut cache, "CONTRACT", ci_no_pinyin);
        assert_eq!(ascii_paths.len(), 1);
        assert!(ascii_paths[0].ends_with("/contract.txt"));
    }
}
