use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use half::f16;
use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension, params};

use crate::EMBEDDING_DIM;
use crate::cjk::tokenize_for_fts;
use crate::types::{
    DominantColor, FailedFileItem, FileAnnotation, FileModality, FolderIndexSummary, IndexStats,
    TagCount,
};

const SCHEMA_VERSION: &str = "1";

#[derive(Debug, Clone)]
pub struct FileUpsert {
    pub path: String,
    pub filename: String,
    pub folder_root: String,
    pub modality: FileModality,
    pub mtime: i64,
    pub size: u64,
    pub content_hash: Option<String>,
    pub dominant_colors: Vec<DominantColor>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct SegmentInput {
    pub segment_kind: String,
    pub modality: FileModality,
    pub loc: Option<f64>,
    pub loc_end: Option<f64>,
    pub excerpt: Option<String>,
    /// Full body text indexed into FTS5 (falls back to `excerpt` if `None`).
    pub body_text: Option<String>,
    pub ocr_text: Option<String>,
    /// Optional 768-dim (or shorter) `f32` embedding vector stored as little-endian `f16` bytes.
    pub vec: Option<Vec<f32>>,
}

#[derive(Debug, Clone)]
pub struct FileRecord {
    pub id: i64,
    pub path: String,
    pub filename: String,
    pub folder_root: String,
    pub modality: FileModality,
    pub mtime: i64,
    pub size: u64,
    pub dominant_colors: Vec<DominantColor>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct IndexedFileSummary {
    pub id: i64,
    pub path: String,
    pub filename: String,
    pub folder_root: String,
    pub modality: FileModality,
    pub mtime: i64,
    pub size: u64,
    pub dominant_colors: Vec<DominantColor>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub excerpt: Option<String>,
    pub loc: Option<f64>,
    pub loc_end: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct PrimaryFileVector {
    pub id: i64,
    pub path: String,
    pub filename: String,
    pub folder_root: String,
    pub modality: FileModality,
    pub mtime: i64,
    pub size: u64,
    pub dominant_colors: Vec<DominantColor>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub excerpt: Option<String>,
    pub loc: Option<f64>,
    pub loc_end: Option<f64>,
    pub vec: Vec<f32>,
}

#[derive(Debug, Clone)]
pub struct SegmentMeta {
    pub segment_id: i64,
    pub file_id: i64,
    pub path: String,
    pub filename: String,
    pub folder_root: String,
    pub modality: FileModality,
    pub loc: Option<f64>,
    pub loc_end: Option<f64>,
    pub excerpt: Option<String>,
    pub has_ocr: bool,
    pub modified_ts: i64,
    pub size_bytes: u64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub dominant_colors: Vec<DominantColor>,
}

#[derive(Debug, Clone)]
pub struct FtsHit {
    pub segment_id: i64,
    pub file_id: i64,
    pub path: String,
    pub filename: String,
    pub folder_root: String,
    pub modality: FileModality,
    pub loc: Option<f64>,
    pub loc_end: Option<f64>,
    pub excerpt: Option<String>,
    pub ocr_text: Option<String>,
    pub bm25_score: f64,
    pub modified_ts: i64,
    pub size_bytes: u64,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub dominant_colors: Vec<DominantColor>,
}

/// Encodes an `f32` slice into packed little-endian `f16` bytes.
pub fn encode_vec_f16(vec: &[f32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(vec.len() * 2);
    for &v in vec {
        out.extend_from_slice(&f16::from_f32(v).to_le_bytes());
    }
    out
}

/// Decodes packed little-endian `f16` bytes into `Vec<f16>`.
pub fn decode_vec_f16(bytes: &[u8]) -> Vec<f16> {
    let count = bytes.len() / 2;
    let mut out = Vec::with_capacity(count);
    for chunk in bytes.chunks_exact(2) {
        out.push(f16::from_le_bytes([chunk[0], chunk[1]]));
    }
    out
}

/// Decodes packed little-endian `f16` bytes into `Vec<f32>`.
pub fn decode_vec_f16_to_f32(bytes: &[u8]) -> Vec<f32> {
    bytes
        .chunks_exact(2)
        .map(|chunk| f16::from_le_bytes([chunk[0], chunk[1]]).to_f32())
        .collect()
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn parse_colors(json: Option<&str>) -> Vec<DominantColor> {
    json.and_then(|s| serde_json::from_str::<Vec<DominantColor>>(s).ok())
        .unwrap_or_default()
}

fn parse_tags_json(json: &str) -> Vec<String> {
    serde_json::from_str::<Vec<String>>(json).unwrap_or_default()
}

fn normalize_tags(tags: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for raw in tags {
        let clean = raw.trim().trim_start_matches('#').trim().to_string();
        if !clean.is_empty() && !out.iter().any(|t: &String| t.eq_ignore_ascii_case(&clean)) {
            out.push(clean);
        }
    }
    out
}

fn build_annotation_fts_from_slice(tags: &[String], note: Option<&str>) -> String {
    let mut parts = Vec::new();
    for t in tags {
        parts.push(t.as_str());
    }
    if let Some(n) = note
        && !n.trim().is_empty()
    {
        parts.push(n.trim());
    }
    parts.join(" ")
}

fn sync_annotation_fts_only_tx(
    tx: &rusqlite::Transaction<'_>,
    path: &str,
    tags: &[String],
    note: Option<&str>,
) -> Result<()> {
    tx.execute("DELETE FROM file_annotations_fts WHERE path = ?1", params![path])?;
    let ann_text = build_annotation_fts_from_slice(tags, note);
    if !ann_text.is_empty() {
        let ann_tok = tokenize_for_fts(&ann_text);
        if !ann_tok.is_empty() {
            tx.execute(
                "INSERT INTO file_annotations_fts (path, ann_tok) VALUES (?1, ?2)",
                params![path, ann_tok],
            )?;
        }
    }
    Ok(())
}

/// Cached read-side derived snapshots owned by an `IndexStore` instance.
/// Automatically cleared on every write via `bump_write_gen()` and validated
/// against `cache_generation()` (local monotonic counter + SQLite `data_version`).
#[derive(Default)]
pub(crate) struct StoreReadCache {
    pub(crate) generation: Option<(u64, i64)>,
    pub(crate) annotations: Option<Arc<HashMap<String, FileAnnotation>>>,
    pub(crate) analytics: Option<crate::analytics::AnalyticsCache>,
}

impl StoreReadCache {
    pub(crate) fn clear(&mut self) {
        self.generation = None;
        self.annotations = None;
        self.analytics = None;
    }

    pub(crate) fn ensure_generation(&mut self, generation: (u64, i64)) {
        if self.generation != Some(generation) {
            self.clear();
            self.generation = Some(generation);
        }
    }
}

/// Thread-safe single-file SQLite + FTS5 + fp16 vector index.
pub struct IndexStore {
    conn: Mutex<Connection>,
    db_path: Option<PathBuf>,
    write_gen: AtomicU64,
    pub(crate) read_cache: Mutex<StoreReadCache>,
}

impl IndexStore {
    /// Opens or creates the SQLite index file at `path` (creating parent directories if needed).
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent).with_context(|| {
                format!("failed to create index directory: {}", parent.display())
            })?;
        }
        let conn = Connection::open(&path)
            .with_context(|| format!("failed to open index database: {}", path.display()))?;
        let store = Self {
            conn: Mutex::new(conn),
            db_path: Some(path),
            write_gen: AtomicU64::new(1),
            read_cache: Mutex::new(StoreReadCache::default()),
        };
        store.init_pragmas_and_schema(true)?;
        Ok(store)
    }

    /// Opens an isolated in-memory SQLite index (ideal for unit tests).
    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory().context("failed to open in-memory index db")?;
        let store = Self {
            conn: Mutex::new(conn),
            db_path: None,
            write_gen: AtomicU64::new(1),
            read_cache: Mutex::new(StoreReadCache::default()),
        };
        store.init_pragmas_and_schema(false)?;
        Ok(store)
    }

    pub fn db_path(&self) -> Option<&Path> {
        self.db_path.as_deref()
    }

    /// Returns `(local_write_gen, sqlite_data_version)` as an exact cache invalidation token.
    /// Any write through this `IndexStore` bumps `local_write_gen`; any external writer
    /// mutating the same SQLite file bumps `sqlite_data_version`.
    pub fn cache_generation(&self) -> (u64, i64) {
        let local = self.write_gen.load(Ordering::Acquire);
        let data_version = self
            .conn
            .lock()
            .query_row("PRAGMA data_version", [], |r| r.get::<_, i64>(0))
            .unwrap_or(0);
        (local, data_version)
    }

    #[inline]
    fn bump_write_gen(&self) {
        self.write_gen.fetch_add(1, Ordering::Release);
        self.read_cache.lock().clear();
    }

    /// Returns a generation-validated, cached `Arc` of all file annotations.
    pub(crate) fn load_annotations_cached(&self) -> Result<Arc<HashMap<String, FileAnnotation>>> {
        let generation = self.cache_generation();
        {
            let mut cache = self.read_cache.lock();
            cache.ensure_generation(generation);
            if let Some(ref map) = cache.annotations {
                return Ok(Arc::clone(map));
            }
        }
        let map = Arc::new(self.load_annotations_map()?);
        let mut cache = self.read_cache.lock();
        if cache.generation == Some(generation) {
            cache.annotations = Some(Arc::clone(&map));
        }
        Ok(map)
    }

    fn init_pragmas_and_schema(&self, enable_wal: bool) -> Result<()> {
        let conn = self.conn.lock();
        if enable_wal {
            conn.pragma_update(None, "journal_mode", "WAL")?;
            conn.pragma_update(None, "synchronous", "NORMAL")?;
            conn.pragma_update(None, "mmap_size", 268_435_456_i64)?;
        }
        conn.pragma_update(None, "temp_store", "MEMORY")?;
        conn.pragma_update(None, "cache_size", -65_536_i64)?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.busy_timeout(std::time::Duration::from_millis(5000))?;

        conn.execute_batch(
            "
            CREATE TABLE IF NOT EXISTS meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS files (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                path TEXT NOT NULL UNIQUE,
                filename TEXT NOT NULL,
                folder_root TEXT NOT NULL,
                modality TEXT NOT NULL,
                mtime INTEGER NOT NULL,
                size INTEGER NOT NULL,
                content_hash TEXT,
                state TEXT NOT NULL,
                error_detail TEXT,
                colors_json TEXT,
                width INTEGER,
                height INTEGER,
                updated_at INTEGER NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_files_folder_root ON files(folder_root);
            CREATE INDEX IF NOT EXISTS idx_files_state ON files(state);
            CREATE INDEX IF NOT EXISTS idx_files_modality ON files(modality);
            CREATE INDEX IF NOT EXISTS idx_files_state_mtime ON files(state, mtime DESC, path ASC);

            CREATE TABLE IF NOT EXISTS segments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
                segment_kind TEXT NOT NULL,
                modality TEXT NOT NULL,
                loc REAL,
                loc_end REAL,
                excerpt TEXT,
                ocr_text TEXT,
                vec BLOB
            );

            CREATE INDEX IF NOT EXISTS idx_segments_file_id ON segments(file_id);
            CREATE INDEX IF NOT EXISTS idx_segments_file_kind_id ON segments(file_id, segment_kind, id);

            CREATE VIRTUAL TABLE IF NOT EXISTS segments_fts USING fts5(
                segment_id UNINDEXED,
                file_id UNINDEXED,
                filename_tok,
                body_tok,
                ocr_tok,
                tokenize='unicode61 tokenchars ''-_'''
            );

            CREATE TABLE IF NOT EXISTS file_annotations (
                path TEXT PRIMARY KEY,
                tags_json TEXT NOT NULL DEFAULT '[]',
                note TEXT,
                starred INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL
            );

            CREATE VIRTUAL TABLE IF NOT EXISTS file_annotations_fts USING fts5(
                path UNINDEXED,
                ann_tok,
                tokenize='unicode61 tokenchars ''-_'''
            );
            ",
        )
        .context("failed to initialize velo-ai SQLite schema")?;

        conn.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO NOTHING",
            params!["schema_version", SCHEMA_VERSION],
        )?;
        conn.execute(
            "INSERT INTO meta (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO NOTHING",
            params!["embedding_dim", EMBEDDING_DIM.to_string()],
        )?;

        // Backfill file_annotations_fts once when upgrading an existing index database.
        let ann_rows_count: i64 =
            conn.query_row("SELECT COUNT(*) FROM file_annotations", [], |r| r.get(0))?;
        let ann_fts_count: i64 =
            conn.query_row("SELECT COUNT(*) FROM file_annotations_fts", [], |r| r.get(0))?;
        if ann_rows_count > 0 && ann_fts_count == 0 {
            let mut stmt = conn.prepare("SELECT path, tags_json, note FROM file_annotations")?;
            let existing: Vec<(String, String, Option<String>)> = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<std::result::Result<Vec<_>, _>>()?;
            drop(stmt);
            for (path, tags_json, note) in existing {
                let tags = parse_tags_json(&tags_json);
                let ann_text = build_annotation_fts_from_slice(&tags, note.as_deref());
                if !ann_text.is_empty() {
                    let ann_tok = tokenize_for_fts(&ann_text);
                    if !ann_tok.is_empty() {
                        conn.execute(
                            "INSERT INTO file_annotations_fts (path, ann_tok) VALUES (?1, ?2)",
                            params![path, ann_tok],
                        )?;
                    }
                }
            }
        }
        Ok(())
    }

    /// Loads `(mtime, size, state)` for every file in a single query for O(N) incremental sync checks.
    pub fn load_file_state_map(&self) -> Result<HashMap<String, (i64, u64, String)>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached("SELECT path, mtime, size, state FROM files")?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                (
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?.max(0) as u64,
                    r.get::<_, String>(3)?,
                ),
            ))
        })?;
        let mut map = HashMap::new();
        for row in rows {
            let (path, state) = row?;
            map.insert(path, state);
        }
        Ok(map)
    }

    /// Returns `true` if `path` is missing from the index, pending, or its `mtime`/`size` changed.
    ///
    /// Files recorded as `state = 'failed'` with unchanged `(mtime, size)` return `false` so
    /// background auto-watch / incremental passes never spin in an infinite retry loop on corrupt
    /// files. Explicit `reset_failed_files()` (sets `state = 'pending'`) or `force_reindex` re-runs them.
    pub fn needs_reindex(&self, path: &str, mtime: i64, size: u64) -> Result<bool> {
        let conn = self.conn.lock();
        let mut stmt =
            conn.prepare_cached("SELECT mtime, size, state FROM files WHERE path = ?1")?;
        let row: Option<(i64, i64, String)> = stmt
            .query_row(params![path], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()?;
        match row {
            Some((old_mtime, old_size, state)) => {
                if old_mtime != mtime || old_size != size as i64 {
                    return Ok(true);
                }
                Ok(state != "indexed" && state != "failed")
            }
            None => Ok(true),
        }
    }

    /// Atomically upserts a file row, replaces all of its segments, and syncs `segments_fts`.
    pub fn upsert_file_with_segments(
        &self,
        file: &FileUpsert,
        segments: &[SegmentInput],
    ) -> Result<i64> {
        let file_id = {
            let mut conn = self.conn.lock();
            let tx = conn.transaction()?;
            let now = now_unix_secs();
            let colors_json = if file.dominant_colors.is_empty() {
                None
            } else {
                Some(serde_json::to_string(&file.dominant_colors)?)
            };

            let file_id: i64 = {
                let mut upsert_stmt = tx.prepare_cached(
                    "
                    INSERT INTO files (
                        path, filename, folder_root, modality, mtime, size, content_hash,
                        state, error_detail, colors_json, width, height, updated_at
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'indexed', NULL, ?8, ?9, ?10, ?11)
                    ON CONFLICT(path) DO UPDATE SET
                        filename = excluded.filename,
                        folder_root = excluded.folder_root,
                        modality = excluded.modality,
                        mtime = excluded.mtime,
                        size = excluded.size,
                        content_hash = excluded.content_hash,
                        state = 'indexed',
                        error_detail = NULL,
                        colors_json = excluded.colors_json,
                        width = excluded.width,
                        height = excluded.height,
                        updated_at = excluded.updated_at
                    RETURNING id
                    ",
                )?;
                upsert_stmt.query_row(
                    params![
                        file.path,
                        file.filename,
                        file.folder_root,
                        file.modality.as_str(),
                        file.mtime,
                        file.size as i64,
                        file.content_hash,
                        colors_json,
                        file.width.map(|v| v as i64),
                        file.height.map(|v| v as i64),
                        now,
                    ],
                    |r| r.get(0),
                )?
            };

            {
                let mut del_fts =
                    tx.prepare_cached("DELETE FROM segments_fts WHERE file_id = ?1")?;
                del_fts.execute(params![file_id])?;
                let mut del_segs = tx.prepare_cached("DELETE FROM segments WHERE file_id = ?1")?;
                del_segs.execute(params![file_id])?;
            }

            let filename_tok = tokenize_for_fts(&file.filename);
            {
                let mut seg_stmt = tx.prepare_cached(
                    "INSERT INTO segments (
                        file_id, segment_kind, modality, loc, loc_end, excerpt, ocr_text, vec
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                )?;
                let mut fts_stmt = tx.prepare_cached(
                    "INSERT INTO segments_fts (
                        segment_id, file_id, filename_tok, body_tok, ocr_tok
                    ) VALUES (?1, ?2, ?3, ?4, ?5)",
                )?;
                let mut vec_buf: Vec<u8> = Vec::new();

                for seg in segments {
                    let vec_blob = seg.vec.as_deref().map(|v| {
                        vec_buf.clear();
                        vec_buf.reserve(v.len() * 2);
                        for &x in v {
                            vec_buf.extend_from_slice(&f16::from_f32(x).to_le_bytes());
                        }
                        vec_buf.as_slice()
                    });
                    seg_stmt.execute(params![
                        file_id,
                        seg.segment_kind,
                        seg.modality.as_str(),
                        seg.loc,
                        seg.loc_end,
                        seg.excerpt,
                        seg.ocr_text,
                        vec_blob,
                    ])?;
                    let seg_id = tx.last_insert_rowid();

                    let body_src = seg
                        .body_text
                        .as_deref()
                        .or(seg.excerpt.as_deref())
                        .unwrap_or("");
                    let body_tok = tokenize_for_fts(body_src);
                    let ocr_tok = seg
                        .ocr_text
                        .as_deref()
                        .map(tokenize_for_fts)
                        .unwrap_or_default();

                    fts_stmt.execute(params![seg_id, file_id, filename_tok, body_tok, ocr_tok])?;
                }
            }

            tx.commit()?;
            file_id
        };
        self.bump_write_gen();
        Ok(file_id)
    }

    /// Records a file indexing failure so status summaries accurately track failed counts.
    pub fn mark_file_failed(
        &self,
        path: &str,
        folder_root: &str,
        modality: FileModality,
        mtime: i64,
        size: u64,
        error_detail: &str,
    ) -> Result<()> {
        let filename = Path::new(path)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(path);
        let now = now_unix_secs();
        {
            let conn = self.conn.lock();
            let mut stmt = conn.prepare_cached(
                "
                INSERT INTO files (
                    path, filename, folder_root, modality, mtime, size,
                    state, error_detail, updated_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'failed', ?7, ?8)
                ON CONFLICT(path) DO UPDATE SET
                    filename = excluded.filename,
                    folder_root = excluded.folder_root,
                    modality = excluded.modality,
                    mtime = excluded.mtime,
                    size = excluded.size,
                    state = 'failed',
                    error_detail = excluded.error_detail,
                    updated_at = excluded.updated_at
                ",
            )?;
            stmt.execute(params![
                path,
                filename,
                folder_root,
                modality.as_str(),
                mtime,
                size as i64,
                error_detail,
                now
            ])?;
        }
        self.bump_write_gen();
        Ok(())
    }

    /// Marks a discovered file as pending before processing starts.
    pub fn mark_file_pending(
        &self,
        path: &str,
        folder_root: &str,
        modality: FileModality,
        mtime: i64,
        size: u64,
    ) -> Result<()> {
        let filename = Path::new(path)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or(path);
        let now = now_unix_secs();
        {
            let conn = self.conn.lock();
            let mut stmt = conn.prepare_cached(
                "
                INSERT INTO files (
                    path, filename, folder_root, modality, mtime, size,
                    state, error_detail, updated_at
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending', NULL, ?7)
                ON CONFLICT(path) DO UPDATE SET
                    state = CASE WHEN files.mtime != excluded.mtime OR files.size != excluded.size
                                 THEN 'pending' ELSE files.state END,
                    mtime = excluded.mtime,
                    size = excluded.size,
                    folder_root = excluded.folder_root,
                    updated_at = excluded.updated_at
                ",
            )?;
            stmt.execute(params![
                path,
                filename,
                folder_root,
                modality.as_str(),
                mtime,
                size as i64,
                now
            ])?;
        }
        self.bump_write_gen();
        Ok(())
    }

    /// Deletes a single file and its segments + FTS rows. Returns `true` if a row was removed.
    pub fn delete_file(&self, path: &str) -> Result<bool> {
        let removed = {
            let mut conn = self.conn.lock();
            let tx = conn.transaction()?;
            let file_id: Option<i64> = {
                let mut stmt = tx.prepare_cached("SELECT id FROM files WHERE path = ?1")?;
                stmt.query_row(params![path], |r| r.get(0)).optional()?
            };
            if let Some(fid) = file_id {
                {
                    let mut del_fts =
                        tx.prepare_cached("DELETE FROM segments_fts WHERE file_id = ?1")?;
                    del_fts.execute(params![fid])?;
                    let mut del_file = tx.prepare_cached("DELETE FROM files WHERE id = ?1")?;
                    del_file.execute(params![fid])?;
                }
                tx.commit()?;
                true
            } else {
                false
            }
        };
        if removed {
            self.bump_write_gen();
        }
        Ok(removed)
    }

    /// Removes indexed records under any of `roots` whose paths no longer exist on disk.
    pub fn prune_deleted_under(&self, roots: &[String]) -> Result<usize> {
        if roots.is_empty() {
            return Ok(0);
        }
        let count = {
            let mut conn = self.conn.lock();
            let tx = conn.transaction()?;
            let mut candidates: Vec<(i64, String)> = Vec::new();
            {
                let mut stmt = tx.prepare_cached("SELECT id, path FROM files")?;
                let rows =
                    stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
                for row in rows {
                    let (id, path) = row?;
                    if crate::path_is_under_any_folder(&path, roots) && !Path::new(&path).exists() {
                        candidates.push((id, path));
                    }
                }
            }

            let count = candidates.len();
            if count > 0 {
                let mut del_fts =
                    tx.prepare_cached("DELETE FROM segments_fts WHERE file_id = ?1")?;
                let mut del_file = tx.prepare_cached("DELETE FROM files WHERE id = ?1")?;
                for (id, _) in candidates {
                    del_fts.execute(params![id])?;
                    del_file.execute(params![id])?;
                }
            }
            tx.commit()?;
            count
        };
        if count > 0 {
            self.bump_write_gen();
        }
        Ok(count)
    }

    /// Returns all stored segment vectors for a given file path (decoded to `f32`).
    pub fn get_file_vectors(&self, path: &str) -> Result<Vec<Vec<f32>>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT s.vec
             FROM segments s
             JOIN files f ON f.id = s.file_id
             WHERE f.path = ?1 AND s.vec IS NOT NULL AND length(s.vec) > 0
             ORDER BY s.id ASC",
        )?;
        let rows = stmt.query_map(params![path], |r| {
            let blob = r.get_ref(0)?.as_blob()?;
            Ok(decode_vec_f16_to_f32(blob))
        })?;
        let mut vecs = Vec::new();
        for row in rows {
            vecs.push(row?);
        }
        Ok(vecs)
    }

    /// Loads all indexed segment vectors into a contiguous `Vec<f16>` matrix of stride `EMBEDDING_DIM`.
    pub fn load_all_segment_vectors(&self) -> Result<(Vec<f16>, Vec<SegmentMeta>, usize)> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT s.id, s.file_id, f.path, f.filename, f.folder_root, s.modality,
                    s.loc, s.loc_end, s.excerpt, s.ocr_text, s.vec,
                    f.mtime, f.size, f.width, f.height, f.colors_json
             FROM segments s
             JOIN files f ON f.id = s.file_id
             WHERE f.state = 'indexed' AND s.vec IS NOT NULL AND length(s.vec) >= 2
             ORDER BY s.id ASC",
        )?;

        let mut matrix: Vec<f16> = Vec::new();
        let mut metas: Vec<SegmentMeta> = Vec::new();

        let mut rows = stmt.query([])?;
        while let Some(r) = rows.next()? {
            let blob = r.get_ref(10)?.as_blob()?;
            let ocr_text: Option<String> = r.get(9)?;
            let colors_json: Option<String> = r.get(15)?;
            let width: Option<i64> = r.get(13)?;
            let height: Option<i64> = r.get(14)?;
            let meta = SegmentMeta {
                segment_id: r.get(0)?,
                file_id: r.get(1)?,
                path: r.get(2)?,
                filename: r.get(3)?,
                folder_root: r.get(4)?,
                modality: FileModality::from_db_str(&r.get::<_, String>(5)?),
                loc: r.get(6)?,
                loc_end: r.get(7)?,
                excerpt: r.get(8)?,
                has_ocr: ocr_text.as_deref().is_some_and(|s| !s.trim().is_empty()),
                modified_ts: r.get(11)?,
                size_bytes: r.get::<_, i64>(12)?.max(0) as u64,
                width: width.map(|v| v.max(0) as u32),
                height: height.map(|v| v.max(0) as u32),
                dominant_colors: parse_colors(colors_json.as_deref()),
            };
            let count = (blob.len() / 2).min(EMBEDDING_DIM);
            let start = matrix.len();
            matrix.reserve(EMBEDDING_DIM);
            for chunk in blob[..count * 2].chunks_exact(2) {
                matrix.push(f16::from_le_bytes([chunk[0], chunk[1]]));
            }
            if count < EMBEDDING_DIM {
                matrix.resize(start + EMBEDDING_DIM, f16::ZERO);
            }
            metas.push(meta);
        }

        Ok((matrix, metas, EMBEDDING_DIM))
    }

    /// Runs an FTS5 BM25 keyword query over preprocessed filename + body + OCR tokens,
    /// combined with user annotations (`file_annotations_fts`) without ever mutating body tokens.
    pub fn fts_search(&self, fts_query: &str, limit: usize) -> Result<Vec<FtsHit>> {
        if limit == 0 || fts_query.trim().is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT s.id, s.file_id, f.path, f.filename, f.folder_root, s.modality,
                    s.loc, s.loc_end, s.excerpt, s.ocr_text,
                    bm25(segments_fts, 0.0, 0.0, 3.0, 1.5, 2.0) AS rank,
                    f.mtime, f.size, f.width, f.height, f.colors_json
             FROM segments_fts
             JOIN segments s ON s.id = segments_fts.segment_id
             JOIN files f ON f.id = s.file_id
             WHERE segments_fts MATCH ?1 AND f.state = 'indexed'
             ORDER BY rank ASC
             LIMIT ?2",
        )?;

        let rows = stmt.query_map(params![fts_query, limit as i64], |r| {
            let colors_json: Option<String> = r.get(15)?;
            let width: Option<i64> = r.get(13)?;
            let height: Option<i64> = r.get(14)?;
            Ok(FtsHit {
                segment_id: r.get(0)?,
                file_id: r.get(1)?,
                path: r.get(2)?,
                filename: r.get(3)?,
                folder_root: r.get(4)?,
                modality: FileModality::from_db_str(&r.get::<_, String>(5)?),
                loc: r.get(6)?,
                loc_end: r.get(7)?,
                excerpt: r.get(8)?,
                ocr_text: r.get(9)?,
                bm25_score: r.get(10)?,
                modified_ts: r.get(11)?,
                size_bytes: r.get::<_, i64>(12)?.max(0) as u64,
                width: width.map(|v| v.max(0) as u32),
                height: height.map(|v| v.max(0) as u32),
                dominant_colors: parse_colors(colors_json.as_deref()),
            })
        })?;

        let mut hits = Vec::new();
        for row in rows {
            hits.push(row?);
        }

        // Also search dedicated user annotation FTS table (`tags` + `note`).
        // Resolve the first segment per matched file in one grouped join instead of 5 correlated subqueries.
        let mut ann_stmt = conn.prepare_cached(
            "WITH matched AS (
                SELECT f.id AS file_id, f.path, f.filename, f.folder_root, f.modality,
                       f.mtime, f.size, f.width, f.height, f.colors_json,
                       bm25(file_annotations_fts, 0.0, 2.5) AS rank
                FROM file_annotations_fts
                JOIN files f ON f.path = file_annotations_fts.path
                WHERE file_annotations_fts MATCH ?1 AND f.state = 'indexed'
                ORDER BY rank ASC
                LIMIT ?2
            ),
            first_seg AS (
                SELECT s.file_id, MIN(s.id) AS min_id
                FROM segments s
                JOIN matched m ON m.file_id = s.file_id
                GROUP BY s.file_id
            )
            SELECT COALESCE(s.id, 0) AS seg_id,
                   m.file_id, m.path, m.filename, m.folder_root, m.modality,
                   s.loc, s.loc_end,
                   COALESCE(a.note, s.excerpt),
                   s.ocr_text,
                   m.rank,
                   m.mtime, m.size, m.width, m.height, m.colors_json
            FROM matched m
            LEFT JOIN file_annotations a ON a.path = m.path
            LEFT JOIN first_seg fs ON fs.file_id = m.file_id
            LEFT JOIN segments s ON s.id = fs.min_id
            ORDER BY m.rank ASC",
        )?;

        let ann_rows = ann_stmt.query_map(params![fts_query, limit as i64], |r| {
            let colors_json: Option<String> = r.get(15)?;
            let width: Option<i64> = r.get(13)?;
            let height: Option<i64> = r.get(14)?;
            Ok(FtsHit {
                segment_id: r.get(0)?,
                file_id: r.get(1)?,
                path: r.get(2)?,
                filename: r.get(3)?,
                folder_root: r.get(4)?,
                modality: FileModality::from_db_str(&r.get::<_, String>(5)?),
                loc: r.get(6)?,
                loc_end: r.get(7)?,
                excerpt: r.get(8)?,
                ocr_text: r.get(9)?,
                bm25_score: r.get(10)?,
                modified_ts: r.get(11)?,
                size_bytes: r.get::<_, i64>(12)?.max(0) as u64,
                width: width.map(|v| v.max(0) as u32),
                height: height.map(|v| v.max(0) as u32),
                dominant_colors: parse_colors(colors_json.as_deref()),
            })
        })?;
        for row in ann_rows {
            hits.push(row?);
        }

        hits.sort_by(|a, b| a.bm25_score.total_cmp(&b.bm25_score));
        hits.truncate(limit);
        Ok(hits)
    }

    /// Lists all indexed files with their dominant color palettes (used for color-only browsing).
    pub fn list_indexed_files(&self) -> Result<Vec<FileRecord>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT id, path, filename, folder_root, modality, mtime, size,
                    colors_json, width, height
             FROM files
             WHERE state = 'indexed'
             ORDER BY mtime DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            let colors_json: Option<String> = r.get(7)?;
            let width: Option<i64> = r.get(8)?;
            let height: Option<i64> = r.get(9)?;
            Ok(FileRecord {
                id: r.get(0)?,
                path: r.get(1)?,
                filename: r.get(2)?,
                folder_root: r.get(3)?,
                modality: FileModality::from_db_str(&r.get::<_, String>(4)?),
                mtime: r.get(5)?,
                size: r.get::<_, i64>(6)?.max(0) as u64,
                dominant_colors: parse_colors(colors_json.as_deref()),
                width: width.map(|v| v.max(0) as u32),
                height: height.map(|v| v.max(0) as u32),
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Wipes all indexed files, segments, and FTS5 entries while preserving user annotations.
    pub fn clear_all(&self) -> Result<()> {
        {
            let mut conn = self.conn.lock();
            let tx = conn.transaction()?;
            tx.execute("DELETE FROM segments_fts", [])?;
            tx.execute("DELETE FROM segments", [])?;
            tx.execute("DELETE FROM files", [])?;
            tx.commit()?;
        }
        self.bump_write_gen();
        Ok(())
    }

    /// Loads all persisted file annotations keyed by absolute file path.
    pub fn load_annotations_map(&self) -> Result<HashMap<String, FileAnnotation>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT path, tags_json, note, starred, updated_at FROM file_annotations",
        )?;
        let rows = stmt.query_map([], |r| {
            let path: String = r.get(0)?;
            let tags_json: String = r.get(1)?;
            let note: Option<String> = r.get(2)?;
            let starred: i64 = r.get(3)?;
            let updated_at: i64 = r.get(4)?;
            Ok(FileAnnotation {
                path,
                tags: parse_tags_json(&tags_json),
                note,
                starred: starred != 0,
                updated_at,
            })
        })?;
        let mut map = HashMap::new();
        for row in rows {
            let ann = row?;
            map.insert(ann.path.clone(), ann);
        }
        Ok(map)
    }

    /// Fetches a single file's user annotation if present.
    pub fn get_annotation(&self, path: &str) -> Result<Option<FileAnnotation>> {
        let conn = self.conn.lock();
        conn.query_row(
            "SELECT path, tags_json, note, starred, updated_at FROM file_annotations WHERE path = ?1",
            params![path],
            |r| {
                let tags_json: String = r.get(1)?;
                Ok(FileAnnotation {
                    path: r.get(0)?,
                    tags: parse_tags_json(&tags_json),
                    note: r.get(2)?,
                    starred: r.get::<_, i64>(3)? != 0,
                    updated_at: r.get(4)?,
                })
            },
        )
        .optional()
        .map_err(Into::into)
    }

    /// Creates or updates user tags, note, and star status for `path`, and immediately syncs
    /// its FTS5 tokens so custom domain words (e.g. 掐丝珐琅, 烧蓝, SKU) are searchable at once.
    pub fn set_file_annotation(
        &self,
        path: &str,
        tags: Vec<String>,
        note: Option<String>,
        starred: bool,
    ) -> Result<FileAnnotation> {
        let clean_tags = normalize_tags(tags);
        let clean_note = note
            .map(|n| n.trim().to_string())
            .filter(|n| !n.is_empty());
        let now = now_unix_secs();

        {
            let mut conn = self.conn.lock();
            let tx = conn.transaction()?;

            if clean_tags.is_empty() && clean_note.is_none() && !starred {
                tx.execute("DELETE FROM file_annotations WHERE path = ?1", params![path])?;
            } else {
                let tags_json = serde_json::to_string(&clean_tags)?;
                tx.execute(
                    "INSERT INTO file_annotations (path, tags_json, note, starred, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(path) DO UPDATE SET
                        tags_json = excluded.tags_json,
                        note = excluded.note,
                        starred = excluded.starred,
                        updated_at = excluded.updated_at",
                    params![path, tags_json, clean_note, i64::from(starred), now],
                )?;
            }

            // Sync dedicated annotation FTS table (never overwrites document body in segments_fts!).
            sync_annotation_fts_only_tx(&tx, path, &clean_tags, clean_note.as_deref())?;
            tx.commit()?;
        }
        self.bump_write_gen();

        Ok(FileAnnotation {
            path: path.to_string(),
            tags: clean_tags,
            note: clean_note,
            starred,
            updated_at: now,
        })
    }

    /// Adds a single normalized tag to multiple file paths at once, syncing FTS5 immediately.
    pub fn batch_add_tag(&self, paths: &[String], tag: &str) -> Result<usize> {
        let clean = tag.trim().trim_start_matches('#').trim().to_string();
        if clean.is_empty() || paths.is_empty() {
            return Ok(0);
        }
        let now = now_unix_secs();
        let updated = {
            let mut conn = self.conn.lock();
            let tx = conn.transaction()?;
            let mut updated = 0usize;

            for path in paths {
                let p = path.trim();
                if p.is_empty() {
                    continue;
                }
                let existing: Option<(String, Option<String>, i64)> = {
                    let mut stmt = tx.prepare_cached(
                        "SELECT tags_json, note, starred FROM file_annotations WHERE path = ?1",
                    )?;
                    stmt.query_row(params![p], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                        .optional()?
                };

                let (mut tags, note, starred) = match existing {
                    Some((tj, n, s)) => (parse_tags_json(&tj), n, s != 0),
                    None => (Vec::new(), None, false),
                };
                if !tags.iter().any(|t| t.eq_ignore_ascii_case(&clean)) {
                    tags.push(clean.clone());
                    let tags_json = serde_json::to_string(&tags)?;
                    let mut upsert = tx.prepare_cached(
                        "INSERT INTO file_annotations (path, tags_json, note, starred, updated_at)
                         VALUES (?1, ?2, ?3, ?4, ?5)
                         ON CONFLICT(path) DO UPDATE SET
                            tags_json = excluded.tags_json,
                            updated_at = excluded.updated_at",
                    )?;
                    upsert.execute(params![p, tags_json, note, i64::from(starred), now])?;
                    sync_annotation_fts_only_tx(&tx, p, &tags, note.as_deref())?;
                    updated += 1;
                }
            }

            tx.commit()?;
            updated
        };
        if updated > 0 {
            self.bump_write_gen();
        }
        Ok(updated)
    }

    /// Lists all tags currently attached to indexed files, sorted by frequency descending.
    pub fn list_all_tags(&self) -> Result<Vec<TagCount>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT a.tags_json
             FROM file_annotations a
             JOIN files f ON f.path = a.path
             WHERE f.state = 'indexed'",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut counts: HashMap<String, usize> = HashMap::new();
        for row in rows {
            for tag in parse_tags_json(&row?) {
                *counts.entry(tag).or_insert(0) += 1;
            }
        }
        let mut out: Vec<TagCount> = counts
            .into_iter()
            .map(|(tag, count)| TagCount { tag, count })
            .collect();
        out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.tag.cmp(&b.tag)));
        Ok(out)
    }

    /// Counts how many currently indexed files are starred.
    pub fn starred_count(&self) -> Result<usize> {
        let conn = self.conn.lock();
        let count: i64 = conn.query_row(
            "SELECT COUNT(*)
             FROM file_annotations a
             JOIN files f ON f.path = a.path
             WHERE f.state = 'indexed' AND a.starred != 0",
            [],
            |r| r.get(0),
        )?;
        Ok(count.max(0) as usize)
    }

    /// Returns global index statistics.
    pub fn stats(&self) -> Result<IndexStats> {
        let conn = self.conn.lock();
        let (total_files, indexed_files, pending_files, failed_files): (i64, i64, i64, i64) = conn
            .query_row(
                "SELECT
                    COUNT(*),
                    COALESCE(SUM(CASE WHEN state = 'indexed' THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END), 0)
                 FROM files",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )?;
        let vector_count: i64 = conn.query_row(
            "SELECT COUNT(*) FROM segments WHERE vec IS NOT NULL AND length(vec) >= 2",
            [],
            |r| r.get(0),
        )?;

        let db_size_bytes = self
            .db_path
            .as_ref()
            .map(|p| {
                let main = std::fs::metadata(p).map(|m| m.len()).unwrap_or(0);
                let wal_path = format!("{}-wal", p.display());
                let wal = std::fs::metadata(wal_path).map(|m| m.len()).unwrap_or(0);
                main + wal
            })
            .unwrap_or(0);

        Ok(IndexStats {
            total_files: total_files.max(0) as usize,
            indexed_files: indexed_files.max(0) as usize,
            pending_files: pending_files.max(0) as usize,
            failed_files: failed_files.max(0) as usize,
            vector_count: vector_count.max(0) as usize,
            db_size_bytes,
        })
    }

    /// Returns per-folder indexing progress summaries ordered by path.
    pub fn folder_summaries(&self) -> Result<Vec<FolderIndexSummary>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT folder_root,
                    COUNT(*),
                    COALESCE(SUM(CASE WHEN state = 'indexed' THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END), 0),
                    COALESCE(SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END), 0)
             FROM files
             GROUP BY folder_root
             ORDER BY folder_root ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(FolderIndexSummary {
                path: r.get(0)?,
                total_files: r.get::<_, i64>(1)?.max(0) as usize,
                indexed_files: r.get::<_, i64>(2)?.max(0) as usize,
                pending_files: r.get::<_, i64>(3)?.max(0) as usize,
                failed_files: r.get::<_, i64>(4)?.max(0) as usize,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Lists all indexed files enriched with their first segment excerpt/OCR preview.
    pub fn list_indexed_file_summaries(&self) -> Result<Vec<IndexedFileSummary>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached(
            "WITH best_seg AS (
                 SELECT file_id,
                        COALESCE(
                            MIN(CASE
                                WHEN NULLIF(TRIM(excerpt), '') IS NOT NULL
                                  OR NULLIF(TRIM(ocr_text), '') IS NOT NULL THEN id
                            END),
                            MIN(id)
                        ) AS seg_id
                 FROM segments
                 GROUP BY file_id
             )
             SELECT f.id, f.path, f.filename, f.folder_root, f.modality, f.mtime, f.size,
                    f.colors_json, f.width, f.height,
                    COALESCE(NULLIF(TRIM(s.excerpt), ''), NULLIF(TRIM(s.ocr_text), '')),
                    s.loc, s.loc_end
             FROM files f
             LEFT JOIN best_seg bs ON bs.file_id = f.id
             LEFT JOIN segments s ON s.id = bs.seg_id
             WHERE f.state = 'indexed'
             ORDER BY f.mtime DESC, f.path ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let colors_json: Option<String> = r.get(7)?;
            let width: Option<i64> = r.get(8)?;
            let height: Option<i64> = r.get(9)?;
            Ok(IndexedFileSummary {
                id: r.get(0)?,
                path: r.get(1)?,
                filename: r.get(2)?,
                folder_root: r.get(3)?,
                modality: FileModality::from_db_str(&r.get::<_, String>(4)?),
                mtime: r.get(5)?,
                size: r.get::<_, i64>(6)?.max(0) as u64,
                dominant_colors: parse_colors(colors_json.as_deref()),
                width: width.map(|v| v.max(0) as u32),
                height: height.map(|v| v.max(0) as u32),
                excerpt: r.get(10)?,
                loc: r.get(11)?,
                loc_end: r.get(12)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Loads one primary embedding vector per indexed file (preferring image segments, then earliest segment).
    pub fn load_primary_file_vectors(&self) -> Result<Vec<PrimaryFileVector>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached(
            "WITH best_vec AS (
                 SELECT file_id,
                        COALESCE(
                            MIN(CASE WHEN segment_kind = 'image' THEN id END),
                            MIN(id)
                        ) AS seg_id
                 FROM segments
                 WHERE vec IS NOT NULL AND length(vec) >= 2
                 GROUP BY file_id
             )
             SELECT f.id, f.path, f.filename, f.folder_root, f.modality, f.mtime, f.size,
                    f.colors_json, f.width, f.height,
                    COALESCE(NULLIF(TRIM(s.excerpt), ''), NULLIF(TRIM(s.ocr_text), '')),
                    s.loc, s.loc_end, s.vec
             FROM files f
             JOIN best_vec bv ON bv.file_id = f.id
             JOIN segments s ON s.id = bv.seg_id
             WHERE f.state = 'indexed'
             ORDER BY f.mtime DESC, f.path ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let colors_json: Option<String> = r.get(7)?;
            let width: Option<i64> = r.get(8)?;
            let height: Option<i64> = r.get(9)?;
            let blob = r.get_ref(13)?.as_blob()?;
            Ok(PrimaryFileVector {
                id: r.get(0)?,
                path: r.get(1)?,
                filename: r.get(2)?,
                folder_root: r.get(3)?,
                modality: FileModality::from_db_str(&r.get::<_, String>(4)?),
                mtime: r.get(5)?,
                size: r.get::<_, i64>(6)?.max(0) as u64,
                dominant_colors: parse_colors(colors_json.as_deref()),
                width: width.map(|v| v.max(0) as u32),
                height: height.map(|v| v.max(0) as u32),
                excerpt: r.get(10)?,
                loc: r.get(11)?,
                loc_end: r.get(12)?,
                vec: decode_vec_f16_to_f32(blob),
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Returns the most recent failed files with their error details.
    pub fn list_recent_failures(&self, limit: usize) -> Result<Vec<FailedFileItem>> {
        if limit == 0 {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT path, filename, modality, COALESCE(error_detail, ''), updated_at
             FROM files
             WHERE state = 'failed'
             ORDER BY updated_at DESC, id DESC
             LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64], |r| {
            Ok(FailedFileItem {
                path: r.get(0)?,
                filename: r.get(1)?,
                modality: FileModality::from_db_str(&r.get::<_, String>(2)?),
                error: r.get(3)?,
                updated_at: r.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Resets all failed file rows back to `pending` so they will be retried on the next index pass.
    pub fn reset_failed_files(&self) -> Result<usize> {
        let now = now_unix_secs();
        let updated = {
            let conn = self.conn.lock();
            let mut stmt = conn.prepare_cached(
                "UPDATE files
                 SET state = 'pending', error_detail = NULL, updated_at = ?1
                 WHERE state = 'failed'",
            )?;
            stmt.execute(params![now])?
        };
        if updated > 0 {
            self.bump_write_gen();
        }
        Ok(updated)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cjk::build_fts_query;

    #[test]
    fn fts5_cjk_sku_and_ocr_search_works() {
        let store = IndexStore::open_in_memory().unwrap();
        let mut vec = vec![0.0f32; EMBEDDING_DIM];
        vec[0] = 1.0;

        store
            .upsert_file_with_segments(
                &FileUpsert {
                    path: "/tmp/enamel/EN-204.jpg".to_string(),
                    filename: "EN-204.jpg".to_string(),
                    folder_root: "/tmp/enamel".to_string(),
                    modality: FileModality::Image,
                    mtime: 100,
                    size: 4096,
                    content_hash: Some("abc".to_string()),
                    dominant_colors: Vec::new(),
                    width: Some(800),
                    height: Some(800),
                },
                &[SegmentInput {
                    segment_kind: "image".to_string(),
                    modality: FileModality::Image,
                    loc: None,
                    loc_end: None,
                    excerpt: Some("蓝绿渐变蝴蝶珐琅耳钉".to_string()),
                    body_text: Some("蓝绿渐变蝴蝶珐琅耳钉".to_string()),
                    ocr_text: Some("款号 EN-204 报价 128元".to_string()),
                    vec: Some(vec),
                }],
            )
            .unwrap();

        assert!(!store.needs_reindex("/tmp/enamel/EN-204.jpg", 100, 4096).unwrap());
        assert!(store.needs_reindex("/tmp/enamel/EN-204.jpg", 101, 4096).unwrap());

        let q1 = build_fts_query("珐琅耳钉").unwrap();
        let h1 = store.fts_search(&q1, 10).unwrap();
        assert_eq!(h1.len(), 1);
        assert_eq!(h1[0].filename, "EN-204.jpg");

        let q2 = build_fts_query("EN-204").unwrap();
        let h2 = store.fts_search(&q2, 10).unwrap();
        assert_eq!(h2.len(), 1);

        let q3 = build_fts_query("蝶").unwrap();
        let h3 = store.fts_search(&q3, 10).unwrap();
        assert_eq!(h3.len(), 1);

        let stats = store.stats().unwrap();
        assert_eq!(stats.indexed_files, 1);
        assert_eq!(stats.vector_count, 1);

        let summaries = store.folder_summaries().unwrap();
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].indexed_files, 1);

        store.clear_all().unwrap();
        assert_eq!(store.stats().unwrap().total_files, 0);
        assert!(store.fts_search(&q1, 10).unwrap().is_empty());
    }

    #[test]
    fn prune_deleted_under_removes_missing_files_only_in_root() {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("keep.txt");
        std::fs::write(&existing, "hello").unwrap();
        let missing = dir.path().join("gone.txt");

        let store = IndexStore::open(dir.path().join("index.sqlite")).unwrap();
        for (p, root) in [
            (existing.to_string_lossy().to_string(), dir.path().to_string_lossy().to_string()),
            (missing.to_string_lossy().to_string(), dir.path().to_string_lossy().to_string()),
            ("/other/root/missing.txt".to_string(), "/other/root".to_string()),
        ] {
            store
                .upsert_file_with_segments(
                    &FileUpsert {
                        path: p.clone(),
                        filename: "f.txt".to_string(),
                        folder_root: root,
                        modality: FileModality::Document,
                        mtime: 1,
                        size: 5,
                        content_hash: None,
                        dominant_colors: Vec::new(),
                        width: None,
                        height: None,
                    },
                    &[SegmentInput {
                        segment_kind: "text".to_string(),
                        modality: FileModality::Document,
                        loc: Some(0.0),
                        loc_end: None,
                        excerpt: Some("hello".to_string()),
                        body_text: None,
                        ocr_text: None,
                        vec: None,
                    }],
                )
                .unwrap();
        }

        let pruned = store
            .prune_deleted_under(&[dir.path().to_string_lossy().to_string()])
            .unwrap();
        assert_eq!(pruned, 1);
        assert_eq!(store.stats().unwrap().total_files, 2);
        assert!(store.stats().unwrap().db_size_bytes > 0);
    }

    #[test]
    fn annotation_preserves_full_document_body_beyond_excerpt_in_fts() {
        let store = IndexStore::open_in_memory().unwrap();
        let padding = "合同通用条款内容补充说明".repeat(40);
        let full_body = format!("首页摘要内容 {padding} 尾页机密编号 SECRET-9981 蓝釉景泰蓝协议");
        let short_excerpt = "首页摘要内容".to_string();

        store
            .upsert_file_with_segments(
                &FileUpsert {
                    path: "/docs/contract.docx".to_string(),
                    filename: "contract.docx".to_string(),
                    folder_root: "/docs".to_string(),
                    modality: FileModality::Document,
                    mtime: 200,
                    size: 12_000,
                    content_hash: None,
                    dominant_colors: Vec::new(),
                    width: None,
                    height: None,
                },
                &[SegmentInput {
                    segment_kind: "text".to_string(),
                    modality: FileModality::Document,
                    loc: Some(0.0),
                    loc_end: None,
                    excerpt: Some(short_excerpt),
                    body_text: Some(full_body),
                    ocr_text: None,
                    vec: None,
                }],
            )
            .unwrap();

        // Adding tags/notes MUST NOT overwrite segments_fts.body_tok with short excerpt.
        store
            .set_file_annotation(
                "/docs/contract.docx",
                vec!["重要客户".to_string()],
                Some("季度复购".to_string()),
                true,
            )
            .unwrap();

        let body_q = build_fts_query("SECRET-9981").unwrap();
        let body_hits = store.fts_search(&body_q, 10).unwrap();
        assert_eq!(body_hits.len(), 1);
        assert_eq!(body_hits[0].path, "/docs/contract.docx");

        let tag_q = build_fts_query("重要客户").unwrap();
        let tag_hits = store.fts_search(&tag_q, 10).unwrap();
        assert_eq!(tag_hits.len(), 1);
        assert_eq!(tag_hits[0].path, "/docs/contract.docx");
    }

    #[test]
    fn failed_file_with_unchanged_mtime_does_not_trigger_needs_reindex_until_reset() {
        let store = IndexStore::open_in_memory().unwrap();
        let path = "/enamel/corrupt.webp";

        assert!(store.needs_reindex(path, 1000, 512).unwrap());
        store
            .mark_file_failed(path, "/enamel", FileModality::Image, 1000, 512, "decode error")
            .unwrap();

        // Same (mtime, size) must NOT spin auto-watch / incremental indexing.
        assert!(!store.needs_reindex(path, 1000, 512).unwrap());
        // Modified file DOES reindex.
        assert!(store.needs_reindex(path, 1001, 512).unwrap());
        assert!(store.needs_reindex(path, 1000, 513).unwrap());
        // Explicit retry via reset_failed_files re-queues unchanged failed file.
        assert_eq!(store.reset_failed_files().unwrap(), 1);
        assert!(store.needs_reindex(path, 1000, 512).unwrap());
    }
}
