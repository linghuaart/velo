use std::fs::File;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

use anyhow::{Context, Result, bail};
use sha2::{Digest, Sha256};
use walkdir::WalkDir;
use zip::ZipArchive;

use crate::types::FileModality;

const MAX_OFFICE_ENTRY_BYTES: u64 = 16 * 1024 * 1024;
const MAX_OFFICE_TOTAL_BYTES: u64 = 32 * 1024 * 1024;
const MAX_CHUNKS_PER_FILE: usize = 64;

#[derive(Debug, Clone)]
pub struct DiscoveredFile {
    pub path: PathBuf,
    pub folder_root: String,
    pub modality: FileModality,
    pub mtime: i64,
    pub size: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextChunk {
    pub index: usize,
    pub text: String,
    pub char_offset: usize,
}

const SKIP_DIR_NAMES: &[&str] = &[
    ".git",
    ".hg",
    ".svn",
    "node_modules",
    "target",
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".Trash",
    ".Trashes",
    ".Spotlight-V100",
    ".fseventsd",
    "DerivedData",
    ".build",
    "__pycache__",
    ".venv",
    ".cache",
];

fn path_has_app_contents(path: &Path) -> bool {
    let mut saw_app = false;
    for comp in path.components() {
        if let Component::Normal(os) = comp
            && let Some(s) = os.to_str()
        {
            if saw_app && s == "Contents" {
                return true;
            }
            if s.ends_with(".app") {
                saw_app = true;
            }
        }
    }
    false
}

fn path_is_library_caches(path: &Path) -> bool {
    let mut prev_library = false;
    for comp in path.components() {
        if let Component::Normal(os) = comp
            && let Some(s) = os.to_str()
        {
            if prev_library && s == "Caches" {
                return true;
            }
            prev_library = s == "Library";
        }
    }
    false
}

/// Simple glob matcher supporting `*` and `?` (case-insensitive).
fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.to_lowercase().chars().collect();
    let t: Vec<char> = text.to_lowercase().chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_idx, mut match_idx) = (None::<usize>, 0usize);

    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn matches_excluded_pattern(path: &Path, filename: &str, patterns: &[String]) -> bool {
    let full = path.to_string_lossy();
    for pat in patterns {
        let trimmed = pat.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.contains('*') || trimmed.contains('?') {
            if glob_match(trimmed, filename) || glob_match(trimmed, &full) {
                return true;
            }
        } else {
            let low = trimmed.to_lowercase();
            if filename.to_lowercase().contains(&low) || full.to_lowercase().contains(&low) {
                return true;
            }
        }
    }
    false
}

/// Privacy & safety filter for indexing.
///
/// Strictly skips VCS dirs, build caches, credential stores (`.ssh`, `.gnupg`, `.env*`, `*.pem`,
/// `*.key`, `*.p12`, `*.kdbx`), macOS `.icloud` dataless placeholders, `.app/Contents`, caches,
/// and user-supplied `excluded_patterns`.
pub fn should_skip_path(path: &Path, excluded_patterns: &[String]) -> bool {
    for comp in path.components() {
        if let Component::Normal(os) = comp
            && let Some(name) = os.to_str()
            && SKIP_DIR_NAMES.contains(&name)
        {
            return true;
        }
    }
    if path_has_app_contents(path) || path_is_library_caches(path) {
        return true;
    }

    let filename = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    let lower_name = filename.to_lowercase();

    if lower_name == ".ds_store"
        || lower_name == ".env"
        || lower_name.starts_with(".env.")
        || lower_name == "id_rsa"
        || lower_name == "id_ed25519"
        || lower_name == ".netrc"
        || lower_name == "credentials.json"
        || lower_name.ends_with(".pem")
        || lower_name.ends_with(".key")
        || lower_name.ends_with(".p12")
        || lower_name.ends_with(".pfx")
        || lower_name.ends_with(".kdbx")
        || lower_name.ends_with(".keychain")
        || lower_name.ends_with(".keychain-db")
        || lower_name.ends_with(".icloud")
    {
        return true;
    }

    if matches_excluded_pattern(path, filename, excluded_patterns) {
        return true;
    }

    false
}

fn is_under_any_folder(path: &Path, folders: &[String]) -> bool {
    let p_str = path.to_string_lossy();
    folders.iter().any(|root| {
        let nr = root.trim_end_matches('/');
        !nr.is_empty()
            && (p_str.as_ref() == nr
                || (p_str.starts_with(nr) && p_str.as_bytes().get(nr.len()) == Some(&b'/')))
    })
}

/// Classifies a file path into its `FileModality` (or `None` if unsupported).
pub fn classify_path(path: &Path, code_folders: &[String]) -> Option<FileModality> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())?;

    match ext.as_str() {
        "jpg" | "jpeg" | "png" | "webp" | "heic" | "heif" | "gif" | "bmp" | "tiff" | "tif"
        | "jxl" | "avif" => Some(FileModality::Image),

        "pdf" => Some(FileModality::Pdf),

        "mp3" | "m4a" | "wav" | "flac" | "ogg" | "opus" | "aac" | "aiff" => {
            Some(FileModality::Audio)
        }

        "mp4" | "mov" | "mkv" | "webm" | "m4v" | "avi" => Some(FileModality::Video),

        "webloc" | "url" | "webarchive" => Some(FileModality::WebClip),

        "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "go" | "swift" | "kt"
        | "java" | "c" | "cc" | "cpp" | "h" | "hpp" | "cs" | "rb" | "php" | "sh" | "zsh"
        | "bash" | "sql" | "css" | "scss" | "vue" | "svelte" | "proto" | "graphql" | "lua"
        | "zig" => Some(FileModality::Code),

        "json" | "yaml" | "yml" | "toml" | "xml" | "html" | "htm" => {
            if is_under_any_folder(path, code_folders) {
                Some(FileModality::Code)
            } else {
                Some(FileModality::Document)
            }
        }

        "txt" | "md" | "markdown" | "rtf" | "docx" | "xlsx" | "pptx" | "csv" | "tsv" | "odt" => {
            Some(FileModality::Document)
        }

        _ => None,
    }
}

/// Walks `folders` safely (no symlink traversal, skips VCS/secret/cache dirs via `filter_entry`),
/// returning deduplicated supported files.
pub fn scan_folders(
    folders: &[String],
    excluded_patterns: &[String],
    code_folders: &[String],
    enable_media_audio_video: bool,
) -> Vec<DiscoveredFile> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();

    for folder in folders {
        let root = Path::new(folder);
        if !root.is_dir() {
            continue;
        }
        let walker = WalkDir::new(root)
            .follow_links(false)
            .into_iter()
            .filter_entry(|e| !should_skip_path(e.path(), excluded_patterns));

        for entry in walker.flatten() {
            if !entry.file_type().is_file() {
                continue;
            }
            let path = entry.path();
            if should_skip_path(path, excluded_patterns) {
                continue;
            }
            let Some(modality) = classify_path(path, code_folders) else {
                continue;
            };
            if !enable_media_audio_video
                && matches!(modality, FileModality::Audio | FileModality::Video)
            {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let size = meta.len();
            if size == 0 {
                continue;
            }
            let key = path.to_string_lossy().to_string();
            if !seen.insert(key) {
                continue;
            }
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64)
                .unwrap_or(0);

            out.push(DiscoveredFile {
                path: path.to_path_buf(),
                folder_root: folder.clone(),
                modality,
                mtime,
                size,
            });
        }
    }

    out
}

/// Official EmbeddingGemma 2 document prompt prefix formatter.
pub fn format_document_for_embedding(title: &str, content: &str) -> String {
    let clean_title = title.trim();
    if clean_title.is_empty() {
        format!("title: none | text: {}", content.trim())
    } else {
        format!("title: {clean_title} | text: {}", content.trim())
    }
}

/// Returns `true` for long blobs consisting almost exclusively of numbers/punctuation
/// (e.g. raw coordinate arrays or hex dumps) that dilute embedding quality.
pub fn is_numeric_dump(text: &str) -> bool {
    let mut non_ws = 0usize;
    let mut digit_or_punct = 0usize;
    let mut alpha = 0usize;
    for ch in text.chars() {
        if ch.is_whitespace() {
            continue;
        }
        non_ws += 1;
        if ch.is_ascii_digit() || matches!(ch, ',' | ';' | '.' | '-' | '+' | ':' | '|' | '[' | ']') {
            digit_or_punct += 1;
        } else if ch.is_alphabetic() {
            alpha += 1;
        }
    }
    non_ws >= 40
        && (digit_or_punct as f32 / non_ws as f32) > 0.80
        && (alpha as f32 / non_ws as f32) < 0.05
}

/// Splits text into overlapping UTF-8-safe chunks, preferring paragraph/sentence boundaries
/// and skipping pure numeric dumps.
pub fn chunk_text(text: &str, max_chars: usize, overlap_chars: usize) -> Vec<TextChunk> {
    let max_c = max_chars.max(64);
    let overlap = overlap_chars.min(max_c / 3);
    let char_indices: Vec<(usize, char)> = text.char_indices().collect();
    let total = char_indices.len();
    if total == 0 {
        return Vec::new();
    }

    let mut chunks = Vec::new();
    let mut start_ci = 0usize;

    while start_ci < total && chunks.len() < MAX_CHUNKS_PER_FILE {
        let hard_end_ci = (start_ci + max_c).min(total);
        let end_ci = if hard_end_ci == total {
            total
        } else {
            find_break_char_index(&char_indices, start_ci, hard_end_ci)
        };

        let start_byte = char_indices[start_ci].0;
        let end_byte = if end_ci < total {
            char_indices[end_ci].0
        } else {
            text.len()
        };

        let slice = text[start_byte..end_byte].trim();
        if !slice.is_empty() && !is_numeric_dump(slice) {
            chunks.push(TextChunk {
                index: chunks.len(),
                text: slice.to_string(),
                char_offset: start_ci,
            });
        }

        if end_ci >= total {
            break;
        }
        let next_start = end_ci.saturating_sub(overlap);
        start_ci = if next_start <= start_ci {
            end_ci
        } else {
            next_start
        };
    }

    chunks
}

fn find_break_char_index(chars: &[(usize, char)], start: usize, hard_end: usize) -> usize {
    let min_break = start + (hard_end - start) / 2;
    // 1. Prefer paragraph break (\n\n)
    for i in (min_break..hard_end).rev() {
        if chars[i].1 == '\n' && i > 0 && chars[i - 1].1 == '\n' {
            return i + 1;
        }
    }
    // 2. Single newline
    for i in (min_break..hard_end).rev() {
        if chars[i].1 == '\n' {
            return i + 1;
        }
    }
    // 3. Sentence punctuation (Chinese or English)
    for i in (min_break..hard_end).rev() {
        if matches!(chars[i].1, '。' | '！' | '？' | '.' | '!' | '?' | '；') {
            return i + 1;
        }
    }
    hard_end
}

fn decode_xml_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';') {
            let entity = &after[..semi];
            let replaced = match entity {
                "amp" => Some("&".to_string()),
                "lt" => Some("<".to_string()),
                "gt" => Some(">".to_string()),
                "quot" => Some("\"".to_string()),
                "apos" => Some("'".to_string()),
                "nbsp" => Some(" ".to_string()),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    u32::from_str_radix(&entity[2..], 16)
                        .ok()
                        .and_then(char::from_u32)
                        .map(|c| c.to_string())
                }
                _ if entity.starts_with('#') => entity[1..]
                    .parse::<u32>()
                    .ok()
                    .and_then(char::from_u32)
                    .map(|c| c.to_string()),
                _ => None,
            };
            if let Some(r) = replaced {
                out.push_str(&r);
                rest = &after[semi + 1..];
                continue;
            }
        }
        out.push('&');
        rest = after;
    }
    out.push_str(rest);
    out
}

/// Extracts readable text from Office XML fragments, inserting line breaks on paragraph/row closes.
fn extract_xml_text(xml: &str) -> String {
    let mut out = String::with_capacity(xml.len() / 2);
    let mut in_tag = false;
    let mut tag_buf = String::new();
    let mut text_buf = String::new();

    for ch in xml.chars() {
        if ch == '<' {
            if !text_buf.is_empty() {
                out.push_str(&decode_xml_entities(&text_buf));
                text_buf.clear();
            }
            in_tag = true;
            tag_buf.clear();
        } else if ch == '>' && in_tag {
            in_tag = false;
            let tag = tag_buf.trim();
            if tag == "/w:p"
                || tag == "/a:p"
                || tag == "/row"
                || tag == "/si"
                || tag == "w:br/"
                || tag == "w:br"
            {
                if !out.ends_with('\n') && !out.is_empty() {
                    out.push('\n');
                }
            } else if tag == "/w:tc" || tag == "/c" || tag == "w:tab/" || tag == "w:tab" {
                if !out.ends_with(' ') && !out.ends_with('\n') && !out.is_empty() {
                    out.push(' ');
                }
            }
        } else if in_tag {
            tag_buf.push(ch);
        } else {
            text_buf.push(ch);
        }
    }
    if !text_buf.is_empty() {
        out.push_str(&decode_xml_entities(&text_buf));
    }

    collapse_lines(&out)
}

fn collapse_lines(input: &str) -> String {
    let mut lines = Vec::new();
    for line in input.lines() {
        let collapsed: String = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if !collapsed.is_empty() {
            lines.push(collapsed);
        }
    }
    lines.join("\n")
}

fn read_zip_entry_bounded(
    archive: &mut ZipArchive<File>,
    name: &str,
    total_read: &mut u64,
) -> Result<String> {
    let entry = archive.by_name(name)?;
    if entry.size() > MAX_OFFICE_ENTRY_BYTES {
        bail!("zip entry {name} exceeds safe size limit");
    }
    let remaining = MAX_OFFICE_TOTAL_BYTES.saturating_sub(*total_read);
    if remaining == 0 {
        bail!("office archive exceeded total extraction limit");
    }
    let cap = remaining.min(MAX_OFFICE_ENTRY_BYTES);
    let mut buf = String::new();
    let mut limited = entry.take(cap);
    limited.read_to_string(&mut buf)?;
    *total_read += buf.len() as u64;
    Ok(buf)
}

fn trailing_number(name: &str) -> usize {
    let stem = name.rsplit('/').next().unwrap_or(name);
    let digits: String = stem.chars().filter(|c| c.is_ascii_digit()).collect();
    digits.parse().unwrap_or(0)
}

/// Extracts text from `.docx` using pure Rust (`zip` + XML stripping).
pub fn extract_docx_text(path: &Path) -> Result<String> {
    let file = File::open(path).with_context(|| format!("failed to open docx: {}", path.display()))?;
    let mut archive = ZipArchive::new(file).context("invalid docx zip archive")?;
    let mut total_read = 0u64;
    let mut parts = Vec::new();

    if archive.by_name("word/document.xml").is_ok() {
        let xml = read_zip_entry_bounded(&mut archive, "word/document.xml", &mut total_read)?;
        let text = extract_xml_text(&xml);
        if !text.is_empty() {
            parts.push(text);
        }
    }
    Ok(parts.join("\n\n"))
}

/// Extracts text from `.xlsx` (`xl/sharedStrings.xml` and numeric/inline sheet text).
pub fn extract_xlsx_text(path: &Path) -> Result<String> {
    let file = File::open(path).with_context(|| format!("failed to open xlsx: {}", path.display()))?;
    let mut archive = ZipArchive::new(file).context("invalid xlsx zip archive")?;
    let mut total_read = 0u64;
    let mut parts = Vec::new();

    if archive.by_name("xl/sharedStrings.xml").is_ok() {
        let xml = read_zip_entry_bounded(&mut archive, "xl/sharedStrings.xml", &mut total_read)?;
        let text = extract_xml_text(&xml);
        if !text.is_empty() {
            parts.push(text);
        }
    }

    let mut sheets: Vec<String> = (0..archive.len())
        .filter_map(|i| archive.by_index(i).ok().map(|e| e.name().to_string()))
        .filter(|n| n.starts_with("xl/worksheets/sheet") && n.ends_with(".xml"))
        .collect();
    sheets.sort_by_key(|n| trailing_number(n));

    for name in sheets.into_iter().take(16) {
        if let Ok(xml) = read_zip_entry_bounded(&mut archive, &name, &mut total_read) {
            let text = extract_xml_text(&xml);
            if !text.is_empty() {
                parts.push(text);
            }
        }
    }

    Ok(parts.join("\n\n"))
}

/// Extracts text from `.pptx` slide XMLs in slide order.
pub fn extract_pptx_text(path: &Path) -> Result<String> {
    let file = File::open(path).with_context(|| format!("failed to open pptx: {}", path.display()))?;
    let mut archive = ZipArchive::new(file).context("invalid pptx zip archive")?;
    let mut total_read = 0u64;

    let mut slides: Vec<String> = (0..archive.len())
        .filter_map(|i| archive.by_index(i).ok().map(|e| e.name().to_string()))
        .filter(|n| n.starts_with("ppt/slides/slide") && n.ends_with(".xml"))
        .collect();
    slides.sort_by_key(|n| trailing_number(n));

    let mut parts = Vec::new();
    for (idx, name) in slides.into_iter().take(100).enumerate() {
        if let Ok(xml) = read_zip_entry_bounded(&mut archive, &name, &mut total_read) {
            let text = extract_xml_text(&xml);
            if !text.is_empty() {
                parts.push(format!("Slide {}: {}", idx + 1, text));
            }
        }
    }
    Ok(parts.join("\n\n"))
}

/// Dispatches Office XML extraction by extension (`.docx`, `.xlsx`, `.pptx`).
pub fn extract_office_text(path: &Path) -> Result<String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "docx" => extract_docx_text(path),
        "xlsx" => extract_xlsx_text(path),
        "pptx" => extract_pptx_text(path),
        _ => bail!("unsupported office extension: {ext}"),
    }
}

/// Extracts the target URL from a macOS `.webloc` XML plist or Windows `.url` shortcut file.
pub fn extract_webloc_text(path: &Path) -> Result<String> {
    let raw = read_file_bounded_string(path, 64 * 1024)?;
    let title = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();

    // macOS plist .webloc: <key>URL</key><string>https://...</string>
    if let Some(key_pos) = raw.find("<key>URL</key>") {
        let after = &raw[key_pos + "<key>URL</key>".len()..];
        if let Some(s_start) = after.find("<string>") {
            let val_part = &after[s_start + "<string>".len()..];
            if let Some(s_end) = val_part.find("</string>") {
                let url = decode_xml_entities(val_part[..s_end].trim());
                return Ok(if title.is_empty() {
                    url
                } else {
                    format!("{title}\n{url}")
                });
            }
        }
    }

    // Windows .url INI format: URL=https://...
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed
            .strip_prefix("URL=")
            .or_else(|| trimmed.strip_prefix("url="))
        {
            let url = rest.trim().to_string();
            return Ok(if title.is_empty() {
                url
            } else {
                format!("{title}\n{url}")
            });
        }
    }

    Ok(collapse_lines(&raw))
}

/// Strips HTML `<script>`, `<style>`, comments, and tags while decoding common HTML entities.
pub fn strip_html_tags(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut cleaned = String::with_capacity(html.len());
    let mut i = 0usize;
    let bytes = lower.as_bytes();

    while i < html.len() {
        if lower[i..].starts_with("<!--") {
            if let Some(end) = lower[i + 4..].find("-->") {
                i += 4 + end + 3;
                continue;
            } else {
                break;
            }
        }
        if lower[i..].starts_with("<script") {
            if let Some(end) = lower[i..].find("</script>") {
                i += end + "</script>".len();
                cleaned.push(' ');
                continue;
            }
        }
        if lower[i..].starts_with("<style") {
            if let Some(end) = lower[i..].find("</style>") {
                i += end + "</style>".len();
                cleaned.push(' ');
                continue;
            }
        }
        if bytes[i] == b'<' {
            if let Some(gt) = html[i..].find('>') {
                let tag = lower[i + 1..i + gt].trim();
                let is_block = tag.starts_with("/p")
                    || tag.starts_with("br")
                    || tag.starts_with("/div")
                    || tag.starts_with("/li")
                    || tag.starts_with("/tr")
                    || tag.starts_with("/h1")
                    || tag.starts_with("/h2")
                    || tag.starts_with("/h3")
                    || tag.starts_with("/h4")
                    || tag.starts_with("/h5")
                    || tag.starts_with("/h6");
                if is_block {
                    cleaned.push('\n');
                } else {
                    cleaned.push(' ');
                }
                i += gt + 1;
                continue;
            }
        }
        let ch = html[i..].chars().next().unwrap();
        cleaned.push(ch);
        i += ch.len_utf8();
    }

    collapse_lines(&decode_xml_entities(&cleaned))
}

fn read_file_bounded_string(path: &Path, max_bytes: usize) -> Result<String> {
    let f = File::open(path).with_context(|| format!("failed to open file: {}", path.display()))?;
    let mut buf = Vec::new();
    f.take(max_bytes as u64).read_to_end(&mut buf)?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

/// Unified bounded text extractor for `.docx`, `.xlsx`, `.pptx`, `.webloc`, `.url`, `.html`,
/// and plain-text/markdown/code files.
pub fn extract_text_file(path: &Path, max_bytes: usize) -> Result<String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();

    match ext.as_str() {
        "docx" | "xlsx" | "pptx" => extract_office_text(path),
        "webloc" | "url" => extract_webloc_text(path),
        "html" | "htm" => {
            let raw = read_file_bounded_string(path, max_bytes)?;
            Ok(strip_html_tags(&raw))
        }
        _ => read_file_bounded_string(path, max_bytes),
    }
}

/// Computes a bounded SHA-256 hex digest of a file (up to `max_bytes`).
pub fn sha256_file_bounded(path: &Path, max_bytes: usize) -> Result<String> {
    let f = File::open(path).with_context(|| format!("failed to hash file: {}", path.display()))?;
    let mut reader = f.take(max_bytes as u64);
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Ok(hex)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    #[test]
    fn privacy_rules_block_secrets_vcs_icloud_and_user_patterns() {
        let excluded = vec!["*.tmp".to_string(), "private_vault".to_string()];

        assert!(should_skip_path(Path::new("/repo/.git/config"), &excluded));
        assert!(should_skip_path(Path::new("/app/node_modules/pkg/index.js"), &excluded));
        assert!(should_skip_path(Path::new("/rust/target/debug/bin"), &excluded));
        assert!(should_skip_path(Path::new("/Users/me/.ssh/id_rsa"), &excluded));
        assert!(should_skip_path(Path::new("/Users/me/.gnupg/pubring.kbx"), &excluded));
        assert!(should_skip_path(Path::new("/Users/me/proj/.env"), &excluded));
        assert!(should_skip_path(Path::new("/Users/me/proj/.env.production"), &excluded));
        assert!(should_skip_path(Path::new("/Users/me/cert.pem"), &excluded));
        assert!(should_skip_path(Path::new("/Users/me/server.key"), &excluded));
        assert!(should_skip_path(Path::new("/Users/me/vault.kdbx"), &excluded));
        assert!(should_skip_path(Path::new("/Users/me/doc.pdf.icloud"), &excluded));
        assert!(should_skip_path(Path::new("/Applications/Foo.app/Contents/Info.plist"), &excluded));
        assert!(should_skip_path(Path::new("/Users/me/Library/Caches/foo/bar"), &excluded));
        assert!(should_skip_path(Path::new("/Users/me/notes/scratch.tmp"), &excluded));
        assert!(should_skip_path(Path::new("/Users/me/private_vault/a.md"), &excluded));

        assert!(!should_skip_path(Path::new("/Users/me/jewelry/EN-204.jpg"), &excluded));
        assert!(!should_skip_path(Path::new("/Users/me/docs/报价单.docx"), &excluded));
    }

    #[test]
    fn extracts_docx_webloc_and_html() {
        let dir = tempfile::tempdir().unwrap();

        // Synthetic .docx zip with word/document.xml
        let docx_path = dir.path().join("quote.docx");
        {
            let f = File::create(&docx_path).unwrap();
            let mut zip = zip::ZipWriter::new(f);
            zip.start_file("word/document.xml", SimpleFileOptions::default())
                .unwrap();
            zip.write_all(
                br#"<?xml version="1.0" encoding="UTF-8"?>
                <w:document><w:body>
                  <w:p><w:r><w:t>Velo 2.0 Quote &amp; Spec</w:t></w:r></w:p>
                  <w:p><w:r><w:t>EN-204 &#x84DD;&#x7EFF;&#x8774;&#x8776;</w:t></w:r></w:p>
                </w:body></w:document>"#,
            )
            .unwrap();
            zip.finish().unwrap();
        }
        let docx_txt = extract_docx_text(&docx_path).unwrap();
        assert!(docx_txt.contains("Velo 2.0 Quote & Spec"));
        assert!(docx_txt.contains("EN-204 蓝绿蝴蝶"));

        // .webloc plist
        let webloc_path = dir.path().join("EmbeddingGemma.webloc");
        std::fs::write(
            &webloc_path,
            r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>URL</key>
  <string>https://huggingface.co/ggml-org/embeddinggemma-2-GGUF?foo=1&amp;bar=2</string>
</dict></plist>"#,
        )
        .unwrap();
        let wl = extract_webloc_text(&webloc_path).unwrap();
        assert!(wl.contains("EmbeddingGemma"));
        assert!(wl.contains("https://huggingface.co/ggml-org/embeddinggemma-2-GGUF?foo=1&bar=2"));

        // Windows .url
        let url_path = dir.path().join("Demo.url");
        std::fs::write(&url_path, "[InternetShortcut]\nURL=https://example.com/demo\n").unwrap();
        assert!(extract_webloc_text(&url_path).unwrap().contains("https://example.com/demo"));

        // Synthetic .xlsx zip
        let xlsx_path = dir.path().join("prices.xlsx");
        {
            let f = File::create(&xlsx_path).unwrap();
            let mut zip = zip::ZipWriter::new(f);
            zip.start_file("xl/sharedStrings.xml", SimpleFileOptions::default())
                .unwrap();
            zip.write_all(r#"<sst><si><t>SKU</t></si><si><t>EN-204 祖母绿耳钉</t></si></sst>"#.as_bytes())
                .unwrap();
            zip.start_file("xl/worksheets/sheet1.xml", SimpleFileOptions::default())
                .unwrap();
            zip.write_all(br#"<worksheet><sheetData><row><c><v>128</v></c></row></sheetData></worksheet>"#)
                .unwrap();
            zip.finish().unwrap();
        }
        let xlsx_txt = extract_xlsx_text(&xlsx_path).unwrap();
        assert!(xlsx_txt.contains("EN-204 祖母绿耳钉"));
        assert!(xlsx_txt.contains("128"));

        // Synthetic .pptx zip (check slide ordering)
        let pptx_path = dir.path().join("deck.pptx");
        {
            let f = File::create(&pptx_path).unwrap();
            let mut zip = zip::ZipWriter::new(f);
            zip.start_file("ppt/slides/slide2.xml", SimpleFileOptions::default())
                .unwrap();
            zip.write_all(br#"<p:sld><a:p><a:t>Second Slide</a:t></a:p></p:sld>"#)
                .unwrap();
            zip.start_file("ppt/slides/slide1.xml", SimpleFileOptions::default())
                .unwrap();
            zip.write_all(br#"<p:sld><a:p><a:t>First Slide</a:t></a:p></p:sld>"#)
                .unwrap();
            zip.finish().unwrap();
        }
        let pptx_txt = extract_pptx_text(&pptx_path).unwrap();
        assert!(pptx_txt.find("First Slide").unwrap() < pptx_txt.find("Second Slide").unwrap());

        // HTML stripping
        let cleaned = strip_html_tags(
            "<html><head><style>.x{color:red}</style></head><body><!--secret--><script>alert(1)</script><h1>标题</h1><p>内容 &amp; 报价</p></body></html>",
        );
        assert!(cleaned.contains("标题"));
        assert!(cleaned.contains("内容 & 报价"));
        assert!(!cleaned.contains("alert"));
        assert!(!cleaned.contains("secret"));
    }

    #[test]
    fn strip_html_tags_handles_unicode_case_length_changes() {
        // 'İ' (U+0130, 2->3 UTF-8 bytes under Unicode to_lowercase) and
        // 'K' (U+212A, 3->1 UTF-8 bytes) must never desync byte offsets or panic.
        let html = "<div>İstanbul Kelvin <SCRIPT>var x = 'İ';</SCRIPT><STYLE>body{}</STYLE><p>珐琅 &amp; İğne</p></div>";
        let cleaned = strip_html_tags(html);
        assert!(cleaned.contains("İstanbul Kelvin"));
        assert!(cleaned.contains("珐琅 & İğne"));
        assert!(!cleaned.contains("var x"));
        assert!(!cleaned.contains("body{}"));
    }

    #[test]
    fn chunks_cjk_safely_and_skips_numeric_dumps() {
        let numeric = "1.23, 4.56, 7.89, 10.11, 12.13, 14.15, 16.17, 18.19, 20.21, 22.23, 24.25";
        assert!(is_numeric_dump(numeric));
        assert!(chunk_text(numeric, 120, 20).is_empty());

        let prose = "第一段介绍珐琅工艺。蓝绿渐变需要三次低温烧制。\n\n第二段介绍款号 EN-204 的包装方案与报价细节。".repeat(3);
        let chunks = chunk_text(&prose, 80, 16);
        assert!(chunks.len() >= 2);
        assert!(chunks[0].text.contains("珐琅"));

        let formatted = format_document_for_embedding("报价单.docx", "内容");
        assert_eq!(formatted, "title: 报价单.docx | text: 内容");
        assert_eq!(format_document_for_embedding("", "内容"), "title: none | text: 内容");
    }

    #[test]
    fn scan_folders_respects_privacy_and_modality_flags() {
        let dir = tempfile::tempdir().unwrap();
        let code_dir = dir.path().join("src");
        std::fs::create_dir_all(&code_dir).unwrap();
        std::fs::create_dir_all(dir.path().join(".git")).unwrap();
        std::fs::write(dir.path().join(".git/HEAD"), "ref: refs/heads/main").unwrap();
        std::fs::write(dir.path().join(".env"), "SECRET=1").unwrap();
        std::fs::write(code_dir.join("main.rs"), "fn main() {}").unwrap();
        std::fs::write(code_dir.join("config.json"), "{}").unwrap();
        std::fs::write(dir.path().join("clip.mp4"), b"fake").unwrap();

        let files = scan_folders(
            &[dir.path().to_string_lossy().to_string()],
            &[],
            &[code_dir.to_string_lossy().to_string()],
            false,
        );
        let names: Vec<String> = files
            .iter()
            .map(|f| f.path.file_name().unwrap().to_string_lossy().to_string())
            .collect();
        assert!(names.contains(&"main.rs".to_string()));
        assert!(names.contains(&"config.json".to_string()));
        assert!(!names.contains(&"HEAD".to_string()));
        assert!(!names.contains(&".env".to_string()));
        assert!(!names.contains(&"clip.mp4".to_string()));
        let cfg = files.iter().find(|f| f.path.ends_with("config.json")).unwrap();
        assert_eq!(cfg.modality, FileModality::Code);
    }
}
