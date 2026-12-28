#![feature(str_from_raw_parts)]
use core::str;
use memchr::{memchr, memchr2};
use parking_lot::RwLock;
use rayon::prelude::*;
use regex::Regex;
use rustc_hash::{FxHashMap, FxHasher};
use search_cancel::CancellationToken;
use std::alloc::Layout;
use std::borrow::{Borrow, Cow};
use std::collections::{BTreeSet, BinaryHeap};
use std::hash::{Hash, Hasher};
use std::ptr::{self, NonNull};

#[inline]
fn normalize_ascii_lower(needle: &str) -> Cow<'_, str> {
    if needle.bytes().any(|b| b.is_ascii_uppercase()) {
        Cow::Owned(needle.to_ascii_lowercase())
    } else {
        Cow::Borrowed(needle)
    }
}

/// Fast zero-copy, zero-allocation ASCII case-insensitive substring check.
///
/// Uses SIMD `memchr`/`memchr2` on a single anchor byte from `needle_lower`
/// and verifies remaining bytes with `eq_ignore_ascii_case`.
///
/// Accepts ASCII uppercase defensively (normalizing via `Cow` only when
/// `A..=Z` bytes are present; zero allocation when already lowercase).
/// Because UTF-8 multibyte sequences exclusively use bytes `>= 0x80`, matching
/// ASCII bytes (`< 0x80`) is UTF-8 safe and cannot produce false positives
/// inside multibyte characters.
#[inline]
pub fn contains_ascii_ci(haystack: &str, needle_lower: &str) -> bool {
    let needle = normalize_ascii_lower(needle_lower);
    let needle = needle.as_bytes();
    if needle.is_empty() {
        return true;
    }
    contains_ascii_ci_bytes(haystack.as_bytes(), needle)
}

#[derive(Clone, Copy)]
struct AsciiCiSearcher<'a> {
    needle_lower: &'a [u8],
    pivot_offset: usize,
    pivot_lo: u8,
    pivot_hi: u8,
}

impl<'a> AsciiCiSearcher<'a> {
    #[inline]
    fn new(needle_lower: &'a [u8]) -> Self {
        // Choose a rare ASCII byte as the SIMD anchor to minimize false starts.
        // Prefer digits/punctuation/rare consonants over common vowels/letters.
        let mut pivot_offset = 0usize;
        let mut best_rank = u8::MAX;
        for (i, &b) in needle_lower.iter().enumerate() {
            let rank = match b {
                b'e' | b'a' | b'i' | b'o' | b't' | b'n' | b's' | b'r' | b'l' => 3,
                b'_' | b'-' | b'.' | b' ' => 2,
                b'c' | b'd' | b'u' | b'm' | b'p' | b'h' | b'g' | b'b' | b'f' => 1,
                _ => 0,
            };
            if rank < best_rank {
                best_rank = rank;
                pivot_offset = i;
                if rank == 0 {
                    break;
                }
            }
        }
        let pivot_lo = needle_lower[pivot_offset];
        let pivot_hi = pivot_lo.to_ascii_uppercase();
        Self {
            needle_lower,
            pivot_offset,
            pivot_lo,
            pivot_hi,
        }
    }

    #[inline]
    fn is_match(&self, haystack: &[u8]) -> bool {
        let nlen = self.needle_lower.len();
        if haystack.len() < nlen {
            return false;
        }
        let end_offset = haystack.len() - (nlen - self.pivot_offset - 1);
        let mut search_from = self.pivot_offset;
        while search_from < end_offset {
            let slice = &haystack[search_from..end_offset];
            let found = if self.pivot_lo == self.pivot_hi {
                memchr(self.pivot_lo, slice)
            } else {
                memchr2(self.pivot_lo, self.pivot_hi, slice)
            };
            let Some(rel) = found else {
                return false;
            };
            let start = search_from + rel - self.pivot_offset;
            if nlen == 1 || haystack[start..start + nlen].eq_ignore_ascii_case(self.needle_lower) {
                return true;
            }
            search_from += rel + 1;
        }
        false
    }
}

#[inline]
fn contains_ascii_ci_bytes(haystack: &[u8], needle_lower: &[u8]) -> bool {
    if haystack.len() < needle_lower.len() {
        return false;
    }
    AsciiCiSearcher::new(needle_lower).is_match(haystack)
}

/// Fast zero-allocation ASCII case-insensitive prefix check.
///
/// Normalizes ASCII uppercase defensively only when `A..=Z` bytes are present.
#[inline]
pub fn starts_with_ascii_ci(haystack: &str, needle_lower: &str) -> bool {
    let needle = normalize_ascii_lower(needle_lower);
    let needle = needle.as_bytes();
    let bytes = haystack.as_bytes();
    bytes.len() >= needle.len() && bytes[..needle.len()].eq_ignore_ascii_case(needle)
}

/// Fast zero-allocation ASCII case-insensitive suffix check.
///
/// Normalizes ASCII uppercase defensively only when `A..=Z` bytes are present.
#[inline]
pub fn ends_with_ascii_ci(haystack: &str, needle_lower: &str) -> bool {
    let needle = normalize_ascii_lower(needle_lower);
    let needle = needle.as_bytes();
    let bytes = haystack.as_bytes();
    bytes.len() >= needle.len() && bytes[bytes.len() - needle.len()..].eq_ignore_ascii_case(needle)
}

/// Fast zero-allocation ASCII case-insensitive exact match check.
///
/// Normalizes ASCII uppercase defensively only when `A..=Z` bytes are present.
#[inline]
pub fn eq_ascii_ci(haystack: &str, needle_lower: &str) -> bool {
    let needle = normalize_ascii_lower(needle_lower);
    haystack
        .as_bytes()
        .eq_ignore_ascii_case(needle.as_bytes())
}

#[inline]
fn subsequence_score_ascii_ci(bytes: &[u8], needle_lower: &[u8]) -> Option<(usize, usize, usize)> {
    let mut ni = 0usize;
    let mut first = 0usize;
    let mut target = needle_lower[0];
    for (idx, &b) in bytes.iter().enumerate() {
        if b.to_ascii_lowercase() == target {
            if ni == 0 {
                first = idx;
            }
            ni += 1;
            if ni == needle_lower.len() {
                let span = idx - first + 1;
                return Some((span, first, bytes.len()));
            }
            target = needle_lower[ni];
        }
    }
    None
}

const SLAB_CHUNK_SIZE: usize = 1024 * 1024; // 1 MiB fixed-capacity slab chunk
const TRIGRAM_PREFIX_LIMIT: usize = 128;
const PAR_SCAN_THRESHOLD: usize = 16_384;
const PAR_CHUNK_SIZE: usize = 4_096;

#[derive(Clone, Copy)]
struct ArenaStr {
    ptr: NonNull<u8>,
    len: usize,
}

// SAFETY: ArenaStr points to immutable UTF-8 bytes owned by SlabArena for the
// lifetime of NamePool (or a dangling pointer when len == 0).
unsafe impl Send for ArenaStr {}
unsafe impl Sync for ArenaStr {}

impl ArenaStr {
    const EMPTY: Self = Self {
        ptr: NonNull::dangling(),
        len: 0,
    };

    #[inline]
    fn as_str(&self) -> &str {
        // SAFETY: bytes were copied from a valid `&str`, are never mutated or
        // freed while `self` is accessed inside `NamePool`, and `ptr` is non-null
        // (dangling for len == 0).
        unsafe { str::from_raw_parts(self.ptr.as_ptr(), self.len) }
    }

    #[inline]
    unsafe fn as_str_unbound<'a>(self) -> &'a str {
        // SAFETY: caller ensures the owning `NamePool` outlives `'a`.
        unsafe { str::from_raw_parts(self.ptr.as_ptr(), self.len) }
    }
}

impl Borrow<str> for ArenaStr {
    #[inline]
    fn borrow(&self) -> &str {
        self.as_str()
    }
}

impl PartialEq for ArenaStr {
    #[inline]
    fn eq(&self, other: &Self) -> bool {
        self.as_str() == other.as_str()
    }
}

impl Eq for ArenaStr {}

impl Hash for ArenaStr {
    #[inline]
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.as_str().hash(state);
    }
}

struct OwnedBuf {
    ptr: NonNull<u8>,
    cap: usize,
}

// SAFETY: OwnedBuf uniquely owns its heap allocation; bytes are written once
// during `SlabArena::intern` before any shared reference is exposed.
unsafe impl Send for OwnedBuf {}
unsafe impl Sync for OwnedBuf {}

impl OwnedBuf {
    fn new(cap: usize) -> Self {
        assert!(cap > 0);
        let layout = Layout::array::<u8>(cap).expect("slab layout overflow");
        // SAFETY: cap > 0 so layout size is non-zero.
        let raw = unsafe { std::alloc::alloc(layout) };
        let Some(ptr) = NonNull::new(raw) else {
            std::alloc::handle_alloc_error(layout);
        };
        Self { ptr, cap }
    }

    fn from_bytes(bytes: &[u8]) -> Self {
        let buf = Self::new(bytes.len());
        // SAFETY: buf.ptr is valid for writes of bytes.len() bytes and does not overlap bytes.
        unsafe {
            ptr::copy_nonoverlapping(bytes.as_ptr(), buf.ptr.as_ptr(), bytes.len());
        }
        buf
    }
}

impl Drop for OwnedBuf {
    fn drop(&mut self) {
        if self.cap > 0 {
            // SAFETY: allocated with Layout::array::<u8>(self.cap), align 1.
            unsafe {
                let layout = Layout::from_size_align_unchecked(self.cap, 1);
                std::alloc::dealloc(self.ptr.as_ptr(), layout);
            }
        }
    }
}

struct SlabArena {
    chunks: Vec<OwnedBuf>,
    used: usize,
    oversized: Vec<OwnedBuf>,
}

impl SlabArena {
    fn new() -> Self {
        Self {
            chunks: Vec::new(),
            used: 0,
            oversized: Vec::new(),
        }
    }

    fn intern(&mut self, s: &str) -> ArenaStr {
        let bytes = s.as_bytes();
        let len = bytes.len();
        if len == 0 {
            return ArenaStr::EMPTY;
        }
        if len > SLAB_CHUNK_SIZE {
            let buf = OwnedBuf::from_bytes(bytes);
            let ptr = buf.ptr;
            self.oversized.push(buf);
            return ArenaStr { ptr, len };
        }
        let need_new = self
            .chunks
            .last()
            .is_none_or(|c| c.cap - self.used < len);
        if need_new {
            self.chunks.push(OwnedBuf::new(SLAB_CHUNK_SIZE));
            self.used = 0;
        }
        let chunk = self.chunks.last().expect("chunk just ensured");
        let offset = self.used;
        // SAFETY: offset + len <= chunk.cap, and this tail range has never been
        // exposed as a shared reference before.
        let dst = unsafe { chunk.ptr.as_ptr().add(offset) };
        unsafe {
            ptr::copy_nonoverlapping(bytes.as_ptr(), dst, len);
        }
        self.used = offset + len;
        ArenaStr {
            ptr: unsafe { NonNull::new_unchecked(dst) },
            len,
        }
    }
}

enum SmallBuckets {
    One(u32),
    Many(Box<Vec<u32>>),
}

impl SmallBuckets {
    #[inline]
    fn push(&mut self, id: u32) {
        match self {
            Self::One(first) => {
                let first_id = *first;
                *self = Self::Many(Box::new(vec![first_id, id]));
            }
            Self::Many(list) => list.push(id),
        }
    }

    #[inline]
    fn as_slice(&self) -> &[u32] {
        match self {
            Self::One(id) => std::slice::from_ref(id),
            Self::Many(list) => list.as_slice(),
        }
    }
}

#[inline]
fn hash_ascii_lower(bytes: &[u8]) -> u64 {
    let mut hasher = FxHasher::default();
    if bytes.len() <= 64 {
        let mut buf = [0u8; 64];
        for (dst, &src) in buf.iter_mut().zip(bytes) {
            *dst = src.to_ascii_lowercase();
        }
        hasher.write(&buf[..bytes.len()]);
    } else {
        hasher.write_usize(bytes.len());
        for &b in bytes {
            hasher.write_u8(b.to_ascii_lowercase());
        }
    }
    hasher.finish()
}

#[inline]
fn pack_trigram(b0: u8, b1: u8, b2: u8) -> u32 {
    ((b0.to_ascii_lowercase() as u32) << 16)
        | ((b1.to_ascii_lowercase() as u32) << 8)
        | (b2.to_ascii_lowercase() as u32)
}

#[inline]
fn select_trigrams(needle_bytes: &[u8]) -> ([u32; 4], usize) {
    debug_assert!(needle_bytes.len() >= 3);
    let n = needle_bytes.len() - 2;
    let spread = [0, n / 3, (2 * n) / 3, n - 1];
    let chosen: &[usize] = match n {
        1 => &[0],
        2 => &[0, 1],
        3 => &[0, 1, 2],
        4 => &[0, 1, 2, 3],
        _ => &spread,
    };
    let mut out = [0u32; 4];
    let mut count = 0usize;
    for &idx in chosen {
        let tri = pack_trigram(
            needle_bytes[idx],
            needle_bytes[idx + 1],
            needle_bytes[idx + 2],
        );
        if !out[..count].contains(&tri) {
            out[count] = tri;
            count += 1;
        }
    }
    (out, count)
}

#[inline]
fn contains_sorted_advancing(
    list: &[u32],
    cursor: &mut usize,
    target: u32,
    use_binary: bool,
) -> bool {
    let mut i = *cursor;
    if i >= list.len() {
        return false;
    }
    if use_binary {
        if list[i] > target {
            return false;
        }
        if list[i] == target {
            *cursor = i + 1;
            return true;
        }
        match list[i + 1..].binary_search(&target) {
            Ok(rel) => {
                *cursor = i + 1 + rel + 1;
                true
            }
            Err(rel) => {
                *cursor = i + 1 + rel;
                false
            }
        }
    } else {
        while i < list.len() && list[i] < target {
            i += 1;
        }
        if i < list.len() && list[i] == target {
            *cursor = i + 1;
            true
        } else {
            *cursor = i;
            false
        }
    }
}

#[inline]
fn heap_push_capped<'pool>(
    heap: &mut BinaryHeap<((usize, usize, usize), &'pool str)>,
    max_results: usize,
    item: ((usize, usize, usize), &'pool str),
) {
    if heap.len() < max_results {
        heap.push(item);
    } else if let Some(worst) = heap.peek()
        && item < *worst
    {
        heap.pop();
        heap.push(item);
    }
}

struct NamePoolInner {
    entries: Vec<ArenaStr>,
    exact_map: FxHashMap<ArenaStr, u32>,
    ci_exact_map: FxHashMap<u64, SmallBuckets>,
    trigrams: FxHashMap<u32, Vec<u32>>,
    long_name_ids: Vec<u32>,
    // Dropped last so all ArenaStr metadata precedes backing memory deallocation.
    arena: SlabArena,
}

impl NamePoolInner {
    fn new() -> Self {
        Self {
            entries: Vec::new(),
            exact_map: FxHashMap::default(),
            ci_exact_map: FxHashMap::default(),
            trigrams: FxHashMap::default(),
            long_name_ids: Vec::new(),
            arena: SlabArena::new(),
        }
    }

    fn index_name(&mut self, id: u32, bytes: &[u8]) {
        if bytes.len() < 3 {
            return;
        }
        if bytes.len() > TRIGRAM_PREFIX_LIMIT {
            self.long_name_ids.push(id);
            return;
        }
        for w in bytes.windows(3) {
            let tri = pack_trigram(w[0], w[1], w[2]);
            let list = self.trigrams.entry(tri).or_default();
            if list.last().copied() != Some(id) {
                list.push(id);
            }
        }
    }
}

pub struct NamePool {
    inner: RwLock<NamePoolInner>,
}

impl std::fmt::Debug for NamePool {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NamePool")
            .field("len", &self.len())
            .finish()
    }
}

impl Default for NamePool {
    fn default() -> Self {
        Self::new()
    }
}

impl NamePool {
    pub fn new() -> Self {
        Self {
            inner: RwLock::new(NamePoolInner::new()),
        }
    }

    pub fn len(&self) -> usize {
        self.inner.read().entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.inner.read().entries.is_empty()
    }

    /// Interns `name` into the append-only slab arena and returns a stable
    /// borrowed `&str` slice whose address never moves for the lifetime of `self`.
    pub fn push<'c>(&'c self, name: &str) -> &'c str {
        // Fast read-lock path for already-interned names.
        {
            let inner = self.inner.read();
            if let Some(&id) = inner.exact_map.get(name) {
                return unsafe { inner.entries[id as usize].as_str_unbound() };
            }
        }

        let mut inner = self.inner.write();
        if let Some(&id) = inner.exact_map.get(name) {
            return unsafe { inner.entries[id as usize].as_str_unbound() };
        }

        let id = u32::try_from(inner.entries.len()).expect("NamePool exceeded u32::MAX entries");
        let entry = inner.arena.intern(name);
        inner.entries.push(entry);
        inner.exact_map.insert(entry, id);

        let ci_hash = hash_ascii_lower(name.as_bytes());
        inner
            .ci_exact_map
            .entry(ci_hash)
            .and_modify(|bucket| bucket.push(id))
            .or_insert(SmallBuckets::One(id));

        inner.index_name(id, name.as_bytes());

        unsafe { entry.as_str_unbound() }
    }

    fn search_with_trigrams<'pool, F>(
        &'pool self,
        needle_bytes: &[u8],
        cancellation_token: CancellationToken,
        pred: F,
    ) -> Option<BTreeSet<&'pool str>>
    where
        F: Fn(&'pool str) -> bool,
    {
        cancellation_token.is_cancelled()?;
        let inner = self.inner.read();
        let (tris, tri_count) = select_trigrams(needle_bytes);

        let mut lists: [&[u32]; 4] = [&[]; 4];
        let mut all_present = true;
        for i in 0..tri_count {
            if let Some(list) = inner.trigrams.get(&tris[i]) {
                lists[i] = list.as_slice();
            } else {
                all_present = false;
                break;
            }
        }

        let mut result = BTreeSet::new();
        let mut checked = 0usize;

        if all_present {
            let active = &mut lists[..tri_count];
            active.sort_unstable_by_key(|s| s.len());

            let p0 = active[0];
            if tri_count == 1 || p0.len() < 64 {
                for &id in p0 {
                    checked += 1;
                    cancellation_token.is_cancelled_sparse(checked)?;
                    let s = unsafe { inner.entries[id as usize].as_str_unbound() };
                    if pred(s) {
                        result.insert(s);
                    }
                }
            } else {
                let mut cursors = [0usize; 4];
                let mut use_binary = [false; 4];
                let p0_len = p0.len();
                for k in 1..tri_count {
                    use_binary[k] = active[k].len() >= p0_len.saturating_mul(8);
                }
                'outer: for &id in p0 {
                    checked += 1;
                    cancellation_token.is_cancelled_sparse(checked)?;
                    for k in 1..tri_count {
                        let list = active[k];
                        if cursors[k] >= list.len() {
                            break 'outer;
                        }
                        if !contains_sorted_advancing(list, &mut cursors[k], id, use_binary[k]) {
                            continue 'outer;
                        }
                    }
                    let s = unsafe { inner.entries[id as usize].as_str_unbound() };
                    if pred(s) {
                        result.insert(s);
                    }
                }
            }
        }

        // Always verify names longer than TRIGRAM_PREFIX_LIMIT for 100% recall.
        for &id in &inner.long_name_ids {
            checked += 1;
            cancellation_token.is_cancelled_sparse(checked)?;
            let s = unsafe { inner.entries[id as usize].as_str_unbound() };
            if pred(s) {
                result.insert(s);
            }
        }

        Some(result)
    }

    fn scan_entries<'pool, F>(
        &'pool self,
        cancellation_token: CancellationToken,
        pred: F,
    ) -> Option<BTreeSet<&'pool str>>
    where
        F: Fn(&'pool str) -> bool + Sync,
    {
        cancellation_token.is_cancelled()?;
        let inner = self.inner.read();
        let entries = inner.entries.as_slice();
        if entries.len() >= PAR_SCAN_THRESHOLD {
            let matches = entries
                .par_chunks(PAR_CHUNK_SIZE)
                .try_fold(Vec::new, |mut local, chunk| -> Option<Vec<&'pool str>> {
                    cancellation_token.is_cancelled()?;
                    for entry in chunk {
                        let s = unsafe { entry.as_str_unbound() };
                        if pred(s) {
                            local.push(s);
                        }
                    }
                    Some(local)
                })
                .try_reduce(Vec::new, |mut a, mut b| {
                    cancellation_token.is_cancelled()?;
                    if a.len() < b.len() {
                        std::mem::swap(&mut a, &mut b);
                    }
                    a.extend(b);
                    Some(a)
                })?;
            Some(matches.into_iter().collect())
        } else {
            let mut result = BTreeSet::new();
            for (i, entry) in entries.iter().enumerate() {
                cancellation_token.is_cancelled_sparse(i)?;
                let s = unsafe { entry.as_str_unbound() };
                if pred(s) {
                    result.insert(s);
                }
            }
            Some(result)
        }
    }

    pub fn search_substr<'search, 'pool: 'search>(
        &'pool self,
        substr: &'search str,
        cancellation_token: CancellationToken,
    ) -> Option<BTreeSet<&'pool str>> {
        if substr.len() >= 3 {
            self.search_with_trigrams(substr.as_bytes(), cancellation_token, |s| {
                s.contains(substr)
            })
        } else {
            self.scan_entries(cancellation_token, |s| s.contains(substr))
        }
    }

    pub fn search_suffix<'search, 'pool: 'search>(
        &'pool self,
        suffix: &'search str,
        cancellation_token: CancellationToken,
    ) -> Option<BTreeSet<&'pool str>> {
        if suffix.len() >= 3 {
            self.search_with_trigrams(suffix.as_bytes(), cancellation_token, |s| {
                s.ends_with(suffix)
            })
        } else {
            self.scan_entries(cancellation_token, |s| s.ends_with(suffix))
        }
    }

    pub fn search_prefix<'search, 'pool: 'search>(
        &'pool self,
        prefix: &'search str,
        cancellation_token: CancellationToken,
    ) -> Option<BTreeSet<&'pool str>> {
        if prefix.len() >= 3 {
            self.search_with_trigrams(prefix.as_bytes(), cancellation_token, |s| {
                s.starts_with(prefix)
            })
        } else {
            self.scan_entries(cancellation_token, |s| s.starts_with(prefix))
        }
    }

    pub fn search_regex<'search, 'pool: 'search>(
        &'pool self,
        pattern: &Regex,
        cancellation_token: CancellationToken,
    ) -> Option<BTreeSet<&'pool str>> {
        self.scan_entries(cancellation_token, |s| pattern.is_match(s))
    }

    // `exact` should starts with a '\0', and ends with a '\0',
    // e.g. b"\0hello\0"
    pub fn search_exact<'search, 'pool: 'search>(
        &'pool self,
        exact: &'search str,
        cancellation_token: CancellationToken,
    ) -> Option<BTreeSet<&'pool str>> {
        cancellation_token.is_cancelled()?;
        let inner = self.inner.read();
        let mut result = BTreeSet::new();
        if let Some(&id) = inner.exact_map.get(exact) {
            result.insert(unsafe { inner.entries[id as usize].as_str_unbound() });
        }
        Some(result)
    }

    /// SIMD-accelerated ASCII case-insensitive substring search without regex.
    ///
    /// Expects `needle_lower` to be ASCII lowercase. Uses trigram inverted index
    /// acceleration for 3+ byte needles and zero-copy SIMD `memchr`/`memchr2`
    /// anchor scanning with `eq_ignore_ascii_case` verification.
    pub fn search_substr_ascii_ci<'search, 'pool: 'search>(
        &'pool self,
        needle_lower: &'search str,
        cancellation_token: CancellationToken,
    ) -> Option<BTreeSet<&'pool str>> {
        let needle_cow = normalize_ascii_lower(needle_lower);
        let needle = needle_cow.as_bytes();
        if needle.is_empty() {
            return self.scan_entries(cancellation_token, |_| true);
        }
        let searcher = AsciiCiSearcher::new(needle);
        if needle.len() >= 3 {
            self.search_with_trigrams(needle, cancellation_token, |s| {
                searcher.is_match(s.as_bytes())
            })
        } else {
            self.scan_entries(cancellation_token, |s| searcher.is_match(s.as_bytes()))
        }
    }

    /// Zero-allocation ASCII case-insensitive prefix search without regex.
    pub fn search_prefix_ascii_ci<'search, 'pool: 'search>(
        &'pool self,
        needle_lower: &'search str,
        cancellation_token: CancellationToken,
    ) -> Option<BTreeSet<&'pool str>> {
        let needle_cow = normalize_ascii_lower(needle_lower);
        let needle = needle_cow.as_bytes();
        if needle.len() >= 3 {
            self.search_with_trigrams(needle, cancellation_token, |s| {
                let b = s.as_bytes();
                b.len() >= needle.len() && b[..needle.len()].eq_ignore_ascii_case(needle)
            })
        } else {
            self.scan_entries(cancellation_token, |s| {
                let b = s.as_bytes();
                b.len() >= needle.len() && b[..needle.len()].eq_ignore_ascii_case(needle)
            })
        }
    }

    /// Zero-allocation ASCII case-insensitive suffix search without regex.
    pub fn search_suffix_ascii_ci<'search, 'pool: 'search>(
        &'pool self,
        needle_lower: &'search str,
        cancellation_token: CancellationToken,
    ) -> Option<BTreeSet<&'pool str>> {
        let needle_cow = normalize_ascii_lower(needle_lower);
        let needle = needle_cow.as_bytes();
        if needle.len() >= 3 {
            self.search_with_trigrams(needle, cancellation_token, |s| {
                let b = s.as_bytes();
                b.len() >= needle.len()
                    && b[b.len() - needle.len()..].eq_ignore_ascii_case(needle)
            })
        } else {
            self.scan_entries(cancellation_token, |s| {
                let b = s.as_bytes();
                b.len() >= needle.len()
                    && b[b.len() - needle.len()..].eq_ignore_ascii_case(needle)
            })
        }
    }

    /// Zero-allocation ASCII case-insensitive exact search without regex.
    pub fn search_exact_ascii_ci<'search, 'pool: 'search>(
        &'pool self,
        needle_lower: &'search str,
        cancellation_token: CancellationToken,
    ) -> Option<BTreeSet<&'pool str>> {
        cancellation_token.is_cancelled()?;
        let needle_cow = normalize_ascii_lower(needle_lower);
        let needle = needle_cow.as_bytes();
        let ci_hash = hash_ascii_lower(needle);
        let inner = self.inner.read();
        let mut result = BTreeSet::new();
        if let Some(bucket) = inner.ci_exact_map.get(&ci_hash) {
            for &id in bucket.as_slice() {
                let s = unsafe { inner.entries[id as usize].as_str_unbound() };
                if s.as_bytes().eq_ignore_ascii_case(needle) {
                    result.insert(s);
                }
            }
        }
        Some(result)
    }

    /// Case-insensitive ASCII subsequence fuzzy search capped at `max_results`.
    ///
    /// Skips candidates longer than 180 bytes or shorter than `needle_lower`.
    /// When more than `max_results` candidates match, retains the best-scoring
    /// matches ranked by `(span, first_match_pos, name_len)`.
    pub fn search_fuzzy_subsequence<'search, 'pool: 'search>(
        &'pool self,
        needle_lower: &'search str,
        max_results: usize,
        cancellation_token: CancellationToken,
    ) -> Option<BTreeSet<&'pool str>> {
        if needle_lower.is_empty() || max_results == 0 || !needle_lower.is_ascii() {
            return Some(BTreeSet::new());
        }
        cancellation_token.is_cancelled()?;
        let needle_cow = normalize_ascii_lower(needle_lower);
        let needle = needle_cow.as_bytes();
        let inner = self.inner.read();
        let entries = inner.entries.as_slice();
        let best = if entries.len() >= PAR_SCAN_THRESHOLD {
            entries
                .par_chunks(PAR_CHUNK_SIZE)
                .try_fold(
                    || BinaryHeap::with_capacity(max_results.min(256)),
                    |mut local, chunk| -> Option<BinaryHeap<((usize, usize, usize), &'pool str)>> {
                        cancellation_token.is_cancelled()?;
                        for entry in chunk {
                            let s = unsafe { entry.as_str_unbound() };
                            let bytes = s.as_bytes();
                            if bytes.len() > 180 || bytes.len() < needle.len() {
                                continue;
                            }
                            if let Some(score) = subsequence_score_ascii_ci(bytes, needle) {
                                heap_push_capped(&mut local, max_results, (score, s));
                            }
                        }
                        Some(local)
                    },
                )
                .try_reduce(
                    || BinaryHeap::with_capacity(max_results.min(256)),
                    |mut a, mut b| {
                        cancellation_token.is_cancelled()?;
                        if a.len() < b.len() {
                            std::mem::swap(&mut a, &mut b);
                        }
                        for item in b {
                            heap_push_capped(&mut a, max_results, item);
                        }
                        Some(a)
                    },
                )?
        } else {
            let mut heap: BinaryHeap<((usize, usize, usize), &'pool str)> =
                BinaryHeap::with_capacity(max_results.min(256));
            for (i, entry) in entries.iter().enumerate() {
                cancellation_token.is_cancelled_sparse(i)?;
                let s = unsafe { entry.as_str_unbound() };
                let bytes = s.as_bytes();
                if bytes.len() > 180 || bytes.len() < needle.len() {
                    continue;
                }
                if let Some(score) = subsequence_score_ascii_ci(bytes, needle) {
                    heap_push_capped(&mut heap, max_results, (score, s));
                }
            }
            heap
        };
        Some(best.into_iter().map(|(_, s)| s).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn guard<T>(value: Option<T>) -> T {
        value.expect("noop cancellation should not trigger")
    }

    fn substr<'pool>(pool: &'pool NamePool, needle: &str) -> BTreeSet<&'pool str> {
        guard(pool.search_substr(needle, CancellationToken::noop()))
    }

    fn suffix_search<'pool>(pool: &'pool NamePool, needle: &str) -> BTreeSet<&'pool str> {
        guard(pool.search_suffix(needle, CancellationToken::noop()))
    }

    fn prefix_search<'pool>(pool: &'pool NamePool, needle: &str) -> BTreeSet<&'pool str> {
        guard(pool.search_prefix(needle, CancellationToken::noop()))
    }

    fn exact_search<'pool>(pool: &'pool NamePool, needle: &str) -> BTreeSet<&'pool str> {
        guard(pool.search_exact(needle, CancellationToken::noop()))
    }

    fn regex_search<'pool>(pool: &'pool NamePool, pattern: &Regex) -> BTreeSet<&'pool str> {
        guard(pool.search_regex(pattern, CancellationToken::noop()))
    }

    #[test]
    fn test_search_substr_cancelled_returns_none() {
        let pool = NamePool::new();
        pool.push("alpha");
        pool.push("beta");

        let token = CancellationToken::new_search();
        // Move global active version forward so the token becomes cancelled.
        let _ = CancellationToken::new_search();

        assert!(pool.search_substr("a", token).is_none());
    }

    #[test]
    fn test_search_regex_partial_results_cancelled() {
        let pool = NamePool::new();
        for idx in 0..5 {
            pool.push(&format!("item{idx}"));
        }
        let token = CancellationToken::new_search();
        let _ = CancellationToken::new_search();
        let regex = Regex::new("item\\d").unwrap();

        assert!(pool.search_regex(&regex, token).is_none());
    }

    #[test]
    fn test_new() {
        let pool = NamePool::new();
        assert_eq!(pool.len(), 0);
    }

    #[test]
    fn test_push_basic() {
        let pool = NamePool::new();
        let s = pool.push("hello");
        assert_eq!(s, "hello");
    }

    #[test]
    fn test_push_multiple() {
        let pool = NamePool::new();
        let s1 = pool.push("foo");
        let s2 = pool.push("bar");
        let s3 = pool.push("baz");
        assert_eq!(s1, "foo");
        assert_eq!(s2, "bar");
        assert_eq!(s3, "baz");
    }

    #[test]
    fn test_push_empty_string() {
        let pool = NamePool::new();
        let s = pool.push("");
        assert_eq!(s, "");
    }

    #[test]
    fn test_push_unicode() {
        let pool = NamePool::new();
        let s = pool.push("こんにちは");
        assert_eq!(s, "こんにちは");
    }

    #[test]
    fn test_push_deduplication() {
        let pool = NamePool::new();
        let s1 = pool.push("hello");
        let s2 = pool.push("hello");
        assert_eq!(s1, s2);
        assert_eq!(s1, "hello");
    }

    #[test]
    fn test_search_substr() {
        let pool = NamePool::new();
        pool.push("hello");
        pool.push("world");
        pool.push("hello world");
        pool.push("hello world hello");

        let result = substr(&pool, "hello");
        assert_eq!(result.len(), 3);
        assert!(result.contains("hello"));
        assert!(result.contains("hello world"));
        assert!(result.contains("hello world hello"));
    }

    #[test]
    fn test_search_substr_2() {
        let pool = NamePool::new();
        pool.push("hello");
        pool.push("world");
        pool.push("hello world");

        let result = substr(&pool, "world");
        assert_eq!(result.len(), 2);
        assert!(result.contains("world"));
        assert!(result.contains("hello world"));
    }

    #[test]
    fn test_search_suffix() {
        let pool = NamePool::new();
        pool.push("hello");
        pool.push("world");
        pool.push("hello world");

        let suffix = "world";
        let result = suffix_search(&pool, suffix);
        assert_eq!(result.len(), 2);
        assert!(result.contains("world"));
        assert!(result.contains("hello world"));
    }

    #[test]
    fn test_search_prefix() {
        let pool = NamePool::new();
        pool.push("hello");
        pool.push("world");
        pool.push("hello world");

        let prefix = "hello";
        let result = prefix_search(&pool, prefix);
        assert_eq!(result.len(), 2);
        assert!(result.contains("hello"));
        assert!(result.contains("hello world"));
    }

    #[test]
    fn test_search_exact() {
        let pool = NamePool::new();
        pool.push("hello");
        pool.push("world");
        pool.push("hello world");

        let exact = "hello";
        let result = exact_search(&pool, exact);
        assert_eq!(result.len(), 1);
        assert!(result.contains("hello"));

        let exact = "world";
        let result = exact_search(&pool, exact);
        assert_eq!(result.len(), 1);
        assert!(result.contains("world"));
    }

    #[test]
    fn test_search_regex_basic() {
        use regex::Regex;

        let pool = NamePool::new();
        pool.push("hello");
        pool.push("world");
        pool.push("helloworld");

        let regex = Regex::new("hell.*").unwrap();
        let result = regex_search(&pool, &regex);
        assert_eq!(result.len(), 2);
        assert!(result.contains("hello"));
        assert!(result.contains("helloworld"));
    }

    #[test]
    fn test_search_regex_case_insensitive() {
        use regex::RegexBuilder;

        let pool = NamePool::new();
        pool.push("Alpha");
        pool.push("beta");

        let regex = RegexBuilder::new("alpha")
            .case_insensitive(true)
            .build()
            .unwrap();
        let result = regex_search(&pool, &regex);
        assert_eq!(result.len(), 1);
        assert!(result.contains("Alpha"));
    }

    #[test]
    fn test_search_nonexistent() {
        let pool = NamePool::new();
        pool.push("hello");
        pool.push("world");

        let result = substr(&pool, "nonexistent");
        assert!(result.is_empty());

        let result = substr(&pool, "nonexistent");
        assert!(result.is_empty());
    }

    #[test]
    fn test_search_partial_match() {
        let pool = NamePool::new();
        pool.push("hello");
        pool.push("world");
        pool.push("hell");

        let result = substr(&pool, "hell");
        assert_eq!(result.len(), 2);
        assert!(result.contains("hello"));
        assert!(result.contains("hell"));
    }

    #[test]
    fn test_search_exact_unicode() {
        let pool = NamePool::new();
        pool.push("こんにちは");
        pool.push("世界");
        pool.push("こんにちは世界");

        let exact = "こんにちは";
        let result = exact_search(&pool, exact);
        assert_eq!(result.len(), 1);
        assert!(result.contains("こんにちは"));

        let exact = "世界";
        let result = exact_search(&pool, exact);
        assert_eq!(result.len(), 1);
        assert!(result.contains("世界"));

        let exact = "こんにちは世界";
        let result = exact_search(&pool, exact);
        assert_eq!(result.len(), 1);
        assert!(result.contains("こんにちは世界"));
    }

    #[test]
    fn test_search_exact_no_overlap() {
        let pool = NamePool::new();
        pool.push("test");
        pool.push("testtest");
        pool.push("testtesttest");

        let exact = "test";
        let result = exact_search(&pool, exact);
        assert_eq!(result.len(), 1);
        assert!(result.contains("test"));

        let exact = "testtest";
        let result = exact_search(&pool, exact);
        assert_eq!(result.len(), 1);
        assert!(result.contains("testtest"));

        let exact = "testtesttest";
        let result = exact_search(&pool, exact);
        assert_eq!(result.len(), 1);
        assert!(result.contains("testtesttest"));
    }

    #[test]
    fn test_search_exact_with_embedded_nulls() {
        let pool = NamePool::new();
        pool.push("hello");
        pool.push("world");

        let exact = "\0\0hello\0";
        let result = exact_search(&pool, exact);
        assert!(result.is_empty());

        let exact = "\0hello\0\0";
        let result = exact_search(&pool, exact);
        assert!(result.is_empty());
    }

    #[test]
    fn test_search_exact_boundary_cases() {
        let pool = NamePool::new();
        pool.push("");
        pool.push("a");
        pool.push("ab");

        let exact = "";
        let result = exact_search(&pool, exact);
        assert_eq!(result.len(), 1);
        assert!(result.contains(""));

        let exact = "a";
        let result = exact_search(&pool, exact);
        assert_eq!(result.len(), 1);
        assert!(result.contains("a"));

        let exact = "ab";
        let result = exact_search(&pool, exact);
        assert_eq!(result.len(), 1);
        assert!(result.contains("ab"));
    }

    #[test]
    fn test_search_exact_similar_strings() {
        let pool = NamePool::new();
        pool.push("test");
        pool.push("testing");
        pool.push("tester");
        pool.push("test123");

        let exact = "test";
        let result = exact_search(&pool, exact);
        assert_eq!(result.len(), 1);
        assert!(result.contains("test"));

        let exact = "testing";
        let result = exact_search(&pool, exact);
        assert_eq!(result.len(), 1);
        assert!(result.contains("testing"));

        let exact = "tester";
        let result = exact_search(&pool, exact);
        assert_eq!(result.len(), 1);
        assert!(result.contains("tester"));

        let exact = "test123";
        let result = exact_search(&pool, exact);
        assert_eq!(result.len(), 1);
        assert!(result.contains("test123"));
    }

    #[test]
    fn test_search_unicode() {
        let pool = NamePool::new();
        pool.push("こんにちは");
        pool.push("世界");
        pool.push("こんにちは世界");

        let result = substr(&pool, "世界");
        assert_eq!(result.len(), 2);
        assert!(result.contains("世界"));
        assert!(result.contains("こんにちは世界"));
    }

    #[test]
    fn test_search_prefix_nonexistent() {
        let pool = NamePool::new();
        pool.push("hello");
        pool.push("world");

        let prefix = "nonexistent";
        let result = prefix_search(&pool, prefix);
        assert!(result.is_empty());
    }

    #[test]
    fn test_search_exact_nonexistent() {
        let pool = NamePool::new();
        pool.push("hello");
        pool.push("world");

        let exact = "nonexistent";
        let result = exact_search(&pool, exact);
        assert!(result.is_empty());
    }

    #[test]
    fn test_dedup_behavior_comparison() {
        let pool = NamePool::new();
        pool.push("hello");
        pool.push("hello world");
        pool.push("hello world hello");

        let substr_result: Vec<_> = substr(&pool, "hello").into_iter().collect();
        assert_eq!(substr_result.len(), 3);

        let exact_result: Vec<_> = exact_search(&pool, "hello").into_iter().collect();
        assert_eq!(exact_result.len(), 1);
        assert_eq!(exact_result[0], "hello");

        let mut unique_results = substr_result.clone();
        unique_results.sort();
        unique_results.dedup();
        assert_eq!(substr_result.len(), unique_results.len());
    }

    #[test]
    fn test_search_exact_performance_assumption() {
        let pool = NamePool::new();
        pool.push("abc");
        pool.push("abcabc");

        let exact = "abc";
        let result: Vec<_> = exact_search(&pool, exact).into_iter().collect();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0], "abc");

        let exact = "abcabc";
        let result: Vec<_> = exact_search(&pool, exact).into_iter().collect();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0], "abcabc");

        let exact = "ab";
        let result: Vec<_> = exact_search(&pool, exact).into_iter().collect();
        assert_eq!(result.len(), 0);
    }

    #[test]
    fn test_boundary_single_char() {
        let pool = NamePool::new();
        pool.push("a");
        let result: Vec<_> = substr(&pool, "a").into_iter().collect();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0], "a");

        let result: Vec<_> = substr(&pool, "a").into_iter().collect();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0], "a");

        pool.push("abc");
        let result: Vec<_> = substr(&pool, "a").into_iter().collect();
        assert_eq!(result.len(), 2);

        let result: Vec<_> = substr(&pool, "b").into_iter().collect();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0], "abc");

        let result: Vec<_> = substr(&pool, "c").into_iter().collect();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0], "abc");
    }

    #[test]
    fn test_boundary_very_long_strings() {
        let pool = NamePool::new();
        let long_string = "a".repeat(500);
        let medium_string = "b".repeat(250);

        pool.push(&long_string);
        pool.push(&medium_string);

        let result: Vec<_> = substr(&pool, "a").into_iter().collect();
        assert_eq!(result.len(), 1);

        let result: Vec<_> = substr(&pool, "b").into_iter().collect();
        assert_eq!(result.len(), 1);

        let middle_substr = "a".repeat(100);
        let result: Vec<_> = substr(&pool, &middle_substr).into_iter().collect();
        assert_eq!(result.len(), 1);
    }

    #[test]
    fn test_boundary_special_characters() {
        let pool = NamePool::new();
        pool.push("hello\nworld");
        pool.push("tab\there");
        pool.push("quote\"here");
        pool.push("backslash\\here");
        pool.push("unicode🚀test");

        let result: Vec<_> = substr(&pool, "hello\nworld").into_iter().collect();
        assert_eq!(result.len(), 1);

        let result: Vec<_> = substr(&pool, "tab\there").into_iter().collect();
        assert_eq!(result.len(), 1);

        let result: Vec<_> = substr(&pool, "quote\"here").into_iter().collect();
        assert_eq!(result.len(), 1);

        let result: Vec<_> = substr(&pool, "backslash\\here").into_iter().collect();
        assert_eq!(result.len(), 1);

        let result: Vec<_> = substr(&pool, "unicode🚀test").into_iter().collect();
        assert_eq!(result.len(), 1);
    }

    #[test]
    fn test_boundary_overlapping_patterns() {
        let pool = NamePool::new();
        pool.push("aaa");
        pool.push("aaaa");
        pool.push("aaaaa");

        let result: Vec<_> = substr(&pool, "aa").into_iter().collect();
        assert_eq!(result.len(), 3);

        let mut unique_results = result.clone();
        unique_results.sort();
        unique_results.dedup();
        assert_eq!(result.len(), unique_results.len());
    }

    #[test]
    fn test_corner_many_duplicates() {
        let pool = NamePool::new();
        // Push the same string many times
        for _ in 0..100 {
            pool.push("duplicate");
        }
        assert_eq!(pool.len(), 1); // Should only store one unique string

        let result = exact_search(&pool, "duplicate");
        assert_eq!(result.len(), 1);
        assert!(result.contains("duplicate"));
    }

    #[test]
    fn test_corner_capacity_overflow() {
        let pool = NamePool::new();
        // Fill with small strings first
        for i in 0..50 {
            pool.push(&format!("str{i}"));
        }

        // Try to add a very long string that might not fit
        let long_str = "x".repeat(800);
        pool.push(&long_str); // This should succeed as it goes to a new cache line

        let result: Vec<_> = substr(&pool, &long_str).into_iter().collect();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0], long_str);
    }

    #[test]
    fn test_corner_exact_boundary_strings() {
        let pool = NamePool::new();
        // Test strings that are exactly at various boundaries
        pool.push(""); // Empty
        pool.push("x"); // Single char
        pool.push("xy"); // Two chars
        pool.push("xyz"); // Three chars

        let result = exact_search(&pool, "");
        assert_eq!(result.len(), 1);
        assert!(result.contains(""));

        let result = exact_search(&pool, "x");
        assert_eq!(result.len(), 1);
        assert!(result.contains("x"));

        let result = exact_search(&pool, "xy");
        assert_eq!(result.len(), 1);
        assert!(result.contains("xy"));

        let result = exact_search(&pool, "xyz");
        assert_eq!(result.len(), 1);
        assert!(result.contains("xyz"));
    }

    #[test]
    fn test_corner_search_longer_than_strings() {
        let pool = NamePool::new();
        pool.push("hi");
        pool.push("hello");

        // Search for pattern longer than any string
        let result = substr(&pool, "helloworld");
        assert!(result.is_empty());

        let result = substr(&pool, "helloworld");
        assert!(result.is_empty());
    }

    #[test]
    fn test_corner_multiple_cache_lines() {
        let pool = NamePool::new();
        // Fill first cache line
        for i in 0..100 {
            pool.push(&format!("line1_{i}"));
        }

        // Add to second cache line
        for i in 0..100 {
            pool.push(&format!("line2_{i}"));
        }

        // Search should work across all cache lines
        let result = substr(&pool, "line1_");
        assert_eq!(result.len(), 100);

        let result = substr(&pool, "line2_");
        assert_eq!(result.len(), 100);

        // Total unique strings
        assert_eq!(pool.len(), 200);
    }

    #[test]
    fn test_corner_prefix_suffix_relationships() {
        let pool = NamePool::new();
        pool.push("a");
        pool.push("ab");
        pool.push("abc");
        pool.push("abcd");

        // Test prefix searches
        let result = prefix_search(&pool, "a");
        assert_eq!(result.len(), 4); // All strings start with "a"

        let result = prefix_search(&pool, "ab");
        assert_eq!(result.len(), 3); // "ab", "abc", "abcd"

        let result = prefix_search(&pool, "abc");
        assert_eq!(result.len(), 2); // "abc", "abcd"

        let result = prefix_search(&pool, "abcd");
        assert_eq!(result.len(), 1); // "abcd"

        // Test suffix searches
        let result = suffix_search(&pool, "d");
        assert_eq!(result.len(), 1); // "abcd"

        let result = suffix_search(&pool, "cd");
        assert_eq!(result.len(), 1); // "abcd"

        let result = suffix_search(&pool, "bcd");
        assert_eq!(result.len(), 1); // "abcd"
    }

    #[test]
    fn test_corner_control_characters() {
        let pool = NamePool::new();
        pool.push("line1\nline2");
        pool.push("tab\there");
        pool.push("null\0byte");
        pool.push("bell\x07sound");

        let result = substr(&pool, "line1\nline2");
        assert_eq!(result.len(), 1);

        let result = substr(&pool, "tab\there");
        assert_eq!(result.len(), 1);

        let result = substr(&pool, "null\0byte");
        assert_eq!(result.len(), 1);

        let result = substr(&pool, "bell\x07sound");
        assert_eq!(result.len(), 1);
    }

    #[test]
    fn test_corner_unicode_edge_cases() {
        let pool = NamePool::new();
        pool.push("café");
        pool.push("naïve");
        pool.push("Москва"); // Cyrillic
        pool.push("東京"); // Japanese
        pool.push("🚀🌟"); // Emojis
        pool.push("e\u{0301}"); // Combining character

        let result = substr(&pool, "café");
        assert_eq!(result.len(), 1);

        let result = substr(&pool, "naïve");
        assert_eq!(result.len(), 1);

        let result = substr(&pool, "Москва");
        assert_eq!(result.len(), 1);

        let result = substr(&pool, "東京");
        assert_eq!(result.len(), 1);

        let result = substr(&pool, "🚀🌟");
        assert_eq!(result.len(), 1);

        let result = substr(&pool, "e\u{0301}");
        assert_eq!(result.len(), 1);
    }

    #[test]
    fn test_corner_search_result_deduplication() {
        let pool = NamePool::new();
        pool.push("abab");
        pool.push("ababa");

        // "ab" appears in both strings, but should only be returned once per string
        let result: Vec<_> = substr(&pool, "ab").into_iter().collect();
        assert_eq!(result.len(), 2); // Two strings contain "ab"
        assert!(result.contains(&"abab"));
        assert!(result.contains(&"ababa"));
    }

    #[test]
    fn test_corner_exact_vs_substring() {
        let pool = NamePool::new();
        pool.push("test");
        pool.push("testing");
        pool.push("atestb");

        // Exact search for "test"
        let exact_result = exact_search(&pool, "test");
        assert_eq!(exact_result.len(), 1);
        assert!(exact_result.contains("test"));

        // Substring search for "test"
        let substr_result = substr(&pool, "test");
        assert_eq!(substr_result.len(), 3); // "test", "testing", "atestb"
        assert!(substr_result.contains("test"));
        assert!(substr_result.contains("testing"));
        assert!(substr_result.contains("atestb"));
    }

    #[test]
    fn test_corner_zero_width_strings() {
        let pool = NamePool::new();
        pool.push("");
        pool.push("a");
        pool.push("");

        // Should only have one empty string due to deduplication
        assert_eq!(pool.len(), 2);

        let result = exact_search(&pool, "");
        assert_eq!(result.len(), 1);
        assert!(result.contains(""));
    }

    #[test]
    fn test_corner_large_number_of_small_strings() {
        let pool = NamePool::new();
        // Add many small strings
        for i in 0..1000 {
            pool.push(&i.to_string());
        }

        assert_eq!(pool.len(), 1000);

        // Search for a specific number
        let result = exact_search(&pool, "42");
        assert_eq!(result.len(), 1);
        assert!(result.contains("42"));

        // Search for a pattern that appears in many strings
        let result = substr(&pool, "1");
        assert_eq!(result.len(), 271);
    }

    #[test]
    fn test_search_substr_ascii_ci_basic_and_utf8() {
        let pool = NamePool::new();
        pool.push("package.json");
        pool.push("Package.JSON");
        pool.push("README.md");
        pool.push("我的Config文件.toml");
        pool.push("🚀CONFIG_TEST");
        pool.push("a");
        let long_mixed = format!("{}CoNfIg{}", "X".repeat(300), "y".repeat(300));
        pool.push(&long_mixed);
        let long_miss = "z".repeat(600);
        pool.push(&long_miss);

        let result = guard(pool.search_substr_ascii_ci("config", CancellationToken::noop()));
        assert_eq!(result.len(), 3);
        assert!(result.contains("我的Config文件.toml"));
        assert!(result.contains("🚀CONFIG_TEST"));
        assert!(result.contains(long_mixed.as_str()));

        let pkg = guard(pool.search_substr_ascii_ci("package", CancellationToken::noop()));
        assert_eq!(pkg.len(), 2);
        assert!(pkg.contains("package.json"));
        assert!(pkg.contains("Package.JSON"));

        let all = guard(pool.search_substr_ascii_ci("", CancellationToken::noop()));
        assert_eq!(all.len(), 8);
    }

    #[test]
    fn test_search_prefix_suffix_exact_ascii_ci() {
        let pool = NamePool::new();
        pool.push("Cargo.toml");
        pool.push("cargo.TOML.bak");
        pool.push("my_CARGO.toml");
        pool.push("中文.toml");
        pool.push("é.toml");

        let prefix = guard(pool.search_prefix_ascii_ci("cargo", CancellationToken::noop()));
        assert_eq!(prefix.len(), 2);
        assert!(prefix.contains("Cargo.toml"));
        assert!(prefix.contains("cargo.TOML.bak"));

        let suffix = guard(pool.search_suffix_ascii_ci(".toml", CancellationToken::noop()));
        assert_eq!(suffix.len(), 4);
        assert!(suffix.contains("Cargo.toml"));
        assert!(suffix.contains("my_CARGO.toml"));
        assert!(suffix.contains("中文.toml"));
        assert!(suffix.contains("é.toml"));

        let exact = guard(pool.search_exact_ascii_ci("cargo.toml", CancellationToken::noop()));
        assert_eq!(exact.len(), 1);
        assert!(exact.contains("Cargo.toml"));
    }

    #[test]
    fn test_search_ascii_ci_cancelled_returns_none() {
        let pool = NamePool::new();
        for i in 0..8 {
            pool.push(&format!("Item_{i}.rs"));
        }
        let token = CancellationToken::new_search();
        let _ = CancellationToken::new_search();

        assert!(pool.search_substr_ascii_ci("item", token).is_none());
        assert!(pool.search_prefix_ascii_ci("item", token).is_none());
        assert!(pool.search_suffix_ascii_ci(".rs", token).is_none());
        assert!(pool.search_exact_ascii_ci("item_0.rs", token).is_none());
        assert!(pool.search_fuzzy_subsequence("itmr", 10, token).is_none());
    }

    #[test]
    fn test_search_fuzzy_subsequence_package_json() {
        let pool = NamePool::new();
        pool.push("package.json");
        pool.push("README.md");
        pool.push("src/lib.rs");
        // Candidate exceeding 180-byte limit must be skipped
        let overlong = format!("p{}c{}k{}j", "a".repeat(90), "b".repeat(90), "c".repeat(10));
        assert!(overlong.len() > 180);
        pool.push(&overlong);

        let result = guard(pool.search_fuzzy_subsequence("pckj", 50, CancellationToken::noop()));
        assert_eq!(result.len(), 1);
        assert!(result.contains("package.json"));

        // Best-span cap retention: 250 noisy long names must not evict tight "package.json"
        for i in 0..250 {
            pool.push(&format!("a{i:03}_p_xxxxxx_c_xxxxxx_k_xxxxxx_j.txt"));
        }
        let capped = guard(pool.search_fuzzy_subsequence("pckj", 5, CancellationToken::noop()));
        assert_eq!(capped.len(), 5);
        assert!(capped.contains("package.json"));

        // Empty or non-ASCII needle returns empty set
        assert!(
            guard(pool.search_fuzzy_subsequence("", 50, CancellationToken::noop())).is_empty()
        );
        assert!(
            guard(pool.search_fuzzy_subsequence("文", 50, CancellationToken::noop())).is_empty()
        );
    }

    #[test]
    fn test_ascii_ci_helpers_accept_uppercase_needles() {
        assert!(contains_ascii_ci("package.json", "ACK"));
        assert!(starts_with_ascii_ci("package.json", "PACK"));
        assert!(ends_with_ascii_ci("package.json", ".JSON"));
        assert!(eq_ascii_ci("Package.Json", "PACKAGE.JSON"));

        let pool = NamePool::new();
        pool.push("package.json");
        pool.push("Cargo.toml");
        pool.push("README.md");

        let substr_res = guard(pool.search_substr_ascii_ci("ACKAGE", CancellationToken::noop()));
        assert_eq!(substr_res.len(), 1);
        assert!(substr_res.contains("package.json"));

        let prefix_res = guard(pool.search_prefix_ascii_ci("CARG", CancellationToken::noop()));
        assert_eq!(prefix_res.len(), 1);
        assert!(prefix_res.contains("Cargo.toml"));

        let suffix_res = guard(pool.search_suffix_ascii_ci(".MD", CancellationToken::noop()));
        assert_eq!(suffix_res.len(), 1);
        assert!(suffix_res.contains("README.md"));

        let exact_res = guard(pool.search_exact_ascii_ci("CARGO.TOML", CancellationToken::noop()));
        assert_eq!(exact_res.len(), 1);
        assert!(exact_res.contains("Cargo.toml"));

        let fuzzy_res = guard(pool.search_fuzzy_subsequence("PCKJ", 50, CancellationToken::noop()));
        assert_eq!(fuzzy_res.len(), 1);
        assert!(fuzzy_res.contains("package.json"));
    }

    #[test]
    fn test_micro_bench_ascii_ci_vs_regex() {
        use regex::RegexBuilder;
        use std::time::Instant;

        let pool = NamePool::new();
        for i in 0..20_000 {
            match i % 5 {
                0 => pool.push(&format!("component_view_{i}.tsx")),
                1 => pool.push(&format!("ServiceConfigHandler_{i}.rs")),
                2 => pool.push(&format!("asset_bundle_cache_{i}.wasm")),
                3 => pool.push(&format!("文档_备份_{i}.pdf")),
                _ => pool.push(&format!("module_registry_item_{i}.json")),
            };
        }

        let needle = "config";

        // End-to-end including Regex compile cost (what a fresh search actually pays)
        let t_simd = Instant::now();
        let simd_res = guard(pool.search_substr_ascii_ci(needle, CancellationToken::noop()));
        let simd_dur = t_simd.elapsed();

        let t_regex_total = Instant::now();
        let regex = RegexBuilder::new(needle)
            .case_insensitive(true)
            .build()
            .unwrap();
        let regex_res = guard(pool.search_regex(&regex, CancellationToken::noop()));
        let regex_total_dur = t_regex_total.elapsed();

        let t_regex_scan = Instant::now();
        let _ = guard(pool.search_regex(&regex, CancellationToken::noop()));
        let regex_scan_dur = t_regex_scan.elapsed();

        // Also test a zero-hit query to isolate pure scan speed without BTreeSet insert overhead
        let miss = "zzzz_no_match";
        let miss_re = RegexBuilder::new(miss)
            .case_insensitive(true)
            .build()
            .unwrap();
        let t_simd_miss = Instant::now();
        let simd_miss = guard(pool.search_substr_ascii_ci(miss, CancellationToken::noop()));
        let simd_miss_dur = t_simd_miss.elapsed();

        let t_regex_miss = Instant::now();
        let regex_miss = guard(pool.search_regex(&miss_re, CancellationToken::noop()));
        let regex_miss_dur = t_regex_miss.elapsed();

        assert_eq!(simd_res, regex_res);
        assert_eq!(simd_res.len(), 4_000);
        assert_eq!(simd_miss, regex_miss);
        assert!(simd_miss.is_empty());
        println!(
            "ASCII-CI substr (20k names, 4k hits): simd={simd_dur:?}, regex_total={regex_total_dur:?} ({:.2}x), regex_scan={regex_scan_dur:?} ({:.2}x)",
            regex_total_dur.as_secs_f64() / simd_dur.as_secs_f64().max(1e-9),
            regex_scan_dur.as_secs_f64() / simd_dur.as_secs_f64().max(1e-9),
        );
        println!(
            "ASCII-CI substr (20k names, 0 hits): simd={simd_miss_dur:?}, regex_scan={regex_miss_dur:?} ({:.2}x)",
            regex_miss_dur.as_secs_f64() / simd_miss_dur.as_secs_f64().max(1e-9),
        );
    }

    #[test]
    fn test_concurrent_rwlock_push_and_search() {
        use std::sync::Arc;
        use std::thread;

        let pool = Arc::new(NamePool::new());
        let p_initial = pool.push("anchor_stable_name.rs");
        let initial_ptr = p_initial.as_ptr();
        let initial_len = p_initial.len();

        // Force multiple slab chunks while readers run concurrently.
        let mut handles = Vec::new();
        for t in 0..4 {
            let pool_w = Arc::clone(&pool);
            handles.push(thread::spawn(move || {
                for i in 0..2_000 {
                    let name = format!("worker_{t}_file_{i:04}_payload_{}.rs", "x".repeat(40));
                    let interned = pool_w.push(&name);
                    assert_eq!(interned, name);
                }
            }));
        }
        for r in 0..4 {
            let pool_r = Arc::clone(&pool);
            handles.push(thread::spawn(move || {
                for _ in 0..25 {
                    let exact = guard(pool_r.search_exact("anchor_stable_name.rs", CancellationToken::noop()));
                    assert!(exact.contains("anchor_stable_name.rs"));
                    let ci = guard(pool_r.search_substr_ascii_ci(&format!("worker_{r}"), CancellationToken::noop()));
                    for s in ci {
                        assert!(contains_ascii_ci(s, &format!("worker_{r}")));
                    }
                    let short = guard(pool_r.search_substr_ascii_ci("rs", CancellationToken::noop()));
                    assert!(short.contains("anchor_stable_name.rs"));
                }
            }));
        }
        for h in handles {
            h.join().expect("thread panicked");
        }

        // Pointer address must never have moved after thousands of concurrent inserts.
        let p_after = pool.push("anchor_stable_name.rs");
        assert_eq!(p_after.as_ptr(), initial_ptr);
        assert_eq!(p_after.len(), initial_len);
        assert_eq!(pool.len(), 1 + 4 * 2_000);
    }

    #[test]
    fn test_long_names_and_utf8_trigram_recall() {
        let pool = NamePool::new();
        // Normal names do NOT contain "zxq" anywhere.
        for i in 0..200 {
            pool.push(&format!("normal_file_{i}.txt"));
        }
        // Long name (> 200B) where unique needle "ZxqUnique" appears strictly past byte 128.
        let long_prefix = "P".repeat(160);
        let long_name = format!("{long_prefix}_ZxqUnique_tail_{}.JSON", "q".repeat(40));
        assert!(long_name.len() > 200);
        pool.push(&long_name);

        // Oversized name (> 1 MiB slab chunk) goes to dedicated Box/OwnedBuf allocation.
        let huge_name = format!("{}_HUGE_NEEDLE_{}", "m".repeat(SLAB_CHUNK_SIZE + 64), "n".repeat(32));
        pool.push(&huge_name);

        // Chinese & mixed UTF-8 names (>= 3 UTF-8 bytes).
        pool.push("项目报告_2026_最终版.pdf");
        pool.push("财务报表_2026_草稿.xlsx");
        pool.push("README_中文说明.md");

        // Missing trigram in normal pool MUST still find long_name via long_name_ids!
        let r_ci = guard(pool.search_substr_ascii_ci("zxqunique", CancellationToken::noop()));
        assert_eq!(r_ci.len(), 1);
        assert!(r_ci.contains(long_name.as_str()));

        let r_cs = guard(pool.search_substr("ZxqUnique", CancellationToken::noop()));
        assert_eq!(r_cs.len(), 1);
        assert!(r_cs.contains(long_name.as_str()));

        let r_prefix_ci = guard(pool.search_prefix_ascii_ci("pppppppp", CancellationToken::noop()));
        assert_eq!(r_prefix_ci.len(), 1);
        assert!(r_prefix_ci.contains(long_name.as_str()));

        let r_suffix_ci = guard(pool.search_suffix_ascii_ci(".json", CancellationToken::noop()));
        assert_eq!(r_suffix_ci.len(), 1);
        assert!(r_suffix_ci.contains(long_name.as_str()));

        let r_exact_ci = guard(pool.search_exact_ascii_ci(&long_name.to_ascii_lowercase(), CancellationToken::noop()));
        assert_eq!(r_exact_ci.len(), 1);
        assert!(r_exact_ci.contains(long_name.as_str()));

        let r_huge = guard(pool.search_substr_ascii_ci("huge_needle", CancellationToken::noop()));
        assert_eq!(r_huge.len(), 1);
        assert!(r_huge.contains(huge_name.as_str()));

        let r_zh = guard(pool.search_substr("报告", CancellationToken::noop()));
        assert_eq!(r_zh.len(), 1);
        assert!(r_zh.contains("项目报告_2026_最终版.pdf"));

        let r_zh_2026 = guard(pool.search_substr("2026", CancellationToken::noop()));
        assert_eq!(r_zh_2026.len(), 2);

        let r_zh_prefix = guard(pool.search_prefix("财务报表", CancellationToken::noop()));
        assert_eq!(r_zh_prefix.len(), 1);

        let r_zh_suffix = guard(pool.search_suffix("最终版.pdf", CancellationToken::noop()));
        assert_eq!(r_zh_suffix.len(), 1);
    }

    #[test]
    fn test_equivalence_with_linear_btreeset_all_modes() {
        let pool = NamePool::new();
        let mut legacy = BTreeSet::<Box<str>>::new();

        let mut samples: Vec<String> = vec![
            "".into(),
            "a".into(),
            "A".into(),
            "ab".into(),
            "AB".into(),
            "abc".into(),
            "ABC".into(),
            "report.pdf".into(),
            "Report.PDF".into(),
            "REPORT_2026.csv".into(),
            "invoice_001.pdf".into(),
            "pkg-lock.json".into(),
            "aaaaaaa".into(),
            "项目报告.docx".into(),
            format!("{}_end_Report_tail_{}", "x".repeat(150), "y".repeat(60)),
            format!("{}_only_long_zkw_{}", "b".repeat(180), "c".repeat(40)),
        ];
        // Cross the PAR_SCAN_THRESHOLD (16_384) to verify both parallel and sequential paths.
        for i in 0..17_000 {
            let s = match i % 7 {
                0 => format!("report_annual_{i}.pdf"),
                1 => format!("Report_Q{}_{i}.XLSX", (i % 4) + 1),
                2 => format!("invoice_{i:05}.pdf"),
                3 => format!("pkg_module_{i}.ts"),
                4 => format!("component_{i}.TSX"),
                5 => format!("文档_记录_{i}.md"),
                _ => format!("asset_{i:05}.png"),
            };
            samples.push(s);
        }
        for s in &samples {
            pool.push(s);
            legacy.insert(s.as_str().into());
        }
        assert_eq!(pool.len(), legacy.len());

        let to_owned = |set: BTreeSet<&str>| -> BTreeSet<String> {
            set.into_iter().map(str::to_owned).collect()
        };

        for q in ["", "a", "ts", "ab", "abc", "report", "Report", "pkg", "invoice", ".pdf", ".ts", "报告", "zkw", "missing_xyz", "aaaaaa"] {
            let q_lo = q.to_ascii_lowercase();

            assert_eq!(
                to_owned(guard(pool.search_exact(q, CancellationToken::noop()))),
                legacy.iter().filter(|s| &***s == q).map(|s| s.to_string()).collect::<BTreeSet<_>>(),
                "exact mismatch for {q:?}"
            );
            assert_eq!(
                to_owned(guard(pool.search_exact_ascii_ci(q, CancellationToken::noop()))),
                legacy.iter().filter(|s| eq_ascii_ci(s, &q_lo)).map(|s| s.to_string()).collect::<BTreeSet<_>>(),
                "exact_ascii_ci mismatch for {q:?}"
            );
            assert_eq!(
                to_owned(guard(pool.search_substr(q, CancellationToken::noop()))),
                legacy.iter().filter(|s| s.contains(q)).map(|s| s.to_string()).collect::<BTreeSet<_>>(),
                "substr mismatch for {q:?}"
            );
            assert_eq!(
                to_owned(guard(pool.search_substr_ascii_ci(q, CancellationToken::noop()))),
                legacy.iter().filter(|s| contains_ascii_ci(s, &q_lo)).map(|s| s.to_string()).collect::<BTreeSet<_>>(),
                "substr_ascii_ci mismatch for {q:?}"
            );
            assert_eq!(
                to_owned(guard(pool.search_prefix(q, CancellationToken::noop()))),
                legacy.iter().filter(|s| s.starts_with(q)).map(|s| s.to_string()).collect::<BTreeSet<_>>(),
                "prefix mismatch for {q:?}"
            );
            assert_eq!(
                to_owned(guard(pool.search_prefix_ascii_ci(q, CancellationToken::noop()))),
                legacy.iter().filter(|s| starts_with_ascii_ci(s, &q_lo)).map(|s| s.to_string()).collect::<BTreeSet<_>>(),
                "prefix_ascii_ci mismatch for {q:?}"
            );
            assert_eq!(
                to_owned(guard(pool.search_suffix(q, CancellationToken::noop()))),
                legacy.iter().filter(|s| s.ends_with(q)).map(|s| s.to_string()).collect::<BTreeSet<_>>(),
                "suffix mismatch for {q:?}"
            );
            assert_eq!(
                to_owned(guard(pool.search_suffix_ascii_ci(q, CancellationToken::noop()))),
                legacy.iter().filter(|s| ends_with_ascii_ci(s, &q_lo)).map(|s| s.to_string()).collect::<BTreeSet<_>>(),
                "suffix_ascii_ci mismatch for {q:?}"
            );
        }

        // Regex equivalence across PAR_SCAN_THRESHOLD.
        let re = Regex::new("^invoice_001\\d{2}\\.pdf$").unwrap();
        assert_eq!(
            to_owned(guard(pool.search_regex(&re, CancellationToken::noop()))),
            legacy.iter().filter(|s| re.is_match(s)).map(|s| s.to_string()).collect::<BTreeSet<_>>()
        );

        // Fuzzy subsequence equivalence across PAR_SCAN_THRESHOLD.
        let needle = "rpt26";
        let mut expected_heap: BinaryHeap<((usize, usize, usize), &str)> = BinaryHeap::new();
        for s in &legacy {
            let bytes = s.as_bytes();
            if bytes.len() > 180 || bytes.len() < needle.len() {
                continue;
            }
            if let Some(score) = subsequence_score_ascii_ci(bytes, needle.as_bytes()) {
                heap_push_capped(&mut expected_heap, 25, (score, s.as_ref()));
            }
        }
        let expected_fuzzy: BTreeSet<String> = expected_heap
            .into_iter()
            .map(|(_, s)| s.to_owned())
            .collect();
        assert_eq!(
            to_owned(guard(pool.search_fuzzy_subsequence(needle, 25, CancellationToken::noop()))),
            expected_fuzzy
        );
    }

    #[test]
    fn test_bench_200k_arena_trigram_vs_btreeset() {
        use std::hint::black_box;
        use std::time::{Duration, Instant};

        const N: usize = 200_000;
        let pool = NamePool::new();
        let mut legacy = BTreeSet::<Box<str>>::new();

        for i in 0..N {
            let name = match i % 100 {
                0 => format!("Invoice_2026_{i:06}.pdf"),
                1 => format!("annual_Report_summary_{i:06}.xlsx"),
                2 => format!("pkg_registry_manifest_{i:06}.json"),
                3..=17 => format!("feature_module_{i:06}.ts"),
                18..=25 => format!("ui_component_{i:06}.tsx"),
                26..=35 => format!("service_handler_{i:06}.rs"),
                36..=45 => format!("文档_资料归档_{i:06}.pdf"),
                46..=60 => format!("photo_backup_img_{i:06}.jpg"),
                61..=75 => format!("build_artifact_chunk_{i:06}.js"),
                76..=85 => format!("config_profile_env_{i:06}.yaml"),
                _ => format!("data_snapshot_archive_{i:06}.tar.gz"),
            };
            pool.push(&name);
            legacy.insert(name.into_boxed_str());
        }
        assert_eq!(pool.len(), N);

        let iters = if cfg!(debug_assertions) { 1usize } else { 5usize };
        let exact_target = "Invoice_2026_150000.pdf";

        fn bench<'a, F1, F2>(iters: usize, label: &str, old_fn: F1, new_fn: F2)
        where
            F1: Fn() -> BTreeSet<&'a str>,
            F2: Fn() -> BTreeSet<&'a str>,
        {
            // Warm up once for fairness and assert exact set equality.
            let old_res = black_box(old_fn());
            let new_res = black_box(new_fn());
            assert_eq!(old_res, new_res, "result mismatch on {label}");
            let hits = new_res.len();
            drop(old_res);
            drop(new_res);

            let t0 = Instant::now();
            for _ in 0..iters {
                let _ = black_box(old_fn());
            }
            let old_avg = Duration::from_secs_f64(t0.elapsed().as_secs_f64() / iters as f64);

            let t1 = Instant::now();
            for _ in 0..iters {
                let _ = black_box(new_fn());
            }
            let new_avg = Duration::from_secs_f64(t1.elapsed().as_secs_f64() / iters as f64);

            let speedup = old_avg.as_secs_f64() / new_avg.as_secs_f64().max(1e-12);
            println!(
                "[200k bench] {label:<28} hits={hits:<6} BTreeSet={old_avg:>10.3?}  NewPool={new_avg:>10.3?}  speedup={speedup:>9.1}x"
            );
        }

        bench(
            iters,
            "exact",
            || {
                let mut res = BTreeSet::new();
                for x in &legacy {
                    if &**x == exact_target {
                        res.insert(x.as_ref());
                    }
                }
                res
            },
            || guard(pool.search_exact(exact_target, CancellationToken::noop())),
        );

        bench(
            iters,
            "substr_ascii_ci(\"report\")",
            || {
                let mut res = BTreeSet::new();
                for x in &legacy {
                    if contains_ascii_ci(x, "report") {
                        res.insert(x.as_ref());
                    }
                }
                res
            },
            || guard(pool.search_substr_ascii_ci("report", CancellationToken::noop())),
        );

        bench(
            iters,
            "substr_ascii_ci(\"pkg\")",
            || {
                let mut res = BTreeSet::new();
                for x in &legacy {
                    if contains_ascii_ci(x, "pkg") {
                        res.insert(x.as_ref());
                    }
                }
                res
            },
            || guard(pool.search_substr_ascii_ci("pkg", CancellationToken::noop())),
        );

        bench(
            iters,
            "prefix_ascii_ci(\"invoice\")",
            || {
                let mut res = BTreeSet::new();
                for x in &legacy {
                    if starts_with_ascii_ci(x, "invoice") {
                        res.insert(x.as_ref());
                    }
                }
                res
            },
            || guard(pool.search_prefix_ascii_ci("invoice", CancellationToken::noop())),
        );

        bench(
            iters,
            "substr_ascii_ci(\"ts\")",
            || {
                let mut res = BTreeSet::new();
                for x in &legacy {
                    if contains_ascii_ci(x, "ts") {
                        res.insert(x.as_ref());
                    }
                }
                res
            },
            || guard(pool.search_substr_ascii_ci("ts", CancellationToken::noop())),
        );
    }
}
