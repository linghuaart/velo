use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use half::f16;
use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension, params};

use crate::EMBEDDING_DIM;
use crate::cjk::tokenize_for_fts;
use crate::types::{
    DominantColor, FailedFileItem, FileModality, FolderIndexSummary, IndexStats,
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

fn path_is_under_root(path: &str, root: &str) -> bool {
    let norm_root = root.trim_end_matches('/');
    if norm_root.is_empty() {
        return false;
    }
    path == norm_root
        || (path.starts_with(norm_root) && path.as_bytes().get(norm_root.len()) == Some(&b'/'))
}

/// Thread-safe single-file SQLite + FTS5 + fp16 vector index.
pub struct IndexStore {
    conn: Mutex<Connection>,
    db_path: Option<PathBuf>,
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
        };
        store.init_pragmas_and_schema(false)?;
        Ok(store)
    }

    pub fn db_path(&self) -> Option<&Path> {
        self.db_path.as_deref()
    }

    fn init_pragmas_and_schema(&self, enable_wal: bool) -> Result<()> {
        let conn = self.conn.lock();
        if enable_wal {
            conn.pragma_update(None, "journal_mode", "WAL")?;
            conn.pragma_update(None, "synchronous", "NORMAL")?;
            conn.pragma_update(None, "mmap_size", 268_435_456_i64)?;
        }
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

            CREATE VIRTUAL TABLE IF NOT EXISTS segments_fts USING fts5(
                segment_id UNINDEXED,
                file_id UNINDEXED,
                filename_tok,
                body_tok,
                ocr_tok,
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
        Ok(())
    }

    /// Returns `true` if `path` is missing from the index, failed/pending, or its `mtime`/`size` changed.
    pub fn needs_reindex(&self, path: &str, mtime: i64, size: u64) -> Result<bool> {
        let conn = self.conn.lock();
        let row: Option<(i64, i64, String)> = conn
            .query_row(
                "SELECT mtime, size, state FROM files WHERE path = ?1",
                params![path],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?;
        match row {
            Some((old_mtime, old_size, state)) => {
                Ok(state != "indexed" || old_mtime != mtime || old_size != size as i64)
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
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let now = now_unix_secs();
        let colors_json = if file.dominant_colors.is_empty() {
            None
        } else {
            Some(serde_json::to_string(&file.dominant_colors)?)
        };

        tx.execute(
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
            ",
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
        )?;

        let file_id: i64 = tx.query_row(
            "SELECT id FROM files WHERE path = ?1",
            params![file.path],
            |r| r.get(0),
        )?;

        tx.execute("DELETE FROM segments_fts WHERE file_id = ?1", params![file_id])?;
        tx.execute("DELETE FROM segments WHERE file_id = ?1", params![file_id])?;

        let filename_tok = tokenize_for_fts(&file.filename);
        {
            let mut seg_stmt = tx.prepare(
                "INSERT INTO segments (
                    file_id, segment_kind, modality, loc, loc_end, excerpt, ocr_text, vec
                ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )?;
            let mut fts_stmt = tx.prepare(
                "INSERT INTO segments_fts (
                    segment_id, file_id, filename_tok, body_tok, ocr_tok
                ) VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;

            for seg in segments {
                let vec_blob = seg.vec.as_deref().map(encode_vec_f16);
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
                let ocr_tok = seg.ocr_text.as_deref().map(tokenize_for_fts).unwrap_or_default();

                fts_stmt.execute(params![seg_id, file_id, filename_tok, body_tok, ocr_tok])?;
            }
        }

        tx.commit()?;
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
        let conn = self.conn.lock();
        conn.execute(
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
            params![
                path,
                filename,
                folder_root,
                modality.as_str(),
                mtime,
                size as i64,
                error_detail,
                now
            ],
        )?;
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
        let conn = self.conn.lock();
        conn.execute(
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
            params![path, filename, folder_root, modality.as_str(), mtime, size as i64, now],
        )?;
        Ok(())
    }

    /// Deletes a single file and its segments + FTS rows. Returns `true` if a row was removed.
    pub fn delete_file(&self, path: &str) -> Result<bool> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let file_id: Option<i64> = tx
            .query_row("SELECT id FROM files WHERE path = ?1", params![path], |r| r.get(0))
            .optional()?;
        if let Some(fid) = file_id {
            tx.execute("DELETE FROM segments_fts WHERE file_id = ?1", params![fid])?;
            tx.execute("DELETE FROM files WHERE id = ?1", params![fid])?;
            tx.commit()?;
            Ok(true)
        } else {
            Ok(false)
        }
    }

    /// Removes indexed records under any of `roots` whose paths no longer exist on disk.
    pub fn prune_deleted_under(&self, roots: &[String]) -> Result<usize> {
        if roots.is_empty() {
            return Ok(0);
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        let mut candidates: Vec<(i64, String)> = Vec::new();
        {
            let mut stmt = tx.prepare("SELECT id, path FROM files")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
            for row in rows {
                let (id, path) = row?;
                if roots.iter().any(|root| path_is_under_root(&path, root))
                    && !Path::new(&path).exists()
                {
                    candidates.push((id, path));
                }
            }
        }

        let count = candidates.len();
        if count > 0 {
            let mut del_fts = tx.prepare("DELETE FROM segments_fts WHERE file_id = ?1")?;
            let mut del_file = tx.prepare("DELETE FROM files WHERE id = ?1")?;
            for (id, _) in candidates {
                del_fts.execute(params![id])?;
                del_file.execute(params![id])?;
            }
        }
        tx.commit()?;
        Ok(count)
    }

    /// Returns all stored segment vectors for a given file path (decoded to `f32`).
    pub fn get_file_vectors(&self, path: &str) -> Result<Vec<Vec<f32>>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT s.vec
             FROM segments s
             JOIN files f ON f.id = s.file_id
             WHERE f.path = ?1 AND s.vec IS NOT NULL AND length(s.vec) > 0
             ORDER BY s.id ASC",
        )?;
        let rows = stmt.query_map(params![path], |r| r.get::<_, Vec<u8>>(0))?;
        let mut vecs = Vec::new();
        for row in rows {
            vecs.push(decode_vec_f16_to_f32(&row?));
        }
        Ok(vecs)
    }

    /// Loads all indexed segment vectors into a contiguous `Vec<f16>` matrix of stride `EMBEDDING_DIM`.
    pub fn load_all_segment_vectors(&self) -> Result<(Vec<f16>, Vec<SegmentMeta>, usize)> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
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

        let rows = stmt.query_map([], |r| {
            let blob: Vec<u8> = r.get(10)?;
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
            Ok((blob, meta))
        })?;

        for row in rows {
            let (blob, meta) = row?;
            let decoded = decode_vec_f16(&blob);
            if decoded.len() == EMBEDDING_DIM {
                matrix.extend_from_slice(&decoded);
            } else {
                // Normalize shorter/longer vectors cleanly into fixed row stride.
                let mut padded = vec![f16::ZERO; EMBEDDING_DIM];
                let copy_len = decoded.len().min(EMBEDDING_DIM);
                padded[..copy_len].copy_from_slice(&decoded[..copy_len]);
                matrix.extend_from_slice(&padded);
            }
            metas.push(meta);
        }

        Ok((matrix, metas, EMBEDDING_DIM))
    }

    /// Runs an FTS5 BM25 keyword query over preprocessed filename + body + OCR tokens.
    pub fn fts_search(&self, fts_query: &str, limit: usize) -> Result<Vec<FtsHit>> {
        if limit == 0 || fts_query.trim().is_empty() {
            return Ok(Vec::new());
        }
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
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
        Ok(hits)
    }

    /// Lists all indexed files with their dominant color palettes (used for color-only browsing).
    pub fn list_indexed_files(&self) -> Result<Vec<FileRecord>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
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

    /// Wipes all indexed files, segments, and FTS5 entries while keeping schema intact.
    pub fn clear_all(&self) -> Result<()> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM segments_fts", [])?;
        tx.execute("DELETE FROM segments", [])?;
        tx.execute("DELETE FROM files", [])?;
        tx.commit()?;
        Ok(())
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
        let mut stmt = conn.prepare(
            "SELECT f.id, f.path, f.filename, f.folder_root, f.modality, f.mtime, f.size,
                    f.colors_json, f.width, f.height,
                    COALESCE(NULLIF(TRIM(s.excerpt), ''), NULLIF(TRIM(s.ocr_text), '')),
                    s.loc, s.loc_end
             FROM files f
             LEFT JOIN segments s ON s.id = (
                 SELECT s2.id FROM segments s2
                 WHERE s2.file_id = f.id
                 ORDER BY
                     CASE
                         WHEN NULLIF(TRIM(s2.excerpt), '') IS NOT NULL
                           OR NULLIF(TRIM(s2.ocr_text), '') IS NOT NULL THEN 0
                         ELSE 1
                     END ASC,
                     s2.id ASC
                 LIMIT 1
             )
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
        let mut stmt = conn.prepare(
            "SELECT f.id, f.path, f.filename, f.folder_root, f.modality, f.mtime, f.size,
                    f.colors_json, f.width, f.height,
                    COALESCE(NULLIF(TRIM(s.excerpt), ''), NULLIF(TRIM(s.ocr_text), '')),
                    s.loc, s.loc_end, s.vec
             FROM files f
             JOIN segments s ON s.id = (
                 SELECT s2.id FROM segments s2
                 WHERE s2.file_id = f.id
                   AND s2.vec IS NOT NULL
                   AND length(s2.vec) >= 2
                 ORDER BY
                     CASE WHEN s2.segment_kind = 'image' THEN 0 ELSE 1 END ASC,
                     s2.id ASC
                 LIMIT 1
             )
             WHERE f.state = 'indexed'
             ORDER BY f.mtime DESC, f.path ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let colors_json: Option<String> = r.get(7)?;
            let width: Option<i64> = r.get(8)?;
            let height: Option<i64> = r.get(9)?;
            let blob: Vec<u8> = r.get(13)?;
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
                vec: decode_vec_f16_to_f32(&blob),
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
        let mut stmt = conn.prepare(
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
        let conn = self.conn.lock();
        let updated = conn.execute(
            "UPDATE files
             SET state = 'pending', error_detail = NULL, updated_at = ?1
             WHERE state = 'failed'",
            params![now],
        )?;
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
}
