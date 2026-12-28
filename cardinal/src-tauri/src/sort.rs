use fswalk::NodeFileType;
use search_cache::{SearchResultNode, SlabIndex, SlabNodeMetadataCompact};
use serde::Deserialize;
use std::{cmp::Ordering as StdOrdering, path::Path};

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SortStatePayload {
    pub key: SortKeyPayload,
    pub direction: SortDirectionPayload,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SortKeyPayload {
    Filename,
    FullPath,
    Size,
    Mtime,
    Ctime,
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SortDirectionPayload {
    Asc,
    Desc,
}

#[derive(Debug)]
pub(crate) struct SortEntry {
    pub(crate) slab_index: SlabIndex,
    node: SearchResultNode,
    path_key: String,
    name_key: String,
}

impl SortEntry {
    pub(crate) fn new(slab_index: SlabIndex, node: SearchResultNode) -> Self {
        let path_key = normalize_path(&node.path);
        let name_key = extract_filename(&node);
        Self {
            slab_index,
            node,
            path_key,
            name_key,
        }
    }
}

pub(crate) fn sort_entries(entries: &mut [SortEntry], sort: &SortStatePayload) {
    entries.sort_by(|a, b| compare_entries(a, b, sort));
}

const FILTER_PREFIXES: &[&str] = &[
    "ext:",
    "dm:",
    "dc:",
    "size:",
    "in:",
    "infolder:",
    "parent:",
    "nosubfolders:",
    "tag:",
    "folder:",
    "file:",
    "doc:",
    "video:",
    "audio:",
    "exe:",
    "type:",
    "content:",
    "regex:",
];

fn split_query_segments(query: &str) -> Vec<String> {
    let mut segments = Vec::new();
    let mut current = String::new();
    let mut active_quote: Option<char> = None;

    for ch in query.chars() {
        match active_quote {
            Some(q) if ch == q => {
                active_quote = None;
                current.push(ch);
            }
            Some(_) => current.push(ch),
            None if ch == '"' || ch == '\'' => {
                active_quote = Some(ch);
                current.push(ch);
            }
            None if ch.is_whitespace() => {
                if !current.is_empty() {
                    segments.push(std::mem::take(&mut current));
                }
            }
            None => current.push(ch),
        }
    }
    if !current.is_empty() {
        segments.push(current);
    }
    segments
}

fn extract_clean_query_tokens(query: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut skip_next = false;
    for segment in split_query_segments(query) {
        let trimmed = segment.trim();
        if trimmed.is_empty() {
            continue;
        }
        if skip_next {
            skip_next = false;
            continue;
        }
        if trimmed.starts_with('!') {
            continue;
        }
        let lower = trimmed.to_lowercase();
        if lower == "not" {
            skip_next = true;
            continue;
        }
        if matches!(lower.as_str(), "and" | "or" | "|") {
            continue;
        }
        if FILTER_PREFIXES.iter().any(|prefix| lower.starts_with(prefix)) {
            continue;
        }
        let unquoted = trimmed
            .trim_matches(|c| c == '"' || c == '\'')
            .trim_start_matches('!')
            .trim();
        if unquoted.is_empty() {
            continue;
        }
        for part in unquoted.split_whitespace() {
            for sub in part.split('|') {
                let raw = sub.trim_matches(|c| c == '"' || c == '\'').to_lowercase();
                if raw.is_empty() || matches!(raw.as_str(), "and" | "or" | "not") {
                    continue;
                }
                let clean = if raw.contains('/') {
                    raw.trim_end_matches('/').rsplit('/').next().unwrap_or("")
                } else {
                    raw.as_str()
                };
                if !clean.is_empty() {
                    tokens.push(clean.to_string());
                }
            }
        }
    }
    tokens
}

fn filename_stem_lower(name_lower: &str) -> &str {
    match name_lower.rfind('.') {
        Some(idx) if idx > 0 => &name_lower[..idx],
        _ => name_lower,
    }
}

fn has_word_boundary_match(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return false;
    }
    for (idx, _) in haystack.match_indices(needle) {
        if idx > 0
            && let Some(prev) = haystack[..idx].chars().next_back()
            && matches!(prev, '-' | '_' | ' ' | '.')
        {
            return true;
        }
    }
    false
}

struct SmartRankContext {
    home_dir: Option<String>,
    desktop: Option<String>,
    documents: Option<String>,
    downloads: Option<String>,
    library: Option<String>,
    library_caches: Option<String>,
    #[allow(dead_code)]
    library_app_support: Option<String>,
}

impl SmartRankContext {
    fn new(home_dir: Option<&str>) -> Self {
        let home = home_dir
            .map(|h| h.trim_end_matches('/').to_lowercase())
            .filter(|h| !h.is_empty());
        match home {
            Some(home) => Self {
                desktop: Some(format!("{home}/desktop")),
                documents: Some(format!("{home}/documents")),
                downloads: Some(format!("{home}/downloads")),
                library: Some(format!("{home}/library")),
                library_caches: Some(format!("{home}/library/caches")),
                library_app_support: Some(format!("{home}/library/application support")),
                home_dir: Some(home),
            },
            None => Self {
                home_dir: None,
                desktop: None,
                documents: None,
                downloads: None,
                library: None,
                library_caches: None,
                library_app_support: None,
            },
        }
    }
}

fn write_lowercase_into(src: &str, buf: &mut String) {
    buf.clear();
    if src.is_ascii() {
        buf.push_str(src);
        buf.make_ascii_lowercase();
    } else {
        buf.extend(src.chars().flat_map(char::to_lowercase));
    }
}

fn path_contains_dir_segment(path_lower: &str, segment: &str) -> bool {
    path_lower.split('/').any(|part| part == segment)
}

fn is_under_dir(path_lower: &str, dir_lower: &str) -> bool {
    path_lower == dir_lower
        || path_lower
            .strip_prefix(dir_lower)
            .is_some_and(|rest| rest.starts_with('/'))
}

fn score_entry(
    entry: &SortEntry,
    tokens: &[String],
    ctx: &SmartRankContext,
    name_lower: &str,
    path_lower: &str,
    frecency_scores: &std::collections::HashMap<String, f64>,
    now_unix_secs: i64,
) -> f64 {
    let mut score = 0.0;

    // 1. Frecency boost (capped at +1200.0)
    if let Some(&raw_frecency) = frecency_scores.get(&entry.path_key)
        && raw_frecency.is_finite()
        && raw_frecency > 0.0
    {
        score += (raw_frecency * 120.0).min(1200.0);
    }

    // 2. Name match quality + shorter filename bonus
    let stem_lower = filename_stem_lower(name_lower);
    for token in tokens {
        if name_lower == *token || stem_lower == *token {
            score += 700.0;
        } else if name_lower.starts_with(token.as_str()) {
            score += 420.0;
        } else if has_word_boundary_match(name_lower, token) {
            score += 240.0;
        } else if name_lower.contains(token.as_str()) {
            score += 120.0;
        }
    }
    let name_len = entry.name_key.chars().count().min(60) as f64;
    score += (60.0 - name_len) * 1.2;

    // 3. Path locality (zero heap allocations)
    let is_chat_workspace = path_contains_dir_segment(path_lower, "xwechat_files")
        || path_contains_dir_segment(path_lower, "com.tencent.weworkmac")
        || path_contains_dir_segment(path_lower, "weworkmac")
        || path_contains_dir_segment(path_lower, "larkshell");
    let mut under_library_caches = false;

    if let (Some(home), Some(desktop), Some(documents), Some(downloads), Some(library), Some(caches)) = (
        ctx.home_dir.as_deref(),
        ctx.desktop.as_deref(),
        ctx.documents.as_deref(),
        ctx.downloads.as_deref(),
        ctx.library.as_deref(),
        ctx.library_caches.as_deref(),
    ) {
        if is_under_dir(path_lower, desktop)
            || is_under_dir(path_lower, documents)
            || is_under_dir(path_lower, downloads)
        {
            score += 220.0;
        } else if is_chat_workspace {
            score += 180.0;
        } else if is_under_dir(path_lower, home) && !is_under_dir(path_lower, library) {
            score += 150.0;
        }

        if is_under_dir(path_lower, caches) {
            under_library_caches = true;
            score -= 240.0;
        }
    } else if is_chat_workspace {
        score += 180.0;
    }

    if path_contains_dir_segment(path_lower, "node_modules")
        || path_contains_dir_segment(path_lower, "target")
        || path_contains_dir_segment(path_lower, ".git")
        || path_contains_dir_segment(path_lower, "deriveddata")
    {
        score -= 240.0;
    }

    if !under_library_caches
        && (path_contains_dir_segment(path_lower, ".t3")
            || path_contains_dir_segment(path_lower, "worktree-checkouts")
            || path_contains_dir_segment(path_lower, "caches")
            || path_contains_dir_segment(path_lower, ".cache")
            || path_contains_dir_segment(path_lower, "code cache")
            || path_contains_dir_segment(path_lower, ".next")
            || path_contains_dir_segment(path_lower, ".venv")
            || path_contains_dir_segment(path_lower, "__pycache__"))
    {
        score -= 260.0;
    }

    if is_under_dir(path_lower, "/system")
        || is_under_dir(path_lower, "/usr")
        || is_under_dir(path_lower, "/private")
        || is_under_dir(path_lower, "/library")
    {
        score -= 260.0;
    }

    if entry.name_key.starts_with('.') {
        score -= 160.0;
    }

    // 4. Recency boost
    if let Some(mtime) = entry
        .node
        .metadata
        .as_ref()
        .and_then(|m| m.mtime())
        .map(|v| v.get() as i64)
        && mtime > 0
        && now_unix_secs >= mtime
    {
        let age_secs = now_unix_secs - mtime;
        if age_secs <= 86_400 {
            score += 180.0;
        } else if age_secs <= 7 * 86_400 {
            score += 100.0;
        } else if age_secs <= 30 * 86_400 {
            score += 40.0;
        }
    }

    score
}

pub(crate) fn rank_entries_smart(
    entries: &mut [SortEntry],
    query: &str,
    home_dir: Option<&str>,
    frecency_scores: &std::collections::HashMap<String, f64>,
    now_unix_secs: i64,
) {
    if entries.len() <= 1 {
        return;
    }

    let tokens = extract_clean_query_tokens(query);
    let ctx = SmartRankContext::new(home_dir);
    let mut name_lower_buf = String::with_capacity(64);
    let mut path_lower_buf = String::with_capacity(256);

    let mut keyed: Vec<(f64, usize)> = entries
        .iter()
        .enumerate()
        .map(|(idx, entry)| {
            write_lowercase_into(&entry.name_key, &mut name_lower_buf);
            write_lowercase_into(&entry.path_key, &mut path_lower_buf);
            (
                score_entry(
                    entry,
                    &tokens,
                    &ctx,
                    &name_lower_buf,
                    &path_lower_buf,
                    frecency_scores,
                    now_unix_secs,
                ),
                idx,
            )
        })
        .collect();

    keyed.sort_by(|&(score_a, idx_a), &(score_b, idx_b)| {
        score_b
            .total_cmp(&score_a)
            .then_with(|| entries[idx_a].name_key.cmp(&entries[idx_b].name_key))
            .then_with(|| entries[idx_a].path_key.cmp(&entries[idx_b].path_key))
    });

    let len = entries.len();
    let mut slots: Vec<usize> = (0..len).collect();
    let mut inv: Vec<usize> = (0..len).collect();
    for dest in 0..len {
        let want_orig = keyed[dest].1;
        let cur_pos = inv[want_orig];
        if cur_pos != dest {
            entries.swap(dest, cur_pos);
            let displaced_orig = slots[dest];
            slots.swap(dest, cur_pos);
            inv[want_orig] = dest;
            inv[displaced_orig] = cur_pos;
        }
    }
}

fn normalize_path(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn extract_filename(node: &SearchResultNode) -> String {
    node.path
        .file_name()
        .and_then(|name| name.to_str())
        .map(|x| x.to_string())
        .unwrap_or_else(|| node.path.to_string_lossy().into_owned())
}

fn metadata_numeric(meta: &SlabNodeMetadataCompact, key: SortKeyPayload) -> i64 {
    let Some(meta_ref) = meta.as_ref() else {
        return i64::MIN;
    };
    match key {
        SortKeyPayload::Size => meta_ref.size(),
        SortKeyPayload::Mtime => meta_ref
            .mtime()
            .map(|value| value.get() as i64)
            .unwrap_or(i64::MIN),
        SortKeyPayload::Ctime => meta_ref
            .ctime()
            .map(|value| value.get() as i64)
            .unwrap_or(i64::MIN),
        SortKeyPayload::FullPath | SortKeyPayload::Filename => 0,
    }
}

fn type_order(node: &SearchResultNode) -> u8 {
    match node.metadata.as_ref().map(|m| m.r#type()) {
        Some(NodeFileType::Dir) => 0,
        None => 2,
        _ => 1,
    }
}

fn compare_entries(a: &SortEntry, b: &SortEntry, sort: &SortStatePayload) -> StdOrdering {
    let ordering = match sort.key {
        SortKeyPayload::FullPath => a
            .path_key
            .cmp(&b.path_key)
            .then_with(|| a.name_key.cmp(&b.name_key))
            .then_with(|| type_order(&a.node).cmp(&type_order(&b.node))),
        SortKeyPayload::Filename => a
            .name_key
            .cmp(&b.name_key)
            .then_with(|| type_order(&a.node).cmp(&type_order(&b.node)))
            .then_with(|| a.path_key.cmp(&b.path_key)),
        SortKeyPayload::Size | SortKeyPayload::Mtime | SortKeyPayload::Ctime => {
            metadata_numeric(&a.node.metadata, sort.key)
                .cmp(&metadata_numeric(&b.node.metadata, sort.key))
                .then_with(|| a.name_key.cmp(&b.name_key))
                .then_with(|| type_order(&a.node).cmp(&type_order(&b.node)))
                .then_with(|| a.path_key.cmp(&b.path_key))
        }
    };

    match sort.direction {
        SortDirectionPayload::Asc => ordering,
        SortDirectionPayload::Desc => ordering.reverse(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use fswalk::NodeMetadata;
    use std::path::PathBuf;

    fn entry_with_metadata(
        slab_index: usize,
        path: &str,
        metadata: SlabNodeMetadataCompact,
    ) -> SortEntry {
        let node = SearchResultNode {
            path: PathBuf::from(path),
            metadata,
        };

        SortEntry::new(SlabIndex::new(slab_index), node)
    }

    fn metadata_with_type(r#type: NodeFileType, size: u64) -> SlabNodeMetadataCompact {
        SlabNodeMetadataCompact::some(NodeMetadata {
            r#type,
            size,
            ctime: None,
            mtime: None,
        })
    }

    #[test]
    fn filename_sort_keeps_directories_before_files() {
        let sort_state = SortStatePayload {
            key: SortKeyPayload::Filename,
            direction: SortDirectionPayload::Asc,
        };
        let mut entries = vec![
            entry_with_metadata(
                1,
                "/tmp/b/foo.txt",
                metadata_with_type(NodeFileType::File, 0),
            ),
            entry_with_metadata(2, "/tmp/c/foo.txt", SlabNodeMetadataCompact::none()),
            entry_with_metadata(
                0,
                "/tmp/a/foo.txt",
                metadata_with_type(NodeFileType::Dir, 0),
            ),
        ];

        sort_entries(&mut entries, &sort_state);
        let order: Vec<usize> = entries.iter().map(|entry| entry.slab_index.get()).collect();

        assert_eq!(
            order,
            vec![0, 1, 2],
            "directories should be listed before files, and files before nodes without metadata"
        );
    }

    #[test]
    fn size_sort_prioritizes_directories_and_paths_for_ties() {
        let sort_state = SortStatePayload {
            key: SortKeyPayload::Size,
            direction: SortDirectionPayload::Asc,
        };
        let mut entries = vec![
            entry_with_metadata(1, "/tmp/z/foo", metadata_with_type(NodeFileType::File, 5)),
            entry_with_metadata(0, "/tmp/m/foo", metadata_with_type(NodeFileType::Dir, 5)),
            entry_with_metadata(2, "/tmp/a/foo", metadata_with_type(NodeFileType::File, 5)),
        ];

        sort_entries(&mut entries, &sort_state);
        let order: Vec<usize> = entries.iter().map(|entry| entry.slab_index.get()).collect();

        assert_eq!(
            order,
            vec![0, 2, 1],
            "directories stay ahead when size and names match, while files fall back to path order"
        );
    }

    fn metadata_with_mtime(mtime_secs: u64) -> SlabNodeMetadataCompact {
        SlabNodeMetadataCompact::some(NodeMetadata {
            r#type: NodeFileType::File,
            size: 100,
            ctime: None,
            mtime: std::num::NonZeroU64::new(mtime_secs),
        })
    }

    #[test]
    fn smart_rank_prefers_exact_stem_over_prefix_boundary_and_substring() {
        let now = 1_700_000_000i64;
        let empty = std::collections::HashMap::new();
        let mut entries = vec![
            entry_with_metadata(
                3,
                "/Users/test/Desktop/myreportfile.txt",
                metadata_with_mtime(0),
            ),
            entry_with_metadata(
                2,
                "/Users/test/Desktop/annual_report_2026.txt",
                metadata_with_mtime(0),
            ),
            entry_with_metadata(
                1,
                "/Users/test/Desktop/report_draft.txt",
                metadata_with_mtime(0),
            ),
            entry_with_metadata(
                0,
                "/Users/test/Desktop/report.pdf",
                metadata_with_mtime(0),
            ),
        ];

        rank_entries_smart(&mut entries, "report ext:pdf,txt !tmp", Some("/Users/test"), &empty, now);
        let order: Vec<usize> = entries.iter().map(|e| e.slab_index.get()).collect();
        assert_eq!(order, vec![0, 1, 2, 3]);
    }

    #[test]
    fn smart_rank_prefers_user_home_over_caches_and_system_and_hidden() {
        let now = 1_700_000_000i64;
        let empty = std::collections::HashMap::new();
        let mut entries = vec![
            entry_with_metadata(3, "/System/Library/notes.txt", metadata_with_mtime(0)),
            entry_with_metadata(
                2,
                "/Users/test/Library/Caches/notes.txt",
                metadata_with_mtime(0),
            ),
            entry_with_metadata(1, "/Users/test/Documents/.notes.txt", metadata_with_mtime(0)),
            entry_with_metadata(0, "/Users/test/Documents/notes.txt", metadata_with_mtime(0)),
        ];

        rank_entries_smart(&mut entries, "notes", Some("/Users/test"), &empty, now);
        let order: Vec<usize> = entries.iter().map(|e| e.slab_index.get()).collect();
        // Documents/notes.txt (981.2) > Library/Caches/notes.txt (521.2) > /System/Library/notes.txt (501.2) > Documents/.notes.txt (360.0)
        assert_eq!(order, vec![0, 2, 3, 1]);
    }

    #[test]
    fn smart_rank_frecency_boost_beats_cold_match() {
        let now = 1_700_000_000i64;
        let mut frecency = std::collections::HashMap::new();
        frecency.insert("/Users/test/Desktop/my_budget_sheet.xlsx".to_string(), 8.0);
        let mut entries = vec![
            entry_with_metadata(0, "/Users/test/Desktop/budget.xlsx", metadata_with_mtime(0)),
            entry_with_metadata(
                1,
                "/Users/test/Desktop/my_budget_sheet.xlsx",
                metadata_with_mtime(0),
            ),
        ];

        rank_entries_smart(&mut entries, "budget", Some("/Users/test"), &frecency, now);
        let order: Vec<usize> = entries.iter().map(|e| e.slab_index.get()).collect();
        assert_eq!(order, vec![1, 0]);
    }

    #[test]
    fn smart_rank_recent_mtime_beats_stale() {
        let now = 1_700_000_000i64;
        let empty = std::collections::HashMap::new();
        let mut entries = vec![
            entry_with_metadata(
                2,
                "/Users/test/Documents/spec_old.md",
                metadata_with_mtime((now - 90 * 86_400) as u64),
            ),
            entry_with_metadata(
                1,
                "/Users/test/Documents/spec_wk.md",
                metadata_with_mtime((now - 3 * 86_400) as u64),
            ),
            entry_with_metadata(
                0,
                "/Users/test/Documents/spec_new.md",
                metadata_with_mtime((now - 3_600) as u64),
            ),
        ];

        rank_entries_smart(&mut entries, "spec", Some("/Users/test"), &empty, now);
        let order: Vec<usize> = entries.iter().map(|e| e.slab_index.get()).collect();
        assert_eq!(order, vec![0, 1, 2]);
    }

    #[test]
    fn extract_clean_query_tokens_strips_filters_and_quotes() {
        let tokens = extract_clean_query_tokens(
            r#"ext:pdf dm:7d dc:2026 size:>1mb in:"My Folder" infolder:/tmp parent:/var nosubfolders:/opt tag:red folder: file: doc: video: audio: exe:app type:code content:abc regex:.* !secret "quarterly report""#,
        );
        assert_eq!(tokens, vec!["quarterly", "report"]);
    }

    #[test]
    fn extract_clean_query_tokens_skips_boolean_ops_and_uses_path_basename() {
        let tokens = extract_clean_query_tokens(
            r#"alpha AND beta OR gamma | delta NOT excluded not "also excluded" src/main.rs foo|bar trailing/"#,
        );
        assert_eq!(
            tokens,
            vec!["alpha", "beta", "gamma", "delta", "main.rs", "foo", "bar", "trailing"]
        );
    }

    #[test]
    fn path_contains_dir_segment_matches_exact_segments() {
        assert!(path_contains_dir_segment("/repo/node_modules/pkg", "node_modules"));
        assert!(path_contains_dir_segment("/repo/node_modules", "node_modules"));
        assert!(!path_contains_dir_segment("/repo/my_node_modules_bak/pkg", "node_modules"));
        assert!(!path_contains_dir_segment("/repo/targets/out", "target"));
    }

    #[test]
    fn smart_rank_boosts_chat_workspaces_and_penalizes_extended_noise_dirs() {
        let now = 1_700_000_000i64;
        let empty = std::collections::HashMap::new();
        let mut entries = vec![
            entry_with_metadata(
                5,
                "/Users/test/.t3/worktree-checkouts/repo/contract.pdf",
                metadata_with_mtime(0),
            ),
            entry_with_metadata(
                4,
                "/Users/test/projects/app/.venv/contract.pdf",
                metadata_with_mtime(0),
            ),
            entry_with_metadata(
                3,
                "/Users/test/projects/app/.next/contract.pdf",
                metadata_with_mtime(0),
            ),
            entry_with_metadata(
                2,
                "/Users/test/Library/Application Support/LarkShell/contract.pdf",
                metadata_with_mtime(0),
            ),
            entry_with_metadata(
                1,
                "/Users/test/Library/Containers/com.tencent.WeWorkMac/Data/Documents/contract.pdf",
                metadata_with_mtime(0),
            ),
            entry_with_metadata(
                0,
                "/Users/test/Library/Containers/com.tencent.xinWeChat/Data/Documents/xwechat_files/contract.pdf",
                metadata_with_mtime(0),
            ),
        ];

        rank_entries_smart(&mut entries, "contract", Some("/Users/test"), &empty, now);
        let order: Vec<usize> = entries.iter().map(|e| e.slab_index.get()).collect();
        // WeChat (0), WeCom (1), Feishu (2) must all rank ahead of .next (3), .venv (4), .t3/worktree-checkouts (5)
        assert!(order[..3].iter().all(|&id| id <= 2), "expected chat files top 3, got {order:?}");
        assert!(order[3..].iter().all(|&id| id >= 3), "expected noise files bottom 3, got {order:?}");
    }
}
