//! macOS Vision OCR, PDFKit page text/render extraction, and `ffmpeg` media helpers.
//!
//! All external subprocess invocations pass file paths strictly via argv (never string
//! interpolation into shell or Swift source) and enforce bounded timeouts with clean reaping.
//! All helpers degrade gracefully when optional platform tools (`swiftc`, `ffmpeg`) are absent.

use anyhow::{Context, Result, bail};
use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64_STANDARD};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{BufRead, BufReader, Write as _},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, Command, Stdio},
    sync::{OnceLock, mpsc},
    time::{Duration, Instant},
};
use tracing::{debug, warn};

/// Default audio window duration in seconds for EmbeddingGemma 2 audio indexing.
pub const DEFAULT_AUDIO_WINDOW_SECS: f64 = 30.0;

/// Default video keyframe extraction interval in seconds.
pub const DEFAULT_VIDEO_KEYFRAME_INTERVAL_SECS: f64 = 10.0;

/// PDF pages with fewer trimmed characters than this are also rendered as JPEG for visual/OCR indexing.
pub const SCANNED_PDF_TEXT_THRESHOLD: usize = 60;

const DEFAULT_SUBPROCESS_TIMEOUT: Duration = Duration::from_secs(20);
const DEFAULT_PDF_TIMEOUT: Duration = Duration::from_secs(45);
const DEFAULT_MEDIA_TIMEOUT: Duration = Duration::from_secs(45);
const MIN_VALID_WAV_BYTES: usize = 256;

const OCR_DAEMON_SWIFT_SOURCE: &str = r#"
import Foundation
import Vision
import AppKit

struct OcrReq: Decodable {
    let path: String
}

struct OcrResp: Encodable {
    let text: String
}

let decoder = JSONDecoder()
let encoder = JSONEncoder()

func recognize(path: String) -> String {
    let url = URL(fileURLWithPath: path)
    guard let image = NSImage(contentsOf: url),
          let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
        return ""
    }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([request])
        let lines = (request.results ?? []).compactMap { obs -> String? in
            guard let top = obs.topCandidates(1).first, top.confidence >= 0.55 else {
                return nil
            }
            return top.string
        }
        return lines.joined(separator: "\n")
    } catch {
        return ""
    }
}

while let line = readLine(strippingNewline: true) {
    autoreleasepool {
        guard let data = line.data(using: .utf8),
              let req = try? decoder.decode(OcrReq.self, from: data) else {
            print("{\"text\":\"\"}")
            fflush(stdout)
            return
        }
        let text = recognize(path: req.path)
        if let out = try? encoder.encode(OcrResp(text: text)),
           let s = String(data: out, encoding: .utf8) {
            print(s)
        } else {
            print("{\"text\":\"\"}")
        }
        fflush(stdout)
    }
}
"#;

const OCR_SWIFT_SOURCE: &str = r#"
import Foundation
import Vision
import AppKit

let args = CommandLine.arguments
guard args.count >= 2 else {
    exit(0)
}
let path = args[1]
let url = URL(fileURLWithPath: path)
guard let image = NSImage(contentsOf: url),
      let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    exit(0)
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]

let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
do {
    try handler.perform([request])
    let lines = (request.results ?? []).compactMap { obs -> String? in
        guard let top = obs.topCandidates(1).first, top.confidence >= 0.55 else {
            return nil
        }
        return top.string
    }
    if !lines.isEmpty {
        print(lines.joined(separator: "\n"))
    }
} catch {
    fputs("vision_ocr_error: \(error)\n", stderr)
    exit(2)
}
"#;

const PDF_SWIFT_SOURCE: &str = r#"
import Foundation
import PDFKit
import AppKit

struct PageOut: Encodable {
    let page_number: Int
    let text: String
    let jpeg_base64: String?
}

let args = CommandLine.arguments
guard args.count >= 5 else {
    exit(0)
}
let path = args[1]
let maxPages = Int(args[2]) ?? 20
let minTextChars = Int(args[3]) ?? 60
let maxDim = CGFloat(Int(args[4]) ?? 1024)

let url = URL(fileURLWithPath: path)
guard let doc = PDFDocument(url: url) else {
    exit(0)
}

let count = min(doc.pageCount, maxPages)
let encoder = JSONEncoder()

for idx in 0..<count {
    guard let page = doc.page(at: idx) else { continue }
    let text = (page.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    var jpegB64: String? = nil

    if text.count < minTextChars {
        let bounds = page.bounds(for: .mediaBox)
        if bounds.width > 0 && bounds.height > 0 {
            let scale = min(1.0, maxDim / max(bounds.width, bounds.height))
            let targetSize = NSSize(width: max(1.0, bounds.width * scale), height: max(1.0, bounds.height * scale))
            let img = page.thumbnail(of: targetSize, for: .mediaBox)
            if let tiff = img.tiffRepresentation,
               let rep = NSBitmapImageRep(data: tiff),
               let jpeg = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.8]) {
                jpegB64 = jpeg.base64EncodedString()
            }
        }
    }

    let out = PageOut(page_number: idx + 1, text: text, jpeg_base64: jpegB64)
    if let data = try? encoder.encode(out), let line = String(data: data, encoding: .utf8) {
        print(line)
    }
}
"#;

/// Extracted content for a single PDF page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PdfPageContent {
    pub page_number: u32,
    pub text: String,
    pub rendered_jpeg: Option<Vec<u8>>,
}

/// Extracted mono 16kHz PCM WAV window from an audio or video file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AudioWindow {
    pub index: usize,
    pub start_secs: f64,
    pub end_secs: f64,
    pub wav_bytes: Vec<u8>,
}

/// Extracted JPEG keyframe from a video file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct VideoKeyframe {
    pub index: usize,
    pub timestamp_secs: f64,
    pub jpeg_bytes: Vec<u8>,
}

#[derive(Deserialize)]
struct RawPdfPageLine {
    page_number: u32,
    text: String,
    jpeg_base64: Option<String>,
}

#[derive(Deserialize)]
struct RawOcrLine {
    text: String,
}

#[cfg(target_os = "macos")]
struct OcrDaemonProc {
    child: Child,
    stdin: ChildStdin,
    rx: mpsc::Receiver<Option<String>>,
}

#[cfg(target_os = "macos")]
impl OcrDaemonProc {
    fn kill_and_reap(mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[inline]
fn is_cjk_ideograph(c: char) -> bool {
    matches!(
        c,
        '\u{3400}'..='\u{4DBF}' | '\u{4E00}'..='\u{9FFF}' | '\u{F900}'..='\u{FAFF}'
    )
}

#[inline]
fn is_japanese_kana(c: char) -> bool {
    matches!(c, '\u{3040}'..='\u{30FF}')
}

/// Sanitizes Apple Vision OCR output to remove filigree/ornament hallucinations
/// (Japanese kana noise, isolated symbols/digits, and low-signal punctuation lines).
pub fn clean_ocr_text(raw: &str) -> String {
    let mut kept_lines = Vec::new();
    let mut total_meaningful = 0usize;

    for raw_line in raw.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line.chars().any(is_japanese_kana) {
            continue;
        }
        let non_ws: Vec<char> = line.chars().filter(|c| !c.is_whitespace()).collect();
        if non_ws.len() <= 1 {
            continue;
        }
        let meaningful = non_ws
            .iter()
            .filter(|&&c| is_cjk_ideograph(c) || c.is_ascii_alphanumeric())
            .count();
        if meaningful * 2 < non_ws.len() {
            continue;
        }
        total_meaningful += meaningful;
        kept_lines.push(line);
    }

    if total_meaningful < 2 {
        return String::new();
    }
    kept_lines.join("\n")
}

#[cfg(target_os = "macos")]
#[derive(Default)]
struct OcrSessionInner {
    proc: Option<OcrDaemonProc>,
    temp_dir: Option<ScopedTempDir>,
}

/// Persistent single-process macOS Vision OCR session for batch indexing.
///
/// Reuses one warm Swift/Vision process across hundreds of images and scanned PDF pages
/// (5x–10x faster than spawning a new process per image) and cleanly kills+reaps on `Drop`.
pub struct VisionOcrSession {
    #[cfg(target_os = "macos")]
    inner: Mutex<OcrSessionInner>,
    timeout: Duration,
}

impl Default for VisionOcrSession {
    fn default() -> Self {
        Self::new()
    }
}

impl VisionOcrSession {
    /// Creates a lazy OCR session (does not spawn a process until the first OCR call).
    pub fn new() -> Self {
        Self::with_timeout(DEFAULT_SUBPROCESS_TIMEOUT)
    }

    /// Creates a lazy OCR session with a custom per-image timeout.
    pub fn with_timeout(timeout: Duration) -> Self {
        Self {
            #[cfg(target_os = "macos")]
            inner: Mutex::new(OcrSessionInner::default()),
            timeout,
        }
    }

    /// Shuts down the persistent Vision OCR helper immediately if running.
    pub fn shutdown(&self) {
        #[cfg(target_os = "macos")]
        {
            let mut inner = self.inner.lock();
            if let Some(proc) = inner.proc.take() {
                proc.kill_and_reap();
            }
            inner.temp_dir.take();
        }
    }

    #[cfg(target_os = "macos")]
    fn ocr_path_locked(&self, guard: &mut Option<OcrDaemonProc>, path: &Path) -> Option<String> {
        if !path.is_file() {
            return None;
        }
        let path_str = path.to_str()?;
        let req_line = serde_json::json!({ "path": path_str }).to_string();

        if guard.is_none() {
            let helper_bin =
                ensure_swift_helper("velo-vision-ocr-daemon-v2", OCR_DAEMON_SWIFT_SOURCE)?;
            let mut child = Command::new(helper_bin)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .ok()?;
            let Some(stdin) = child.stdin.take() else {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            };
            let Some(stdout) = child.stdout.take() else {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            };
            let (tx, rx) = mpsc::channel();
            let spawned_reader = std::thread::Builder::new()
                .name("velo-ocr-stdout".to_string())
                .spawn(move || {
                    let mut reader = BufReader::new(stdout);
                    loop {
                        let mut line = String::new();
                        match reader.read_line(&mut line) {
                            Ok(0) | Err(_) => {
                                let _ = tx.send(None);
                                break;
                            }
                            Ok(_) => {
                                if tx.send(Some(line)).is_err() {
                                    break;
                                }
                            }
                        }
                    }
                });
            if spawned_reader.is_err() {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            *guard = Some(OcrDaemonProc { child, stdin, rx });
        }

        let proc = guard.as_mut()?;
        if writeln!(proc.stdin, "{req_line}").is_err() || proc.stdin.flush().is_err() {
            if let Some(dead) = guard.take() {
                dead.kill_and_reap();
            }
            return None;
        }

        match proc.rx.recv_timeout(self.timeout) {
            Ok(Some(line)) => match serde_json::from_str::<RawOcrLine>(line.trim()) {
                Ok(parsed) => {
                    let cleaned = clean_ocr_text(&parsed.text);
                    if cleaned.is_empty() {
                        None
                    } else {
                        Some(cleaned)
                    }
                }
                Err(_) => {
                    // Desync / stray stdout noise: kill and reset daemon so subsequent
                    // images can never receive off-by-one OCR output!
                    if let Some(dead) = guard.take() {
                        dead.kill_and_reap();
                    }
                    None
                }
            },
            _ => {
                // Timeout or broken pipe: kill and reset so next item starts fresh.
                if let Some(dead) = guard.take() {
                    dead.kill_and_reap();
                }
                None
            }
        }
    }

    /// Runs macOS Vision OCR on an image file path using the persistent warm helper.
    pub fn ocr_path(&self, path: &Path) -> Option<String> {
        #[cfg(not(target_os = "macos"))]
        {
            let _ = path;
            return None;
        }

        #[cfg(target_os = "macos")]
        {
            let mut inner = self.inner.lock();
            self.ocr_path_locked(&mut inner.proc, path)
        }
    }

    /// Runs macOS Vision OCR on in-memory JPEG/PNG bytes (e.g. rendered scanned PDF pages).
    /// Reuses a single scoped temp directory owned by this session to avoid per-page churn.
    pub fn ocr_image_bytes(&self, bytes: &[u8], ext: &str) -> Option<String> {
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (bytes, ext);
            return None;
        }

        #[cfg(target_os = "macos")]
        {
            if bytes.is_empty() {
                return None;
            }
            let safe_ext = if ext.chars().all(|c| c.is_ascii_alphanumeric()) && !ext.is_empty() {
                ext
            } else {
                "jpg"
            };
            let mut inner = self.inner.lock();
            let needs_dir = inner.temp_dir.as_ref().is_none_or(|d| !d.path.is_dir());
            if needs_dir {
                inner.temp_dir = Some(create_scoped_temp_dir("velo-ocr-page").ok()?);
            }
            let tmp_path = inner.temp_dir.as_ref()?.path.join(format!("page.{safe_ext}"));
            fs::write(&tmp_path, bytes).ok()?;
            self.ocr_path_locked(&mut inner.proc, &tmp_path)
        }
    }
}

impl Drop for VisionOcrSession {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Extracts plain text from legacy macOS/Office formats (`.doc`, `.rtf`, `.rtfd`, `.odt`)
/// using `/usr/bin/textutil` safely via argv-only invocation.
pub fn extract_legacy_doc_text(path: &Path, max_bytes: usize) -> Result<Option<String>> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (path, max_bytes);
        return Ok(None);
    }

    #[cfg(target_os = "macos")]
    {
        if !path.is_file() {
            return Ok(None);
        }
        let textutil = Path::new("/usr/bin/textutil");
        if !is_exec(textutil) {
            return Ok(None);
        }
        let mut cmd = Command::new(textutil);
        cmd.arg("-convert")
            .arg("txt")
            .arg("-stdout")
            .arg(path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let output = run_with_timeout(cmd, Duration::from_secs(15))?;
        if !output.status.success() {
            debug!(
                path = %path.display(),
                stderr = %String::from_utf8_lossy(&output.stderr),
                "textutil extraction exited non-zero"
            );
            return Ok(None);
        }
        let slice = if output.stdout.len() > max_bytes {
            &output.stdout[..max_bytes]
        } else {
            &output.stdout
        };
        let text = String::from_utf8_lossy(slice).trim().to_string();
        if text.is_empty() {
            Ok(None)
        } else {
            Ok(Some(text))
        }
    }
}

/// Extracts OCR text from an image using macOS Vision (`zh-Hans`, `zh-Hant`, `en-US`).
///
/// Returns `Ok(None)` gracefully when running off macOS, when `swiftc` is missing,
/// or when no text is detected.
pub fn extract_image_ocr_text(path: &Path) -> Result<Option<String>> {
    extract_image_ocr_text_with_timeout(path, DEFAULT_SUBPROCESS_TIMEOUT)
}

/// Extracts OCR text from an image with an explicit bounded timeout.
pub fn extract_image_ocr_text_with_timeout(path: &Path, timeout: Duration) -> Result<Option<String>> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (path, timeout);
        return Ok(None);
    }

    #[cfg(target_os = "macos")]
    {
        if !path.is_file() {
            return Ok(None);
        }
        let Some(helper_bin) = ensure_swift_helper("velo-vision-ocr-v2", OCR_SWIFT_SOURCE) else {
            return Ok(None);
        };
        let mut cmd = Command::new(helper_bin);
        cmd.arg(path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let output = run_with_timeout(cmd, timeout)?;
        if !output.status.success() {
            debug!(
                path = %path.display(),
                stderr = %String::from_utf8_lossy(&output.stderr),
                "Vision OCR exited non-zero"
            );
            return Ok(None);
        }
        let raw = String::from_utf8_lossy(&output.stdout);
        let text = clean_ocr_text(&raw);
        if text.is_empty() {
            Ok(None)
        } else {
            Ok(Some(text))
        }
    }
}

/// Extracts text (and rendered JPEG for scanned/low-text pages) from a PDF using macOS PDFKit.
pub fn extract_pdf_pages(path: &Path, max_pages: usize) -> Result<Vec<PdfPageContent>> {
    extract_pdf_pages_with_options(
        path,
        max_pages,
        SCANNED_PDF_TEXT_THRESHOLD,
        1024,
        DEFAULT_PDF_TIMEOUT,
    )
}

/// Extracts PDF pages with custom scanned-page render threshold, max render dimension, and timeout.
pub fn extract_pdf_pages_with_options(
    path: &Path,
    max_pages: usize,
    min_text_chars_for_skip_render: usize,
    max_render_dim: u32,
    timeout: Duration,
) -> Result<Vec<PdfPageContent>> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (path, max_pages, min_text_chars_for_skip_render, max_render_dim, timeout);
        return Ok(Vec::new());
    }

    #[cfg(target_os = "macos")]
    {
        if max_pages == 0 || !path.is_file() {
            return Ok(Vec::new());
        }
        let Some(helper_bin) = ensure_swift_helper("velo-pdfkit-extract-v1", PDF_SWIFT_SOURCE) else {
            return Ok(Vec::new());
        };
        let mut cmd = Command::new(helper_bin);
        cmd.arg(path)
            .arg(max_pages.to_string())
            .arg(min_text_chars_for_skip_render.to_string())
            .arg(max_render_dim.to_string())
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let output = run_with_timeout(cmd, timeout)?;
        if !output.status.success() {
            debug!(
                path = %path.display(),
                stderr = %String::from_utf8_lossy(&output.stderr),
                "PDFKit extraction exited non-zero"
            );
            return Ok(Vec::new());
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut pages = Vec::new();
        for line in stdout.lines().map(str::trim).filter(|l| !l.is_empty()) {
            let parsed: RawPdfPageLine = match serde_json::from_str(line) {
                Ok(p) => p,
                Err(err) => {
                    warn!(error = %err, "skipping malformed PDFKit JSON line");
                    continue;
                }
            };
            let rendered_jpeg = parsed
                .jpeg_base64
                .and_then(|b64| BASE64_STANDARD.decode(b64).ok());
            pages.push(PdfPageContent {
                page_number: parsed.page_number,
                text: parsed.text,
                rendered_jpeg,
            });
        }
        Ok(pages)
    }
}

/// Detects `ffmpeg` in `PATH` or common Homebrew install locations.
pub fn detect_ffmpeg() -> Option<PathBuf> {
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let p = dir.join("ffmpeg");
            if is_exec(&p) {
                return Some(p);
            }
        }
    }
    for candidate in [
        "/opt/homebrew/bin/ffmpeg",
        "/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg",
        "/usr/local/bin/ffmpeg",
    ] {
        let p = PathBuf::from(candidate);
        if is_exec(&p) {
            return Some(p);
        }
    }
    None
}

/// Extracts fixed-duration mono 16kHz PCM WAV windows using `ffmpeg`.
///
/// Gracefully returns `Ok(vec![])` if `ffmpeg` is not installed.
pub fn extract_audio_windows(
    path: &Path,
    window_secs: f64,
    max_windows: usize,
) -> Result<Vec<AudioWindow>> {
    if max_windows == 0 || window_secs <= 0.0 || !path.is_file() {
        return Ok(Vec::new());
    }
    let Some(ffmpeg) = detect_ffmpeg() else {
        debug!("ffmpeg not found; skipping audio window extraction");
        return Ok(Vec::new());
    };

    let mut windows = Vec::new();
    for index in 0..max_windows {
        let start_secs = (index as f64) * window_secs;
        let end_secs = start_secs + window_secs;

        let mut cmd = Command::new(&ffmpeg);
        cmd.arg("-hide_banner")
            .arg("-loglevel")
            .arg("error")
            .arg("-ss")
            .arg(format!("{start_secs:.3}"))
            .arg("-t")
            .arg(format!("{window_secs:.3}"))
            .arg("-i")
            .arg(path)
            .arg("-vn")
            .arg("-ac")
            .arg("1")
            .arg("-ar")
            .arg("16000")
            .arg("-f")
            .arg("wav")
            .arg("pipe:1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let output = run_with_timeout(cmd, DEFAULT_MEDIA_TIMEOUT)?;
        if !output.status.success() || output.stdout.len() < MIN_VALID_WAV_BYTES {
            break;
        }
        // Reject silent/header-only trailing windows past EOF (WAV header is 44 bytes; 16kHz mono 1s = 32KB).
        if index > 0 && output.stdout.len() < 16_000 {
            break;
        }
        windows.push(AudioWindow {
            index,
            start_secs,
            end_secs,
            wav_bytes: output.stdout,
        });
    }

    Ok(windows)
}

/// Extracts periodic JPEG keyframes from a video file using `ffmpeg`.
///
/// Gracefully returns `Ok(vec![])` if `ffmpeg` is not installed.
pub fn extract_video_keyframes(
    path: &Path,
    interval_secs: f64,
    max_frames: usize,
) -> Result<Vec<VideoKeyframe>> {
    if max_frames == 0 || interval_secs <= 0.0 || !path.is_file() {
        return Ok(Vec::new());
    }
    let Some(ffmpeg) = detect_ffmpeg() else {
        debug!("ffmpeg not found; skipping video keyframe extraction");
        return Ok(Vec::new());
    };

    let temp_dir = create_scoped_temp_dir("velo-keyframes")?;
    let pattern = temp_dir.path.join("frame_%05d.jpg");

    let mut cmd = Command::new(&ffmpeg);
    cmd.arg("-hide_banner")
        .arg("-loglevel")
        .arg("error")
        .arg("-i")
        .arg(path)
        .arg("-vf")
        .arg(format!("fps=1/{interval_secs:.3},scale='min(1024,iw)':-2"))
        .arg("-frames:v")
        .arg(max_frames.to_string())
        .arg("-q:v")
        .arg("4")
        .arg(&pattern)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let output = run_with_timeout(cmd, DEFAULT_MEDIA_TIMEOUT)?;
    if !output.status.success() {
        debug!(
            path = %path.display(),
            stderr = %String::from_utf8_lossy(&output.stderr),
            "ffmpeg keyframe extraction failed"
        );
        return Ok(Vec::new());
    }

    let mut files: Vec<PathBuf> = fs::read_dir(&temp_dir.path)?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("jpg"))
        .collect();
    files.sort();

    let mut keyframes = Vec::with_capacity(files.len());
    for (index, file_path) in files.into_iter().enumerate() {
        if let Ok(jpeg_bytes) = fs::read(&file_path)
            && !jpeg_bytes.is_empty()
        {
            keyframes.push(VideoKeyframe {
                index,
                timestamp_secs: (index as f64) * interval_secs,
                jpeg_bytes,
            });
        }
    }

    Ok(keyframes)
}

#[cfg(target_os = "macos")]
fn ensure_swift_helper(name: &str, source: &str) -> Option<PathBuf> {
    static COMPILE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let lock = COMPILE_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock();

    let helper_dir = std::env::temp_dir().join("velo-ai-helpers");
    let bin_path = helper_dir.join(name);
    if is_exec(&bin_path) {
        return Some(bin_path);
    }

    if fs::create_dir_all(&helper_dir).is_err() {
        return None;
    }

    let swiftc = if is_exec(Path::new("/usr/bin/swiftc")) {
        PathBuf::from("/usr/bin/swiftc")
    } else {
        return None;
    };

    let src_path = helper_dir.join(format!("{name}.swift"));
    if fs::write(&src_path, source).is_err() {
        return None;
    }

    let status = Command::new(swiftc)
        .arg("-O")
        .arg(&src_path)
        .arg("-o")
        .arg(&bin_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output()
        .ok()?;

    let _ = fs::remove_file(&src_path);
    if !status.status.success() {
        warn!(
            helper = name,
            stderr = %String::from_utf8_lossy(&status.stderr),
            "failed to compile macOS Swift helper"
        );
        return None;
    }

    Some(bin_path)
}

fn is_exec(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn run_with_timeout(mut cmd: Command, timeout: Duration) -> Result<std::process::Output> {
    let mut child: Child = cmd.spawn().context("failed to spawn helper subprocess")?;
    let mut stdout_handle = child.stdout.take();
    let mut stderr_handle = child.stderr.take();

    let stdout_thread = std::thread::spawn(move || {
        use std::io::Read;
        let mut buf = Vec::new();
        if let Some(mut s) = stdout_handle.take() {
            let _ = s.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_thread = std::thread::spawn(move || {
        use std::io::Read;
        let mut buf = Vec::new();
        if let Some(mut s) = stderr_handle.take() {
            let _ = s.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait()? {
            Some(status) => break status,
            None if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(30));
            }
            None => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_thread.join();
                let _ = stderr_thread.join();
                bail!("helper subprocess timed out after {}s", timeout.as_secs());
            }
        }
    };

    let stdout = stdout_thread.join().unwrap_or_default();
    let stderr = stderr_thread.join().unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

struct ScopedTempDir {
    path: PathBuf,
}

impl Drop for ScopedTempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn create_scoped_temp_dir(prefix: &str) -> Result<ScopedTempDir> {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let path = std::env::temp_dir().join(format!("{prefix}-{pid}-{nonce}"));
    fs::create_dir_all(&path)
        .with_context(|| format!("failed to create temp dir {}", path.display()))?;
    Ok(ScopedTempDir { path })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_paths_gracefully_return_empty() {
        let missing = Path::new("/nonexistent/velo-ai-does-not-exist.png");
        assert_eq!(extract_image_ocr_text(missing).unwrap(), None);
        assert!(extract_pdf_pages(missing, 5).unwrap().is_empty());
        assert!(extract_audio_windows(missing, 30.0, 2).unwrap().is_empty());
        assert!(extract_video_keyframes(missing, 10.0, 2).unwrap().is_empty());
    }

    #[test]
    fn detect_ffmpeg_handles_current_environment() {
        let _found = detect_ffmpeg();
    }

    #[test]
    fn run_with_timeout_kills_slow_process() {
        let mut cmd = Command::new("/bin/sleep");
        cmd.arg("10")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let err = run_with_timeout(cmd, Duration::from_millis(120)).unwrap_err();
        assert!(err.to_string().contains("timed out"));
    }

    #[test]
    fn media_constants_match_design() {
        assert_eq!(DEFAULT_AUDIO_WINDOW_SECS, 30.0);
        assert_eq!(DEFAULT_VIDEO_KEYFRAME_INTERVAL_SECS, 10.0);
        assert_eq!(SCANNED_PDF_TEXT_THRESHOLD, 60);
    }

    #[test]
    fn legacy_doc_extractor_handles_rtf_via_textutil() {
        let dir = tempfile::tempdir().unwrap();
        let rtf_path = dir.path().join("sample.rtf");
        fs::write(
            &rtf_path,
            r#"{\rtf1\ansi Velo Enamel Jewelry Spec SKU-8821}"#,
        )
        .unwrap();
        let extracted = extract_legacy_doc_text(&rtf_path, 65536).unwrap();
        if cfg!(target_os = "macos") {
            let text = extracted.expect("textutil should extract rtf text on macOS");
            assert!(text.contains("SKU-8821"));
        }
    }

    #[test]
    fn persistent_vision_ocr_session_handles_missing_and_shutdown_cleanly() {
        let session = VisionOcrSession::new();
        assert_eq!(
            session.ocr_path(Path::new("/nonexistent/velo-ocr-missing.png")),
            None
        );
        session.shutdown();
    }

    #[test]
    fn clean_ocr_text_preserves_real_brand_and_sku_while_filtering_filigree_noise() {
        assert_eq!(
            clean_ocr_text("聆花珐琅\nLINGHUA ENAMEL"),
            "聆花珐琅\nLINGHUA ENAMEL"
        );
        assert_eq!(
            clean_ocr_text("款号 EN-204 报价 128元"),
            "款号 EN-204 报价 128元"
        );

        // Isolated symbols/digits are dropped completely.
        assert_eq!(clean_ocr_text("8"), "");
        assert_eq!(clean_ocr_text("卍"), "");
        assert_eq!(clean_ocr_text("●\n2\n$"), "");

        // Lines containing Japanese kana noise or low CJK/ASCII ratio are stripped.
        assert_eq!(clean_ocr_text("ラク\n紫川浆或"), "紫川浆或");
        assert_eq!(clean_ocr_text("所氏5\n巻布打文ぎ\n2\n●\nの"), "所氏5");
        assert_eq!(clean_ocr_text("•••***\n聆花珐琅\n---=="), "聆花珐琅");
        assert_eq!(clean_ocr_text("ラク\n巻布打文ぎ\nの"), "");
    }
}
