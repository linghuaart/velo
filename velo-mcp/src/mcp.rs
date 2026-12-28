use anyhow::{Context, Result, anyhow};
use fswalk::NodeFileType;
use search_cache::{SearchCache, SearchOptions, SearchResultNode};
use search_cancel::CancellationToken;
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, VecDeque},
    io::{BufRead, Write},
    path::{Path, PathBuf},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

pub const PROTOCOL_VERSION: &str = "2024-11-05";
pub const SERVER_NAME: &str = "velo-mcp";
pub const SERVER_VERSION: &str = "1.2.0";

const JSONRPC_PARSE_ERROR: i64 = -32700;
const JSONRPC_INVALID_REQUEST: i64 = -32600;
const JSONRPC_METHOD_NOT_FOUND: i64 = -32601;
const JSONRPC_INVALID_PARAMS: i64 = -32602;
const JSONRPC_INTERNAL_ERROR: i64 = -32603;

const DEFAULT_SEARCH_LIMIT: usize = 50;
const MAX_SEARCH_LIMIT: usize = 500;
const DEFAULT_RECENT_LIMIT: usize = 50;
const MAX_RECENT_LIMIT: usize = 200;
const DEFAULT_WITHIN_HOURS: f64 = 24.0;
const DEFAULT_FIND_LIMIT: usize = 50;
const MAX_FIND_LIMIT: usize = 500;
/// Upper bound of live filesystem entries inspected during `velo_recent_files`.
const MAX_LIVE_SCAN_STATS: usize = 40_000;
/// Wall-clock budget for live scanning during `velo_recent_files`.
const MAX_LIVE_SCAN_DURATION: Duration = Duration::from_millis(1_500);
const SKIP_DIR_NAMES: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".Trash",
    "DerivedData",
    ".npm",
    ".pnpm-store",
];
const SKIP_DIR_SUFFIXES: &[&str] = &[
    "Library/Caches",
    "Library/CloudStorage",
    "Library/Biome",
    "Library/Logs",
    "Library/Metadata",
    "Library/Developer/Xcode/DerivedData",
    "Mobile Documents",
    ".cargo/registry/cache",
    ".Trash",
];
const SKIP_ABS_DIRS: &[&str] = &[
    "/Volumes",
    "/private/var",
    "/private/tmp",
    "/System/Volumes/Data",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct FileEntry {
    pub path: String,
    pub size: Option<u64>,
    pub mtime: Option<u32>,
    #[serde(rename = "type")]
    pub file_type: &'static str,
}

#[derive(Debug, Clone, Serialize)]
pub struct SearchResponse {
    pub results: Vec<FileEntry>,
    pub total_matches: usize,
    pub duration_ms: f64,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub partial: bool,
}

fn round_ms(elapsed_secs: f64) -> f64 {
    ((elapsed_secs * 1000.0) * 100.0).round() / 100.0
}

fn node_file_type_str(file_type: NodeFileType) -> &'static str {
    match file_type {
        NodeFileType::File => "file",
        NodeFileType::Dir => "dir",
        NodeFileType::Symlink => "symlink",
        NodeFileType::Unknown => "unknown",
    }
}

fn to_file_entry(node: SearchResultNode) -> FileEntry {
    let path = node.path.to_string_lossy().into_owned();
    match node.metadata.as_ref() {
        Some(meta) => {
            let file_type = meta.r#type();
            let raw_size = meta.size();
            let size = if file_type == NodeFileType::Dir || raw_size < 0 {
                None
            } else {
                Some(raw_size as u64)
            };
            FileEntry {
                path,
                size,
                mtime: meta.mtime().map(|v| v.get()),
                file_type: node_file_type_str(file_type),
            }
        }
        None => FileEntry {
            path,
            size: None,
            mtime: None,
            file_type: node_file_type_str(node.metadata.file_type_hint()),
        },
    }
}

fn expand_home_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~"
        && let Some(home) = std::env::var_os("HOME")
    {
        return PathBuf::from(home);
    }
    if let Some(rest) = trimmed.strip_prefix("~/")
        && let Some(home) = std::env::var_os("HOME")
    {
        return PathBuf::from(home).join(rest);
    }
    PathBuf::from(trimmed)
}

fn directory_prefixes(raw: &str) -> Vec<PathBuf> {
    let expanded = expand_home_path(raw);
    let mut prefixes = vec![expanded.clone()];
    if let Ok(canon) = std::fs::canonicalize(&expanded)
        && canon != expanded
    {
        prefixes.push(canon);
    }
    prefixes
}

fn matches_directory(path: &Path, prefixes: &[PathBuf]) -> bool {
    prefixes.iter().any(|prefix| path.starts_with(prefix))
}

fn escape_query_literal(value: &str) -> String {
    let needs_quotes = value.chars().any(|ch| {
        ch.is_whitespace()
            || matches!(
                ch,
                '"' | '\\' | ':' | '*' | '?' | '!' | '(' | ')' | '|' | '&' | '<' | '>' | ';'
            )
    });
    if !needs_quotes {
        return value.to_string();
    }
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    for ch in value.chars() {
        if matches!(ch, '"' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('"');
    out
}

pub fn execute_search_files(
    cache: &mut SearchCache,
    query: &str,
    directory: Option<&str>,
    limit: usize,
    case_insensitive: bool,
    pinyin: bool,
) -> Result<SearchResponse> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("query must not be empty"));
    }
    let limit = limit.clamp(1, MAX_SEARCH_LIMIT);
    let dir_prefixes = directory
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(directory_prefixes);

    let start = Instant::now();
    let outcome = cache.search_with_options(
        trimmed,
        SearchOptions {
            case_insensitive,
            pinyin_enabled: pinyin,
        },
        CancellationToken::noop(),
    )?;

    let mut matched = outcome.nodes.unwrap_or_default();
    if let Some(prefixes) = &dir_prefixes {
        matched.retain(|&idx| {
            cache
                .node_path(idx)
                .is_some_and(|p| matches_directory(&p, prefixes))
        });
    }

    let total_matches = matched.len();
    matched.truncate(limit);
    let results = cache
        .expand_file_nodes(&matched)
        .into_iter()
        .map(to_file_entry)
        .collect();

    Ok(SearchResponse {
        results,
        total_matches,
        duration_ms: round_ms(start.elapsed().as_secs_f64()),
        partial: false,
    })
}

fn should_skip_live_dir(path: &Path) -> bool {
    if SKIP_ABS_DIRS.iter().any(|abs| path == Path::new(abs)) {
        return true;
    }
    if let Some(name) = path.file_name().and_then(|n| n.to_str())
        && SKIP_DIR_NAMES.contains(&name)
    {
        return true;
    }
    SKIP_DIR_SUFFIXES
        .iter()
        .any(|suffix| path.ends_with(suffix))
}

fn scan_recent_files_live(
    roots: &[PathBuf],
    cutoff: u32,
    stats_used: &mut usize,
    deadline: Instant,
    out: &mut HashMap<String, (u32, FileEntry)>,
) -> bool {
    let mut queue: VecDeque<PathBuf> = VecDeque::new();
    for root in roots {
        if root.is_dir() {
            queue.push_back(root.clone());
        }
    }

    while let Some(dir) = queue.pop_front() {
        if *stats_used >= MAX_LIVE_SCAN_STATS || Instant::now() >= deadline {
            return true;
        }
        let Ok(read_dir) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry_res in read_dir {
            if *stats_used >= MAX_LIVE_SCAN_STATS || Instant::now() >= deadline {
                return true;
            }
            let Ok(entry) = entry_res else {
                continue;
            };
            let child_path = entry.path();
            *stats_used += 1;

            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_symlink() {
                continue;
            }
            if file_type.is_dir() {
                if !should_skip_live_dir(&child_path) {
                    queue.push_back(child_path);
                }
                continue;
            }
            if !file_type.is_file() {
                continue;
            }

            let Ok(meta) = std::fs::symlink_metadata(&child_path) else {
                continue;
            };
            if !meta.file_type().is_file() {
                continue;
            }
            let Ok(modified) = meta.modified() else {
                continue;
            };
            let Ok(elapsed) = modified.duration_since(UNIX_EPOCH) else {
                continue;
            };
            let mtime = elapsed.as_secs().min(u32::MAX as u64) as u32;
            if mtime < cutoff {
                continue;
            }
            let path_str = child_path.to_string_lossy().into_owned();
            out.insert(
                path_str.clone(),
                (
                    mtime,
                    FileEntry {
                        path: path_str,
                        size: Some(meta.len()),
                        mtime: Some(mtime),
                        file_type: "file",
                    },
                ),
            );
        }
    }

    false
}

fn live_recent_roots_for_cache(cache_root: &Path) -> Vec<PathBuf> {
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from)
        && home.starts_with(cache_root)
    {
        let mut preferred = Vec::new();
        for name in ["Desktop", "Downloads", "Documents"] {
            let candidate = home.join(name);
            if candidate.is_dir() && candidate.starts_with(cache_root) {
                preferred.push(candidate);
            }
        }
        if !preferred.is_empty() {
            return preferred;
        }
    }

    if cache_root.is_dir() {
        vec![cache_root.to_path_buf()]
    } else {
        Vec::new()
    }
}

pub fn execute_recent_files(
    cache: &mut SearchCache,
    directory: Option<&str>,
    within_hours: f64,
    limit: usize,
) -> Result<SearchResponse> {
    if !within_hours.is_finite() || within_hours <= 0.0 {
        return Err(anyhow!("within_hours must be a positive finite number"));
    }
    let limit = limit.clamp(1, MAX_RECENT_LIMIT);
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let window_secs = (within_hours * 3600.0).min(now_secs as f64) as u64;
    let cutoff = now_secs.saturating_sub(window_secs).min(u32::MAX as u64) as u32;

    let start = Instant::now();
    let deadline = start + MAX_LIVE_SCAN_DURATION;
    let mut stats_used = 0usize;
    let mut entries_map: HashMap<String, (u32, FileEntry)> = HashMap::new();
    let partial = match directory.map(str::trim).filter(|d| !d.is_empty()) {
        Some(dir) => {
            let expanded = expand_home_path(dir);
            let target_dir = std::fs::canonicalize(&expanded).unwrap_or(expanded);
            if !target_dir.is_dir() {
                return Ok(SearchResponse {
                    results: Vec::new(),
                    total_matches: 0,
                    duration_ms: round_ms(start.elapsed().as_secs_f64()),
                    partial: false,
                });
            }
            scan_recent_files_live(
                &[target_dir],
                cutoff,
                &mut stats_used,
                deadline,
                &mut entries_map,
            )
        }
        None => {
            // Include already-cached valid mtime entries without stat'ing `State::None` nodes.
            for node in cache.cached_recent_files(cutoff) {
                if let Some(meta) = node.metadata.as_ref()
                    && meta.r#type() == NodeFileType::File
                    && let Some(mtime) = meta.mtime().map(|v| v.get())
                    && mtime >= cutoff
                {
                    let size = meta.size();
                    let path_str = node.path.to_string_lossy().into_owned();
                    entries_map.insert(
                        path_str.clone(),
                        (
                            mtime,
                            FileEntry {
                                path: path_str,
                                size: (size >= 0).then_some(size as u64),
                                mtime: Some(mtime),
                                file_type: "file",
                            },
                        ),
                    );
                }
            }

            // Merge live results from high-frequency personal folders (or cache root in tests)
            // so `need_metadata=false` snapshots and freshly modified files are never missed.
            let live_roots = live_recent_roots_for_cache(cache.path());
            scan_recent_files_live(
                &live_roots,
                cutoff,
                &mut stats_used,
                deadline,
                &mut entries_map,
            )
        }
    };

    let mut recent: Vec<(u32, FileEntry)> = entries_map.into_values().collect();
    recent.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.path.cmp(&b.1.path)));
    let total_matches = recent.len();
    recent.truncate(limit);
    let results = recent.into_iter().map(|(_, entry)| entry).collect();

    Ok(SearchResponse {
        results,
        total_matches,
        duration_ms: round_ms(start.elapsed().as_secs_f64()),
        partial,
    })
}

pub fn execute_find_by_name(
    cache: &mut SearchCache,
    filename: &str,
    exact: bool,
    limit: usize,
) -> Result<SearchResponse> {
    let needle = filename.trim();
    if needle.is_empty() {
        return Err(anyhow!("filename must not be empty"));
    }
    let limit = limit.clamp(1, MAX_FIND_LIMIT);
    let start = Instant::now();

    let escaped = escape_query_literal(needle);
    let candidate_indices = match cache.search_with_options(
        &escaped,
        SearchOptions {
            case_insensitive: !exact,
            pinyin_enabled: false,
        },
        CancellationToken::noop(),
    ) {
        Ok(outcome) => outcome.nodes.unwrap_or_default(),
        Err(_) => cache
            .search_empty(CancellationToken::noop())
            .unwrap_or_default(),
    };

    let needle_lower = (!exact).then(|| needle.to_lowercase());
    let mut matched = Vec::new();
    for idx in candidate_indices {
        let Some(path) = cache.node_path(idx) else {
            continue;
        };
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let is_match = if exact {
            name == needle
        } else {
            let target = needle_lower.as_deref().unwrap_or(needle);
            name.to_lowercase().contains(target)
        };
        if is_match {
            matched.push(idx);
        }
    }

    let total_matches = matched.len();
    matched.truncate(limit);
    let results = cache
        .expand_file_nodes(&matched)
        .into_iter()
        .map(to_file_entry)
        .collect();

    Ok(SearchResponse {
        results,
        total_matches,
        duration_ms: round_ms(start.elapsed().as_secs_f64()),
        partial: false,
    })
}

pub fn tool_definitions() -> Value {
    json!([
        {
            "name": "velo_search_files",
            "description": "Search local files and directories using Velo's in-memory index with optional directory scoping, case sensitivity, and Chinese pinyin matching.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Search query (supports Velo query syntax, substrings, wildcards, and Chinese pinyin)."
                    },
                    "directory": {
                        "type": "string",
                        "description": "Optional directory path prefix to restrict results."
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum number of results to return (default 50, max 500).",
                        "default": DEFAULT_SEARCH_LIMIT,
                        "minimum": 1,
                        "maximum": MAX_SEARCH_LIMIT
                    },
                    "case_insensitive": {
                        "type": "boolean",
                        "description": "Perform case-insensitive matching (default true).",
                        "default": true
                    },
                    "pinyin": {
                        "type": "boolean",
                        "description": "Enable Chinese pinyin matching (default true).",
                        "default": true
                    }
                },
                "required": ["query"],
                "additionalProperties": false
            }
        },
        {
            "name": "velo_recent_files",
            "description": "List recently modified real files sorted by modification time descending to quickly locate newly edited or generated files.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "directory": {
                        "type": "string",
                        "description": "Optional directory path to restrict the scan."
                    },
                    "within_hours": {
                        "type": "number",
                        "description": "Look back window in hours (default 24).",
                        "default": DEFAULT_WITHIN_HOURS,
                        "exclusiveMinimum": 0
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum number of files to return (default 50, max 200).",
                        "default": DEFAULT_RECENT_LIMIT,
                        "minimum": 1,
                        "maximum": MAX_RECENT_LIMIT
                    }
                },
                "additionalProperties": false
            }
        },
        {
            "name": "velo_find_by_name",
            "description": "Find files or directories matching a filename across repositories and worktrees.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "filename": {
                        "type": "string",
                        "description": "Target filename (e.g. Cargo.toml, index.ts)."
                    },
                    "exact": {
                        "type": "boolean",
                        "description": "Match the exact filename (default true). When false, performs a case-insensitive substring match on the basename.",
                        "default": true
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Maximum number of matches to return (default 50, max 500).",
                        "default": DEFAULT_FIND_LIMIT,
                        "minimum": 1,
                        "maximum": MAX_FIND_LIMIT
                    }
                },
                "required": ["filename"],
                "additionalProperties": false
            }
        }
    ])
}

fn jsonrpc_ok(id: Value, result: Value) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": result,
    })
}

fn jsonrpc_err(id: Value, code: i64, message: impl Into<String>) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": {
            "code": code,
            "message": message.into(),
        }
    })
}

fn get_required_string<'a>(args: &'a Map<String, Value>, key: &str) -> Result<&'a str, String> {
    let val = args
        .get(key)
        .ok_or_else(|| format!("missing required parameter '{key}'"))?;
    let s = val
        .as_str()
        .ok_or_else(|| format!("parameter '{key}' must be a string"))?;
    if s.trim().is_empty() {
        return Err(format!("parameter '{key}' must not be empty"));
    }
    Ok(s)
}

fn get_optional_string<'a>(
    args: &'a Map<String, Value>,
    key: &str,
) -> Result<Option<&'a str>, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_str()
            .map(Some)
            .ok_or_else(|| format!("parameter '{key}' must be a string")),
    }
}

fn get_optional_bool(args: &Map<String, Value>, key: &str, default: bool) -> Result<bool, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(v) => v
            .as_bool()
            .ok_or_else(|| format!("parameter '{key}' must be a boolean")),
    }
}

fn get_optional_limit(
    args: &Map<String, Value>,
    key: &str,
    default: usize,
    max: usize,
) -> Result<usize, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(v) => {
            let n = v
                .as_u64()
                .ok_or_else(|| format!("parameter '{key}' must be a positive integer"))?;
            if n == 0 {
                return Err(format!("parameter '{key}' must be >= 1"));
            }
            Ok((n as usize).min(max))
        }
    }
}

fn get_optional_positive_f64(
    args: &Map<String, Value>,
    key: &str,
    default: f64,
) -> Result<f64, String> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(default),
        Some(v) => {
            let n = v
                .as_f64()
                .ok_or_else(|| format!("parameter '{key}' must be a number"))?;
            if !n.is_finite() || n <= 0.0 {
                return Err(format!("parameter '{key}' must be > 0"));
            }
            Ok(n)
        }
    }
}

fn reject_unknown_keys(args: &Map<String, Value>, allowed: &[&str]) -> Result<(), String> {
    for key in args.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("unknown parameter '{key}'"));
        }
    }
    Ok(())
}

fn tool_success(response: &SearchResponse) -> Result<Value, String> {
    let text = serde_json::to_string(response)
        .map_err(|err| format!("failed to serialize tool result: {err}"))?;
    Ok(json!({
        "content": [{ "type": "text", "text": text }],
        "isError": false,
    }))
}

fn tool_runtime_error(message: String) -> Value {
    json!({
        "content": [{ "type": "text", "text": message }],
        "isError": true,
    })
}

fn handle_tool_call(cache: &mut SearchCache, id: Value, params: Option<&Value>) -> Value {
    let Some(params_obj) = params.and_then(Value::as_object) else {
        return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, "params must be an object");
    };
    let Some(name) = params_obj.get("name").and_then(Value::as_str) else {
        return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, "missing tool 'name'");
    };
    let empty_map = Map::new();
    let args = match params_obj.get("arguments") {
        None | Some(Value::Null) => &empty_map,
        Some(Value::Object(map)) => map,
        Some(_) => {
            return jsonrpc_err(
                id,
                JSONRPC_INVALID_PARAMS,
                "tool 'arguments' must be an object",
            );
        }
    };

    let result = match name {
        "velo_search_files" => {
            if let Err(msg) = reject_unknown_keys(
                args,
                &["query", "directory", "limit", "case_insensitive", "pinyin"],
            ) {
                return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, msg);
            }
            let query = match get_required_string(args, "query") {
                Ok(v) => v,
                Err(msg) => return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, msg),
            };
            let directory = match get_optional_string(args, "directory") {
                Ok(v) => v,
                Err(msg) => return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, msg),
            };
            let limit =
                match get_optional_limit(args, "limit", DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT) {
                    Ok(v) => v,
                    Err(msg) => return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, msg),
                };
            let case_insensitive = match get_optional_bool(args, "case_insensitive", true) {
                Ok(v) => v,
                Err(msg) => return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, msg),
            };
            let pinyin = match get_optional_bool(args, "pinyin", true) {
                Ok(v) => v,
                Err(msg) => return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, msg),
            };
            execute_search_files(cache, query, directory, limit, case_insensitive, pinyin)
        }
        "velo_recent_files" => {
            if let Err(msg) = reject_unknown_keys(args, &["directory", "within_hours", "limit"]) {
                return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, msg);
            }
            let directory = match get_optional_string(args, "directory") {
                Ok(v) => v,
                Err(msg) => return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, msg),
            };
            let within_hours =
                match get_optional_positive_f64(args, "within_hours", DEFAULT_WITHIN_HOURS) {
                    Ok(v) => v,
                    Err(msg) => return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, msg),
                };
            let limit =
                match get_optional_limit(args, "limit", DEFAULT_RECENT_LIMIT, MAX_RECENT_LIMIT) {
                    Ok(v) => v,
                    Err(msg) => return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, msg),
                };
            execute_recent_files(cache, directory, within_hours, limit)
        }
        "velo_find_by_name" => {
            if let Err(msg) = reject_unknown_keys(args, &["filename", "exact", "limit"]) {
                return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, msg);
            }
            let filename = match get_required_string(args, "filename") {
                Ok(v) => v,
                Err(msg) => return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, msg),
            };
            let exact = match get_optional_bool(args, "exact", true) {
                Ok(v) => v,
                Err(msg) => return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, msg),
            };
            let limit = match get_optional_limit(args, "limit", DEFAULT_FIND_LIMIT, MAX_FIND_LIMIT)
            {
                Ok(v) => v,
                Err(msg) => return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, msg),
            };
            execute_find_by_name(cache, filename, exact, limit)
        }
        other => {
            return jsonrpc_err(id, JSONRPC_INVALID_PARAMS, format!("unknown tool '{other}'"));
        }
    };

    match result {
        Ok(response) => match tool_success(&response) {
            Ok(payload) => jsonrpc_ok(id, payload),
            Err(msg) => jsonrpc_err(id, JSONRPC_INTERNAL_ERROR, msg),
        },
        Err(err) => jsonrpc_ok(id, tool_runtime_error(err.to_string())),
    }
}

pub fn handle_jsonrpc_value(cache: &mut SearchCache, request: Value) -> Option<Value> {
    let Some(obj) = request.as_object() else {
        return Some(jsonrpc_err(
            Value::Null,
            JSONRPC_INVALID_REQUEST,
            "request must be a JSON object",
        ));
    };

    let id = obj.get("id").cloned();
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return Some(jsonrpc_err(
            id.unwrap_or(Value::Null),
            JSONRPC_INVALID_REQUEST,
            "jsonrpc version must be '2.0'",
        ));
    }

    let Some(method) = obj.get("method").and_then(Value::as_str) else {
        return Some(jsonrpc_err(
            id.unwrap_or(Value::Null),
            JSONRPC_INVALID_REQUEST,
            "missing or invalid 'method'",
        ));
    };

    // Notifications omit `id` and never produce a response.
    let id = id?;

    let response = match method {
        "initialize" => jsonrpc_ok(
            id,
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {
                    "tools": {}
                },
                "serverInfo": {
                    "name": SERVER_NAME,
                    "version": SERVER_VERSION,
                }
            }),
        ),
        "notifications/initialized" => return None,
        "ping" => jsonrpc_ok(id, json!({})),
        "tools/list" => jsonrpc_ok(
            id,
            json!({
                "tools": tool_definitions()
            }),
        ),
        "tools/call" => handle_tool_call(cache, id, obj.get("params")),
        other => jsonrpc_err(
            id,
            JSONRPC_METHOD_NOT_FOUND,
            format!("method not found: '{other}'"),
        ),
    };

    Some(response)
}

pub fn handle_jsonrpc_line(cache: &mut SearchCache, line: &str) -> Option<String> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return None;
    }

    let response = match serde_json::from_str::<Value>(trimmed) {
        Ok(value) => handle_jsonrpc_value(cache, value)?,
        Err(err) => jsonrpc_err(
            Value::Null,
            JSONRPC_PARSE_ERROR,
            format!("parse error: {err}"),
        ),
    };

    serde_json::to_string(&response).ok()
}

pub fn serve_stdio(
    cache: &mut SearchCache,
    reader: impl BufRead,
    writer: &mut impl Write,
) -> Result<()> {
    for line in reader.lines() {
        let line = line.context("failed to read line from stdin")?;
        if let Some(reply) = handle_jsonrpc_line(cache, &line) {
            writer
                .write_all(reply.as_bytes())
                .context("failed to write response to stdout")?;
            writer
                .write_all(b"\n")
                .context("failed to write newline to stdout")?;
            writer.flush().context("failed to flush stdout")?;
        }
    }
    Ok(())
}
