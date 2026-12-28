mod mcp;

use anyhow::{Context, Result, anyhow};
use fswalk::WalkData;
use search_cache::SearchCache;
use std::{
    env,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
};

static NEVER_STOPPED: AtomicBool = AtomicBool::new(false);

const DEFAULT_DB_RELATIVE: &str = "Library/Application Support/com.velo.search/velo.db";
const DEFAULT_SYSTEM_IGNORE_PATH: &str = "/System/Volumes/Data";
const DEFAULT_IGNORE_PATHS: &[&str] = &[
    "/Volumes",
    "~/Library/CloudStorage",
    "~/Library/Biome",
    "~/Library/Caches",
    "~/Library/Logs",
    "~/Library/Metadata",
    "/Library/Caches",
    "/System/Library/Caches",
    "/private/var",
    "/private/tmp",
    "~/.Trash",
    "~/Library/Developer/Xcode/DerivedData",
    "~/.npm",
    "~/.pnpm-store",
    "~/.cargo/registry/cache",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    Serve,
    Search {
        query: String,
        dir: Option<String>,
        limit: usize,
        json: bool,
        case_insensitive: bool,
        pinyin: bool,
    },
    Help,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliOptions {
    pub db: Option<PathBuf>,
    pub root: Option<PathBuf>,
    pub command: Command,
}

fn default_db_path() -> Result<PathBuf> {
    let home = env::var_os("HOME").ok_or_else(|| anyhow!("HOME environment variable is not set"))?;
    Ok(PathBuf::from(home).join(DEFAULT_DB_RELATIVE))
}

fn expand_home(raw: &str) -> PathBuf {
    if raw == "~"
        && let Some(home) = env::var_os("HOME")
    {
        return PathBuf::from(home);
    }
    if let Some(rest) = raw.strip_prefix("~/")
        && let Some(home) = env::var_os("HOME")
    {
        return PathBuf::from(home).join(rest);
    }
    PathBuf::from(raw)
}

fn default_velo_ignore_paths() -> Vec<PathBuf> {
    let mut paths: Vec<PathBuf> = DEFAULT_IGNORE_PATHS.iter().map(|p| expand_home(p)).collect();
    let system_ignore = PathBuf::from(DEFAULT_SYSTEM_IGNORE_PATH);
    if !paths.contains(&system_ignore) {
        paths.push(system_ignore);
    }
    paths
}

fn next_value(args: &[String], index: &mut usize, flag: &str) -> Result<String> {
    *index += 1;
    args.get(*index)
        .cloned()
        .ok_or_else(|| anyhow!("missing value for {flag}"))
}

pub fn parse_cli_args<I>(args: I) -> Result<CliOptions>
where
    I: IntoIterator<Item = String>,
{
    let raw: Vec<String> = args.into_iter().collect();
    let mut db: Option<PathBuf> = None;
    let mut root: Option<PathBuf> = None;
    let mut mode: Option<&'static str> = None;
    let mut query: Option<String> = None;
    let mut dir: Option<String> = None;
    let mut limit: usize = 50;
    let mut json = false;
    let mut case_insensitive = true;
    let mut pinyin = true;

    let mut i = 0;
    while i < raw.len() {
        let arg = raw[i].as_str();
        match arg {
            "-h" | "--help" => {
                return Ok(CliOptions {
                    db,
                    root,
                    command: Command::Help,
                });
            }
            "--db" => {
                let value = next_value(&raw, &mut i, "--db")?;
                db = Some(expand_home(&value));
            }
            "--root" => {
                let value = next_value(&raw, &mut i, "--root")?;
                root = Some(expand_home(&value));
            }
            "--dir" => {
                let value = next_value(&raw, &mut i, "--dir")?;
                dir = Some(value);
            }
            "--limit" => {
                let value = next_value(&raw, &mut i, "--limit")?;
                let parsed: usize = value
                    .parse()
                    .with_context(|| format!("invalid --limit value '{value}'"))?;
                if parsed == 0 {
                    return Err(anyhow!("--limit must be >= 1"));
                }
                limit = parsed.min(500);
            }
            "--json" => json = true,
            "--case-sensitive" => case_insensitive = false,
            "--no-pinyin" => pinyin = false,
            "serve" if mode.is_none() => mode = Some("serve"),
            "search" if mode.is_none() => mode = Some("search"),
            other if other.starts_with('-') => {
                return Err(anyhow!("unknown flag: {other}"));
            }
            other if mode == Some("search") && query.is_none() => {
                query = Some(other.to_string());
            }
            other => {
                return Err(anyhow!("unexpected argument: {other}"));
            }
        }
        i += 1;
    }

    let command = match mode {
        None | Some("serve") => Command::Serve,
        Some("search") => {
            let query = query.ok_or_else(|| anyhow!("search requires a <query> argument"))?;
            Command::Search {
                query,
                dir,
                limit,
                json,
                case_insensitive,
                pinyin,
            }
        }
        Some(_) => unreachable!(),
    };

    Ok(CliOptions { db, root, command })
}

fn load_in_memory_cache(root: &Path) -> Result<SearchCache> {
    let ignore_paths = if root == Path::new("/") {
        default_velo_ignore_paths()
    } else {
        Vec::new()
    };
    let walk_data = WalkData::new(root, &ignore_paths, &[], true, || false);
    SearchCache::walk_fs_with_walk_data(&walk_data, &NEVER_STOPPED)
        .ok_or_else(|| anyhow!("failed to build in-memory index for {}", root.display()))
}

fn load_cache(db_override: Option<&Path>, root_override: Option<&Path>) -> Result<SearchCache> {
    // Standalone / test mode: --root without an existing --db builds an ephemeral in-memory index.
    if let Some(root) = root_override {
        match db_override {
            None => {
                eprintln!("[velo-mcp] building temporary in-memory index for {}", root.display());
                return load_in_memory_cache(root);
            }
            Some(db_path) if !db_path.exists() => {
                eprintln!(
                    "[velo-mcp] cache {} not found; building temporary in-memory index for {}",
                    db_path.display(),
                    root.display()
                );
                return load_in_memory_cache(root);
            }
            Some(db_path) => {
                eprintln!(
                    "[velo-mcp] loading read-only snapshot from {} (root {})",
                    db_path.display(),
                    root.display()
                );
                let cache = SearchCache::try_read_persistent_cache_any(db_path, &NEVER_STOPPED)
                    .with_context(|| format!("failed to read cache {}", db_path.display()))?;
                if cache.path() != root {
                    return Err(anyhow!(
                        "Inconsistent root path in {}: expected: {:?}, actual: {:?}",
                        db_path.display(),
                        root,
                        cache.path()
                    ));
                }
                return Ok(cache);
            }
        }
    }

    let db_path = match db_override {
        Some(path) => path.to_path_buf(),
        None => default_db_path()?,
    };
    if !db_path.exists() {
        return Err(anyhow!(
            "Velo cache not found at {}. Run Velo first or pass --root <dir>.",
            db_path.display()
        ));
    }

    eprintln!(
        "[velo-mcp] loading read-only snapshot from {}",
        db_path.display()
    );
    SearchCache::try_read_persistent_cache_any(&db_path, &NEVER_STOPPED)
        .with_context(|| format!("failed to read cache {}", db_path.display()))
}

fn print_help() {
    println!(
        "\
velo-mcp {} — Read-only local MCP server & CLI for Velo search index

USAGE:
  velo-mcp [--db <path>] [--root <dir>] [serve]
  velo-mcp [--db <path>] [--root <dir>] search <query> [--dir <path>] [--limit 50] [--json]

OPTIONS:
  --db <path>       Override Velo cache path (default: ~/Library/Application Support/com.velo.search/velo.db)
  --root <dir>      Index <dir> in memory when no cache file is present (or match snapshot root)
  --dir <path>      Filter CLI search results to paths under <path>
  --limit <n>       Maximum CLI results (default 50, max 500)
  --json            Emit JSON output in CLI search mode
  --case-sensitive  Disable case-insensitive matching in CLI search mode
  --no-pinyin       Disable Chinese pinyin matching in CLI search mode
  -h, --help        Show this help message
",
        mcp::SERVER_VERSION
    );
}

fn main() -> Result<()> {
    let options = parse_cli_args(env::args().skip(1))?;
    if options.command == Command::Help {
        print_help();
        return Ok(());
    }

    let mut cache = load_cache(options.db.as_deref(), options.root.as_deref())?;
    eprintln!("[velo-mcp] ready ({} indexed nodes)", cache.get_total_files());

    match options.command {
        Command::Help => unreachable!(),
        Command::Serve => {
            let stdin = io::stdin();
            let stdout = io::stdout();
            let mut out = stdout.lock();
            mcp::serve_stdio(&mut cache, stdin.lock(), &mut out)?;
        }
        Command::Search {
            query,
            dir,
            limit,
            json,
            case_insensitive,
            pinyin,
        } => {
            let response = mcp::execute_search_files(
                &mut cache,
                &query,
                dir.as_deref(),
                limit,
                case_insensitive,
                pinyin,
            )?;
            let stdout = io::stdout();
            let mut out = stdout.lock();
            if json {
                writeln!(out, "{}", serde_json::to_string_pretty(&response)?)?;
            } else {
                for entry in &response.results {
                    writeln!(out, "{}", entry.path)?;
                }
                eprintln!(
                    "[velo-mcp] {} matches (showing {}) in {:.2}ms",
                    response.total_matches,
                    response.results.len(),
                    response.duration_ms
                );
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use std::{
        fs,
        io::Cursor,
        sync::atomic::{AtomicU64, Ordering},
        time::{Duration, SystemTime},
    };

    static TEST_COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(prefix: &str) -> Self {
            let id = TEST_COUNTER.fetch_add(1, Ordering::Relaxed);
            let dir = env::temp_dir().join(format!(
                "velo_mcp_test_{prefix}_{}_{}",
                std::process::id(),
                id
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).expect("create temp dir");
            let canonical = fs::canonicalize(&dir).unwrap_or(dir);
            Self { path: canonical }
        }

        fn write(&self, rel: &str, contents: &str) -> PathBuf {
            let full = self.path.join(rel);
            if let Some(parent) = full.parent() {
                fs::create_dir_all(parent).expect("create parent dirs");
            }
            fs::write(&full, contents).expect("write test file");
            full
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn build_fixture() -> (TempDir, SearchCache) {
        let dir = TempDir::new("fixture");
        dir.write("alpha/Cargo.toml", "[package]\nname = \"alpha\"\n");
        dir.write("alpha/src/main.rs", "fn main() {}\n");
        dir.write("beta/Cargo.toml", "[package]\nname = \"beta\"\n");
        dir.write("beta/docs/测试文档.md", "# 测试\n");
        dir.write("beta/notes/hello world.txt", "hello\n");
        let cache = load_in_memory_cache(&dir.path).expect("build cache");
        (dir, cache)
    }

    fn call_jsonrpc(cache: &mut SearchCache, payload: Value) -> Value {
        let line = serde_json::to_string(&payload).unwrap();
        let reply = mcp::handle_jsonrpc_line(cache, &line).expect("expected jsonrpc response");
        serde_json::from_str(&reply).expect("valid json response")
    }

    fn parse_tool_payload(response: &Value) -> Value {
        assert_eq!(response["result"]["isError"], json!(false));
        let text = response["result"]["content"][0]["text"]
            .as_str()
            .expect("tool text payload");
        serde_json::from_str(text).expect("tool json payload")
    }

    #[test]
    fn mcp_initialize_ping_notification_and_tools_list() {
        let (_dir, mut cache) = build_fixture();

        let init = call_jsonrpc(
            &mut cache,
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {}
            }),
        );
        assert_eq!(init["result"]["protocolVersion"], json!("2024-11-05"));
        assert_eq!(init["result"]["capabilities"]["tools"], json!({}));
        assert_eq!(init["result"]["serverInfo"]["name"], json!("velo-mcp"));
        assert_eq!(init["result"]["serverInfo"]["version"], json!("1.2.0"));

        let notif = mcp::handle_jsonrpc_line(
            &mut cache,
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
        );
        assert!(notif.is_none());

        let ping = call_jsonrpc(&mut cache, json!({"jsonrpc": "2.0", "id": 2, "method": "ping"}));
        assert_eq!(ping["result"], json!({}));

        let list = call_jsonrpc(
            &mut cache,
            json!({"jsonrpc": "2.0", "id": 3, "method": "tools/list"}),
        );
        let tools = list["result"]["tools"].as_array().expect("tools array");
        let names: Vec<&str> = tools.iter().filter_map(|t| t["name"].as_str()).collect();
        assert_eq!(
            names,
            vec!["velo_search_files", "velo_recent_files", "velo_find_by_name"]
        );
    }

    #[test]
    fn mcp_search_files_supports_directory_filter_and_pinyin() {
        let (dir, mut cache) = build_fixture();

        let resp = call_jsonrpc(
            &mut cache,
            json!({
                "jsonrpc": "2.0",
                "id": 10,
                "method": "tools/call",
                "params": {
                    "name": "velo_search_files",
                    "arguments": {
                        "query": "main.rs",
                        "directory": dir.path.join("alpha").to_string_lossy(),
                        "limit": 10
                    }
                }
            }),
        );
        let payload = parse_tool_payload(&resp);
        assert_eq!(payload["total_matches"], json!(1));
        assert_eq!(payload["results"][0]["type"], json!("file"));
        assert!(
            payload["results"][0]["path"]
                .as_str()
                .unwrap()
                .ends_with("alpha/src/main.rs")
        );
        assert!(payload["duration_ms"].as_f64().unwrap() >= 0.0);

        // Case-sensitive miss vs case-insensitive hit
        let cs_miss = call_jsonrpc(
            &mut cache,
            json!({
                "jsonrpc": "2.0",
                "id": 11,
                "method": "tools/call",
                "params": {
                    "name": "velo_search_files",
                    "arguments": {
                        "query": "CARGO.TOML",
                        "directory": dir.path.to_string_lossy(),
                        "case_insensitive": false
                    }
                }
            }),
        );
        assert_eq!(parse_tool_payload(&cs_miss)["total_matches"], json!(0));

        // Chinese pinyin query: "ceshi" -> "测试文档.md"
        let pinyin_hit = call_jsonrpc(
            &mut cache,
            json!({
                "jsonrpc": "2.0",
                "id": 12,
                "method": "tools/call",
                "params": {
                    "name": "velo_search_files",
                    "arguments": {
                        "query": "ceshi",
                        "directory": dir.path.to_string_lossy(),
                        "pinyin": true
                    }
                }
            }),
        );
        let pinyin_payload = parse_tool_payload(&pinyin_hit);
        assert_eq!(pinyin_payload["total_matches"], json!(1));
        assert!(
            pinyin_payload["results"][0]["path"]
                .as_str()
                .unwrap()
                .ends_with("测试文档.md")
        );

        // Pinyin disabled -> miss
        let pinyin_off = call_jsonrpc(
            &mut cache,
            json!({
                "jsonrpc": "2.0",
                "id": 13,
                "method": "tools/call",
                "params": {
                    "name": "velo_search_files",
                    "arguments": {
                        "query": "ceshi",
                        "directory": dir.path.to_string_lossy(),
                        "pinyin": false
                    }
                }
            }),
        );
        assert_eq!(parse_tool_payload(&pinyin_off)["total_matches"], json!(0));
    }

    #[test]
    fn mcp_recent_files_returns_files_sorted_descending() {
        let (dir, mut cache) = build_fixture();
        // Ensure deterministic mtime ordering and verify within_hours excludes old files.
        let now = SystemTime::now();
        let ten_mins_ago = now - Duration::from_secs(600);
        let two_hours_ago = now - Duration::from_secs(7200);
        for rel in [
            "alpha/Cargo.toml",
            "beta/docs/测试文档.md",
            "beta/notes/hello world.txt",
        ] {
            fs::File::open(dir.path.join(rel))
                .unwrap()
                .set_modified(ten_mins_ago)
                .unwrap();
        }
        fs::File::open(dir.path.join("alpha/src/main.rs"))
            .unwrap()
            .set_modified(two_hours_ago)
            .unwrap();
        fs::File::open(dir.path.join("beta/Cargo.toml"))
            .unwrap()
            .set_modified(now)
            .unwrap();
        let mut cache_fresh = load_in_memory_cache(&dir.path).expect("reload cache");

        let resp = call_jsonrpc(
            &mut cache_fresh,
            json!({
                "jsonrpc": "2.0",
                "id": 20,
                "method": "tools/call",
                "params": {
                    "name": "velo_recent_files",
                    "arguments": {
                        "directory": dir.path.to_string_lossy(),
                        "within_hours": 1,
                        "limit": 5
                    }
                }
            }),
        );
        let payload = parse_tool_payload(&resp);
        let results = payload["results"].as_array().expect("results array");
        assert_eq!(results.len(), 4);
        assert!(
            results
                .iter()
                .all(|item| !item["path"].as_str().unwrap().ends_with("alpha/src/main.rs"))
        );
        for item in results {
            assert_eq!(item["type"], json!("file"));
            assert!(item["mtime"].as_u64().is_some());
        }
        for pair in results.windows(2) {
            assert!(pair[0]["mtime"].as_u64() >= pair[1]["mtime"].as_u64());
        }
        assert!(
            results[0]["path"]
                .as_str()
                .unwrap()
                .ends_with("beta/Cargo.toml")
        );

        // Non-existent directory returns empty results cleanly.
        let empty = call_jsonrpc(
            &mut cache,
            json!({
                "jsonrpc": "2.0",
                "id": 21,
                "method": "tools/call",
                "params": {
                    "name": "velo_recent_files",
                    "arguments": {
                        "directory": dir.path.join("does-not-exist").to_string_lossy(),
                        "within_hours": 24
                    }
                }
            }),
        );
        assert_eq!(parse_tool_payload(&empty)["total_matches"], json!(0));
    }

    #[test]
    fn mcp_find_by_name_exact_and_substring() {
        let (_dir, mut cache) = build_fixture();

        let exact_resp = call_jsonrpc(
            &mut cache,
            json!({
                "jsonrpc": "2.0",
                "id": 30,
                "method": "tools/call",
                "params": {
                    "name": "velo_find_by_name",
                    "arguments": {
                        "filename": "Cargo.toml",
                        "exact": true
                    }
                }
            }),
        );
        let exact_payload = parse_tool_payload(&exact_resp);
        assert_eq!(exact_payload["total_matches"], json!(2));

        let exact_miss = call_jsonrpc(
            &mut cache,
            json!({
                "jsonrpc": "2.0",
                "id": 31,
                "method": "tools/call",
                "params": {
                    "name": "velo_find_by_name",
                    "arguments": {
                        "filename": "cargo.toml",
                        "exact": true
                    }
                }
            }),
        );
        assert_eq!(parse_tool_payload(&exact_miss)["total_matches"], json!(0));

        let partial = call_jsonrpc(
            &mut cache,
            json!({
                "jsonrpc": "2.0",
                "id": 32,
                "method": "tools/call",
                "params": {
                    "name": "velo_find_by_name",
                    "arguments": {
                        "filename": "hello world",
                        "exact": false
                    }
                }
            }),
        );
        assert_eq!(parse_tool_payload(&partial)["total_matches"], json!(1));
    }

    #[test]
    fn mcp_error_handling_for_invalid_requests_and_params() {
        let (_dir, mut cache) = build_fixture();

        // Malformed JSON
        let bad_json: Value = serde_json::from_str(
            &mcp::handle_jsonrpc_line(&mut cache, "{not json").unwrap(),
        )
        .unwrap();
        assert_eq!(bad_json["error"]["code"], json!(-32700));

        // Unknown method
        let bad_method = call_jsonrpc(
            &mut cache,
            json!({"jsonrpc": "2.0", "id": 1, "method": "nope/method"}),
        );
        assert_eq!(bad_method["error"]["code"], json!(-32601));

        // Missing required query
        let missing_query = call_jsonrpc(
            &mut cache,
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "velo_search_files", "arguments": {} }
            }),
        );
        assert_eq!(missing_query["error"]["code"], json!(-32602));

        // Invalid limit = 0
        let bad_limit = call_jsonrpc(
            &mut cache,
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {
                    "name": "velo_search_files",
                    "arguments": { "query": "main", "limit": 0 }
                }
            }),
        );
        assert_eq!(bad_limit["error"]["code"], json!(-32602));

        // Invalid within_hours = -1
        let bad_hours = call_jsonrpc(
            &mut cache,
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "tools/call",
                "params": {
                    "name": "velo_recent_files",
                    "arguments": { "within_hours": -1 }
                }
            }),
        );
        assert_eq!(bad_hours["error"]["code"], json!(-32602));

        // Unknown tool
        let bad_tool = call_jsonrpc(
            &mut cache,
            json!({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "tools/call",
                "params": { "name": "unknown_tool", "arguments": {} }
            }),
        );
        assert_eq!(bad_tool["error"]["code"], json!(-32602));
    }

    #[test]
    fn serve_stdio_handles_multi_line_session() {
        let (_dir, mut cache) = build_fixture();
        let input = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{}}\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n",
            "\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"ping\"}\n"
        );
        let mut output = Vec::new();
        mcp::serve_stdio(&mut cache, Cursor::new(input), &mut output).unwrap();
        let text = String::from_utf8(output).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        let first: Value = serde_json::from_str(lines[0]).unwrap();
        let second: Value = serde_json::from_str(lines[1]).unwrap();
        assert_eq!(first["id"], json!(1));
        assert_eq!(second["id"], json!(2));
    }

    #[test]
    fn persistent_cache_round_trip_read_only() {
        let (dir, cache) = build_fixture();
        let db_path = dir.path.join("snapshot.db");
        cache.flush_to_file(&db_path).expect("flush snapshot");

        let mut loaded = load_cache(Some(&db_path), Some(&dir.path)).expect("load snapshot");
        let resp =
            mcp::execute_find_by_name(&mut loaded, "Cargo.toml", true, 10).expect("find Cargo.toml");
        assert_eq!(resp.total_matches, 2);

        // Also verify single-decode load with no --root override works for custom root/ignores.
        let mut loaded_any = load_cache(Some(&db_path), None).expect("load snapshot any");
        let resp_any = mcp::execute_find_by_name(&mut loaded_any, "Cargo.toml", true, 10)
            .expect("find Cargo.toml");
        assert_eq!(resp_any.total_matches, 2);
    }

    #[test]
    fn recent_files_recalls_new_files_even_when_cache_has_no_metadata() {
        let dir = TempDir::new("recent_no_meta");
        let now = SystemTime::now();
        let old_time = now - Duration::from_secs(7200);
        let old_file = dir.write("old.txt", "old");
        let new_file = dir.write("nested/new.txt", "new");
        fs::File::open(&old_file)
            .unwrap()
            .set_modified(old_time)
            .unwrap();
        fs::File::open(&new_file)
            .unwrap()
            .set_modified(now)
            .unwrap();

        // Build cache with need_metadata = false (matches real velo.db on disk).
        let mut cache = SearchCache::walk_fs(&dir.path);

        // Also create a brand-new file AFTER the cache snapshot was taken.
        let live_file = dir.write("live_after_snapshot.md", "fresh");
        fs::File::open(&live_file)
            .unwrap()
            .set_modified(now)
            .unwrap();

        // Without directory: scans cache.path() because root is a temp dir.
        let without_dir = mcp::execute_recent_files(&mut cache, None, 1.0, 20)
            .expect("recent files without dir");
        let paths: Vec<&str> = without_dir
            .results
            .iter()
            .map(|item| item.path.as_str())
            .collect();
        assert!(paths.iter().any(|p| p.ends_with("nested/new.txt")));
        assert!(paths.iter().any(|p| p.ends_with("live_after_snapshot.md")));
        assert!(paths.iter().all(|p| !p.ends_with("old.txt")));

        // With explicit directory: live scan finds new file and skips old file.
        let with_dir = mcp::execute_recent_files(
            &mut cache,
            Some(&dir.path.to_string_lossy()),
            1.0,
            20,
        )
        .expect("recent files with dir");
        let dir_paths: Vec<&str> = with_dir
            .results
            .iter()
            .map(|item| item.path.as_str())
            .collect();
        assert!(dir_paths.iter().any(|p| p.ends_with("nested/new.txt")));
        assert!(
            dir_paths
                .iter()
                .any(|p| p.ends_with("live_after_snapshot.md"))
        );
        assert!(dir_paths.iter().all(|p| !p.ends_with("old.txt")));
    }

    #[test]
    fn cli_parser_covers_serve_search_and_errors() {
        let default_opts = parse_cli_args(Vec::<String>::new()).unwrap();
        assert_eq!(default_opts.command, Command::Serve);

        let serve_opts = parse_cli_args(vec![
            "--db".into(),
            "/tmp/velo.db".into(),
            "--root".into(),
            "/tmp/repo".into(),
            "serve".into(),
        ])
        .unwrap();
        assert_eq!(serve_opts.db, Some(PathBuf::from("/tmp/velo.db")));
        assert_eq!(serve_opts.root, Some(PathBuf::from("/tmp/repo")));
        assert_eq!(serve_opts.command, Command::Serve);

        let search_opts = parse_cli_args(vec![
            "search".into(),
            "Cargo.toml".into(),
            "--dir".into(),
            "/tmp/repo".into(),
            "--limit".into(),
            "25".into(),
            "--json".into(),
            "--case-sensitive".into(),
            "--no-pinyin".into(),
        ])
        .unwrap();
        assert_eq!(
            search_opts.command,
            Command::Search {
                query: "Cargo.toml".into(),
                dir: Some("/tmp/repo".into()),
                limit: 25,
                json: true,
                case_insensitive: false,
                pinyin: false,
            }
        );

        assert!(parse_cli_args(vec!["search".into()]).is_err());
        assert!(parse_cli_args(vec!["search".into(), "x".into(), "--limit".into(), "0".into()]).is_err());
        assert!(parse_cli_args(vec!["--unknown".into()]).is_err());
    }
}
