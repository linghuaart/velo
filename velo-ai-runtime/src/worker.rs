//! Background incremental indexer state machine with strict `Multimodal` teardown guarantees.
//!
//! Guarantees that [`EmbedderBackend::shutdown`] is invoked immediately whenever indexing:
//! - finishes all items,
//! - enters pause state (releasing ~1 GB RAM while paused),
//! - is cancelled, or
//! - exits early via panic/unwind.

use crate::llama::EmbedderBackend;
use anyhow::Result;
use parking_lot::{Condvar, Mutex};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};
use tracing::{info, warn};

/// Observable progress snapshot for UI event streaming.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexProgressSnapshot {
    pub is_indexing: bool,
    pub is_paused: bool,
    pub processed: usize,
    pub total: usize,
    pub current_file: Option<String>,
    pub error: Option<String>,
}

/// Trait-based work sink so `merger` / `ai_bridge` wires indexing cleanly to `velo_ai::IndexStore`.
pub trait IndexWorkSink: Send + Sync {
    /// Processes a single file path (extract, color, embed via `embedder`, upsert into store).
    fn process_item(&self, item: &str, embedder: &dyn EmbedderBackend) -> Result<()>;
}

/// Thread-safe pause / resume / cancel controller for a single background indexing lane.
pub struct IndexWorkerControl {
    is_indexing: AtomicBool,
    is_paused: AtomicBool,
    is_cancelled: AtomicBool,
    state: Mutex<IndexProgressSnapshot>,
    cv: Condvar,
}

impl Default for IndexWorkerControl {
    fn default() -> Self {
        Self::new()
    }
}

impl IndexWorkerControl {
    /// Creates an idle controller.
    pub fn new() -> Self {
        Self {
            is_indexing: AtomicBool::new(false),
            is_paused: AtomicBool::new(false),
            is_cancelled: AtomicBool::new(false),
            state: Mutex::new(IndexProgressSnapshot::default()),
            cv: Condvar::new(),
        }
    }

    /// Returns the latest progress snapshot.
    pub fn snapshot(&self) -> IndexProgressSnapshot {
        self.state.lock().clone()
    }

    /// Returns `true` if a batch is currently active.
    pub fn is_indexing(&self) -> bool {
        self.is_indexing.load(Ordering::Relaxed)
    }

    /// Returns `true` if pause has been requested.
    pub fn is_paused(&self) -> bool {
        self.is_paused.load(Ordering::Relaxed)
    }

    /// Returns `true` if cancel has been requested.
    pub fn is_cancelled(&self) -> bool {
        self.is_cancelled.load(Ordering::Relaxed)
    }

    /// Requests pause; worker tears down `Multimodal` immediately before sleeping at 0% CPU.
    pub fn pause(&self) {
        if !self.is_indexing() {
            return;
        }
        self.is_paused.store(true, Ordering::Release);
        {
            let mut guard = self.state.lock();
            guard.is_paused = true;
        }
        self.cv.notify_all();
    }

    /// Resumes a paused indexing run.
    pub fn resume(&self) {
        self.is_paused.store(false, Ordering::Release);
        {
            let mut guard = self.state.lock();
            guard.is_paused = false;
        }
        self.cv.notify_all();
    }

    /// Requests cancellation; wakes a paused worker immediately and tears down `Multimodal`.
    pub fn cancel(&self) {
        self.is_cancelled.store(true, Ordering::Release);
        self.is_paused.store(false, Ordering::Release);
        {
            let mut guard = self.state.lock();
            guard.is_paused = false;
        }
        self.cv.notify_all();
    }

    /// Atomically claims the single indexing lane. Returns `false` if already indexing.
    pub fn try_begin(&self, total: usize) -> bool {
        if self
            .is_indexing
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return false;
        }
        self.is_paused.store(false, Ordering::Release);
        self.is_cancelled.store(false, Ordering::Release);
        let mut guard = self.state.lock();
        *guard = IndexProgressSnapshot {
            is_indexing: true,
            is_paused: false,
            processed: 0,
            total,
            current_file: None,
            error: None,
        };
        true
    }

    /// Runs a batch of file paths sequentially, reporting progress and guaranteeing `embedder.shutdown()`
    /// on pause, cancel, completion, or unwind.
    pub fn run_batch<F>(
        &self,
        items: Vec<String>,
        embedder: &dyn EmbedderBackend,
        sink: &dyn IndexWorkSink,
        mut on_progress: F,
    ) -> IndexProgressSnapshot
    where
        F: FnMut(IndexProgressSnapshot),
    {
        if !self.try_begin(items.len()) {
            return self.snapshot();
        }

        let _guard = FinishGuard {
            control: self,
            embedder,
        };

        on_progress(self.snapshot());

        for item in items {
            // Handle pause cleanly: tear down Multimodal immediately before parking.
            if self.is_paused.load(Ordering::Acquire) && !self.is_cancelled.load(Ordering::Acquire) {
                embedder.shutdown();
                let entered_pause_snap = {
                    let mut guard = self.state.lock();
                    guard.is_paused = true;
                    guard.current_file = None;
                    guard.clone()
                };
                // Emit outside the mutex so callbacks can safely call `snapshot()`.
                on_progress(entered_pause_snap);

                let resumed_snap = {
                    let mut guard = self.state.lock();
                    while self.is_paused.load(Ordering::Acquire)
                        && !self.is_cancelled.load(Ordering::Acquire)
                    {
                        self.cv.wait(&mut guard);
                    }
                    guard.is_paused = false;
                    guard.clone()
                };
                on_progress(resumed_snap);
            }

            if self.is_cancelled.load(Ordering::Acquire) {
                info!("indexing cancelled");
                break;
            }

            {
                let mut guard = self.state.lock();
                guard.current_file = Some(item.clone());
            }
            on_progress(self.snapshot());

            let item_err = match sink.process_item(&item, embedder) {
                Ok(()) => None,
                Err(err) => {
                    if self.is_cancelled.load(Ordering::Acquire) {
                        None
                    } else {
                        warn!(file = %item, error = %err, "failed to index item; continuing batch");
                        Some(err.to_string())
                    }
                }
            };

            let snap = {
                let mut guard = self.state.lock();
                guard.processed = guard.processed.saturating_add(1);
                if item_err.is_some() {
                    guard.error = item_err;
                }
                guard.clone()
            };
            on_progress(snap);
        }

        // Explicitly shut down before emitting final snapshot so UI immediately observes Stopped.
        embedder.shutdown();
        let final_snap = {
            let mut guard = self.state.lock();
            guard.is_indexing = false;
            guard.is_paused = false;
            guard.current_file = None;
            guard.clone()
        };
        on_progress(final_snap.clone());
        final_snap
    }
}

struct FinishGuard<'a> {
    control: &'a IndexWorkerControl,
    embedder: &'a dyn EmbedderBackend,
}

impl Drop for FinishGuard<'_> {
    fn drop(&mut self) {
        self.embedder.shutdown();
        let mut guard = self.control.state.lock();
        guard.is_indexing = false;
        guard.is_paused = false;
        guard.current_file = None;
        self.control.is_indexing.store(false, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llama::RuntimeMode;
    use anyhow::anyhow;
    use std::{
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        thread,
        time::Duration,
    };

    struct MockEmbedder {
        mode: Mutex<RuntimeMode>,
        shutdown_calls: AtomicUsize,
    }

    impl MockEmbedder {
        fn new() -> Self {
            Self {
                mode: Mutex::new(RuntimeMode::Stopped),
                shutdown_calls: AtomicUsize::new(0),
            }
        }

        fn shutdown_count(&self) -> usize {
            self.shutdown_calls.load(Ordering::SeqCst)
        }
    }

    impl EmbedderBackend for MockEmbedder {
        fn embed_text_query(&self, _query: &str) -> Result<Vec<f32>> {
            *self.mode.lock() = RuntimeMode::QueryTextOnly;
            Ok(vec![1.0])
        }
        fn embed_code_query(&self, _query: &str) -> Result<Vec<f32>> {
            *self.mode.lock() = RuntimeMode::QueryTextOnly;
            Ok(vec![1.0])
        }
        fn embed_document(&self, _title: &str, _content: &str) -> Result<Vec<f32>> {
            *self.mode.lock() = RuntimeMode::QueryTextOnly;
            Ok(vec![1.0])
        }
        fn embed_image_bytes(&self, _bytes: &[u8], _mime_type: &str) -> Result<Vec<f32>> {
            *self.mode.lock() = RuntimeMode::Multimodal;
            Ok(vec![1.0])
        }
        fn embed_audio_bytes(&self, _bytes: &[u8], _mime_type: &str) -> Result<Vec<f32>> {
            *self.mode.lock() = RuntimeMode::Multimodal;
            Ok(vec![1.0])
        }
        fn mode(&self) -> RuntimeMode {
            *self.mode.lock()
        }
        fn shutdown(&self) {
            *self.mode.lock() = RuntimeMode::Stopped;
            self.shutdown_calls.fetch_add(1, Ordering::SeqCst);
        }
    }

    struct RecordingSink {
        processed: Mutex<Vec<String>>,
        fail_on: Option<String>,
        delay: Duration,
    }

    impl IndexWorkSink for RecordingSink {
        fn process_item(&self, item: &str, embedder: &dyn EmbedderBackend) -> Result<()> {
            embedder.embed_image_bytes(&[1, 2, 3], "image/jpeg")?;
            if !self.delay.is_zero() {
                thread::sleep(self.delay);
            }
            if self.fail_on.as_deref() == Some(item) {
                return Err(anyhow!("corrupt image"));
            }
            self.processed.lock().push(item.to_string());
            Ok(())
        }
    }

    #[test]
    fn batch_completion_continues_past_error_and_tears_down_multimodal() {
        let control = IndexWorkerControl::new();
        let embedder = MockEmbedder::new();
        let sink = RecordingSink {
            processed: Mutex::new(Vec::new()),
            fail_on: Some("bad.png".to_string()),
            delay: Duration::ZERO,
        };

        let items = vec!["a.png".into(), "bad.png".into(), "b.png".into()];
        let final_snap = control.run_batch(items, &embedder, &sink, |_| {});

        assert!(!final_snap.is_indexing);
        assert!(!final_snap.is_paused);
        assert_eq!(final_snap.processed, 3);
        assert_eq!(final_snap.total, 3);
        assert!(final_snap.error.as_deref().unwrap_or("").contains("corrupt image"));
        assert_eq!(*sink.processed.lock(), vec!["a.png", "b.png"]);
        assert_eq!(embedder.mode(), RuntimeMode::Stopped);
        assert!(embedder.shutdown_count() >= 1);
    }

    #[test]
    fn pause_tears_down_multimodal_and_resume_finishes_batch() {
        let control = Arc::new(IndexWorkerControl::new());
        let embedder = Arc::new(MockEmbedder::new());
        let sink = Arc::new(RecordingSink {
            processed: Mutex::new(Vec::new()),
            fail_on: None,
            delay: Duration::from_millis(25),
        });

        let c_bg = Arc::clone(&control);
        let e_bg = Arc::clone(&embedder);
        let s_bg = Arc::clone(&sink);
        let items: Vec<String> = (0..6).map(|i| format!("img_{i}.png")).collect();
        let worker = thread::spawn(move || c_bg.run_batch(items, e_bg.as_ref(), s_bg.as_ref(), |_| {}));

        thread::sleep(Duration::from_millis(35));
        control.pause();
        thread::sleep(Duration::from_millis(60));
        assert_eq!(
            embedder.mode(),
            RuntimeMode::Stopped,
            "Multimodal must be torn down while paused"
        );
        assert!(control.snapshot().is_paused);

        control.resume();
        let final_snap = worker.join().unwrap();
        assert_eq!(final_snap.processed, 6);
        assert_eq!(embedder.mode(), RuntimeMode::Stopped);
        assert!(embedder.shutdown_count() >= 2);
    }

    #[test]
    fn cancel_stops_early_and_tears_down_multimodal() {
        let control = Arc::new(IndexWorkerControl::new());
        let embedder = Arc::new(MockEmbedder::new());
        let sink = Arc::new(RecordingSink {
            processed: Mutex::new(Vec::new()),
            fail_on: None,
            delay: Duration::from_millis(25),
        });

        let c_bg = Arc::clone(&control);
        let e_bg = Arc::clone(&embedder);
        let s_bg = Arc::clone(&sink);
        let items: Vec<String> = (0..20).map(|i| format!("img_{i}.png")).collect();
        let worker = thread::spawn(move || c_bg.run_batch(items, e_bg.as_ref(), s_bg.as_ref(), |_| {}));

        thread::sleep(Duration::from_millis(40));
        control.cancel();
        let final_snap = worker.join().unwrap();

        assert!(!final_snap.is_indexing);
        assert!(final_snap.processed < 20);
        assert_eq!(embedder.mode(), RuntimeMode::Stopped);
        assert!(embedder.shutdown_count() >= 1);
    }
}
