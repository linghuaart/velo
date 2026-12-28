use rayon::{
    iter::{IntoParallelIterator, ParallelBridge},
    prelude::ParallelIterator,
};
use serde::{Deserialize, Serialize};
use serde_repr::{Deserialize_repr, Serialize_repr};
use std::{
    fs::{self, Metadata},
    io::{Error, ErrorKind},
    num::NonZeroU64,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, AtomicUsize, Ordering},
    time::UNIX_EPOCH,
};

#[derive(Serialize, Debug, PartialEq, Eq)]
pub struct Node {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<Node>,
    pub name: Box<str>,
    pub metadata: Option<NodeMetadata>,
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy, PartialEq, Eq)]
pub struct NodeMetadata {
    pub r#type: NodeFileType,
    pub size: u64,
    pub ctime: Option<NonZeroU64>,
    pub mtime: Option<NonZeroU64>,
}

impl From<Metadata> for NodeMetadata {
    fn from(metadata: Metadata) -> Self {
        Self::new(&metadata)
    }
}

impl NodeMetadata {
    fn new(metadata: &Metadata) -> Self {
        let r#type = metadata.file_type().into();
        let size = metadata.size();
        let ctime = metadata
            .created()
            .ok()
            .and_then(|x| x.duration_since(UNIX_EPOCH).ok())
            .and_then(|x| NonZeroU64::new(x.as_secs()));
        let mtime = metadata
            .modified()
            .ok()
            .and_then(|x| x.duration_since(UNIX_EPOCH).ok())
            .and_then(|x| NonZeroU64::new(x.as_secs()));
        Self {
            r#type,
            size,
            ctime,
            mtime,
        }
    }
}

#[derive(Debug, Serialize_repr, Deserialize_repr, Clone, Copy, enumn::N, PartialEq, Eq)]
#[repr(u8)]
pub enum NodeFileType {
    // File occurs a lot, assign it to 0 for better compression ratio(I guess... maybe useful).
    File = 0,
    Dir = 1,
    Symlink = 2,
    Unknown = 3,
}

impl From<fs::FileType> for NodeFileType {
    fn from(file_type: fs::FileType) -> Self {
        if file_type.is_file() {
            NodeFileType::File
        } else if file_type.is_dir() {
            NodeFileType::Dir
        } else if file_type.is_symlink() {
            NodeFileType::Symlink
        } else {
            NodeFileType::Unknown
        }
    }
}

/// `path` is ignored under longest-prefix-match: among the entries in
/// `ignore_directories` and `include_paths` that contain `path`, whichever
/// sits deeper wins. Ties keep the path. This lets nested overrides compose
/// (e.g. ignore `/a`, include `/a/b`, re-ignore `/a/b/c`).
///
/// One traversal-specific exception: if `path` is a strict ancestor of any
/// include entry, it is kept regardless of ignores so the walker can recurse
/// down to reach the include subtree.
pub fn should_ignore_path(
    path: &Path,
    ignore_directories: &[PathBuf],
    include_paths: &[PathBuf],
) -> bool {
    if include_paths
        .iter()
        .any(|include| include.starts_with(path) && include != path)
    {
        return false;
    }

    let deepest = |entries: &[PathBuf]| -> Option<usize> {
        entries
            .iter()
            .filter(|entry| path.starts_with(entry))
            .map(|entry| entry.components().count())
            .max()
    };

    match (deepest(ignore_directories), deepest(include_paths)) {
        (None, _) => false,
        (Some(_), None) => true,
        (Some(ignore_depth), Some(include_depth)) => ignore_depth > include_depth,
    }
}

pub struct WalkData<'w, F: Fn() -> bool> {
    pub num_files: AtomicUsize,
    pub num_dirs: AtomicUsize,
    /// Cancellation will be checked periodically.
    cancel: F,
    pub root_path: &'w Path,
    pub ignore_directories: &'w [PathBuf],
    /// Paths to include even when they fall under an ignored directory.
    pub include_paths: &'w [PathBuf],
    /// If set, metadata will be collected for each file node(folder node will get free metadata).
    need_metadata: bool,
}

impl<F> std::fmt::Debug for WalkData<'_, F>
where
    F: Fn() -> bool,
{
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WalkData")
            .field("num_files", &self.num_files.load(Ordering::Relaxed))
            .field("num_dirs", &self.num_dirs.load(Ordering::Relaxed))
            .field("cancel", &((self.cancel)()))
            .field("root_path", &self.root_path)
            .field("ignore_directories", &self.ignore_directories)
            .field("include_paths", &self.include_paths)
            .field("need_metadata", &self.need_metadata)
            .finish()
    }
}

impl<'w> WalkData<'w, fn() -> bool> {
    pub const fn simple(root_path: &'w Path, need_metadata: bool) -> Self {
        fn never_cancel() -> bool {
            false
        }

        Self {
            num_files: AtomicUsize::new(0),
            num_dirs: AtomicUsize::new(0),
            cancel: never_cancel,
            root_path,
            ignore_directories: &[],
            include_paths: &[],
            need_metadata,
        }
    }
}

impl<'w, F: Fn() -> bool> WalkData<'w, F> {
    pub fn new(
        root_path: &'w Path,
        ignore_directories: &'w [PathBuf],
        include_paths: &'w [PathBuf],
        need_metadata: bool,
        cancel: F,
    ) -> Self {
        Self {
            num_files: AtomicUsize::new(0),
            num_dirs: AtomicUsize::new(0),
            cancel,
            root_path,
            ignore_directories,
            include_paths,
            need_metadata,
        }
    }

    fn should_ignore(&self, path: &Path) -> bool {
        should_ignore_path(path, self.ignore_directories, self.include_paths)
    }

    fn is_cancelled(&self) -> bool {
        (self.cancel)()
    }
}

/// return `Some(Node)` if walk is successful.
/// return `None` if walk is cancelled.
///
/// Note: if the root path is missing or inaccessible, it will still return
/// `Some(Node)` with empty children and None metadata.
pub fn walk_it_without_root_chain<F: Fn() -> bool + Send + Sync>(
    walk_data: &WalkData<'_, F>,
) -> Option<Node> {
    walk(walk_data.root_path, walk_data)
}

/// return `Some(Node)` if walk is successful.
/// return `None` if walk is cancelled.
///
/// Note: if the root path is missing or inaccessible, it will still return
/// `Some(Node)` with empty children and None metadata.
pub fn walk_it<F: Fn() -> bool + Send + Sync>(walk_data: &WalkData<'_, F>) -> Option<Node> {
    walk(walk_data.root_path, walk_data).map(|node_tree| {
        if let Some(parent) = walk_data.root_path.parent() {
            let mut path = PathBuf::from(parent);
            let mut node = Node {
                children: vec![node_tree],
                name: path
                    .iter()
                    .next_back()
                    .expect("at least one parent segment in root path")
                    .to_string_lossy()
                    .into_owned()
                    .into_boxed_str(),
                metadata: metadata_of_path(&path).map(NodeMetadata::from),
            };
            while path.pop() {
                node = Node {
                    children: vec![node],
                    name: path
                        .iter()
                        .next_back()
                        .expect("at least one parent segment in root path")
                        .to_string_lossy()
                        .into_owned()
                        .into_boxed_str(),
                    metadata: metadata_of_path(&path).map(NodeMetadata::from),
                };
            }
            node
        } else {
            node_tree
        }
    })
}

#[cfg(target_os = "macos")]
mod macos_bulk {
    use super::{NodeFileType, NodeMetadata};
    use std::{
        cell::RefCell,
        ffi::{CString, OsStr, OsString},
        io, mem,
        num::NonZeroU64,
        os::unix::ffi::OsStrExt,
        path::Path,
        ptr,
    };

    const BULK_BUFFER_BYTES: usize = 64 * 1024;
    const BULK_BUFFER_U64_LEN: usize = BULK_BUFFER_BYTES / mem::size_of::<u64>();

    thread_local! {
        // Reused per Rayon worker thread to avoid 64KB alloc + zeroing on every directory.
        static BULK_BUF: RefCell<Vec<u64>> = RefCell::new(vec![0u64; BULK_BUFFER_U64_LEN]);
    }

    const ATTR_CMN_NAME: u32 = 0x0000_0001;
    const ATTR_CMN_OBJTYPE: u32 = 0x0000_0008;
    const ATTR_CMN_CRTIME: u32 = 0x0000_0200;
    const ATTR_CMN_MODTIME: u32 = 0x0000_0400;
    const ATTR_CMN_RETURNED_ATTRS: u32 = 0x8000_0000;
    const ATTR_FILE_DATALENGTH: u32 = 0x0000_0200;

    // Darwin `enum vtype` values for `fsobj_type_t`
    const VREG: u32 = 1;
    const VDIR: u32 = 2;
    const VLNK: u32 = 5;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct AttributeSet {
        commonattr: u32,
        volattr: u32,
        dirattr: u32,
        fileattr: u32,
        forkattr: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct AttrReference {
        attr_dataoffset: i32,
        attr_length: u32,
    }

    struct OwnedFd(libc::c_int);

    impl Drop for OwnedFd {
        fn drop(&mut self) {
            // SAFETY: `OwnedFd` exclusively owns a valid open file descriptor.
            unsafe {
                libc::close(self.0);
            }
        }
    }

    pub(super) struct FastDirEntry {
        pub name: Box<str>,
        raw_name: Option<OsString>,
        pub file_type: NodeFileType,
        pub objtype_returned: bool,
        pub metadata: Option<NodeMetadata>,
    }

    impl FastDirEntry {
        pub(super) fn os_name(&self) -> &OsStr {
            match &self.raw_name {
                Some(raw) => raw.as_os_str(),
                None => OsStr::new(&*self.name),
            }
        }
    }

    fn timespec_to_nonzero_secs(ts: libc::timespec) -> Option<NonZeroU64> {
        if ts.tv_sec > 0 {
            NonZeroU64::new(ts.tv_sec as u64)
        } else {
            None
        }
    }

    #[inline]
    fn read_unaligned<T: Copy>(bytes: &[u8], offset: usize) -> Option<T> {
        let end = offset.checked_add(mem::size_of::<T>())?;
        if end > bytes.len() {
            return None;
        }
        // SAFETY: bounds checked above; `read_unaligned` handles Darwin's 4-byte packed attributes.
        Some(unsafe { ptr::read_unaligned(bytes.as_ptr().add(offset) as *const T) })
    }

    #[inline]
    pub(super) fn should_fallback_to_read_dir(err: &io::Error) -> bool {
        if err.kind() == io::ErrorKind::InvalidData {
            return true;
        }
        matches!(
            err.raw_os_error(),
            Some(
                libc::ENOTSUP
                    | libc::EINVAL
                    | libc::ENOSYS
                    | libc::EOPNOTSUPP
                    | libc::EPERM
                    | libc::EACCES
                    | libc::ERANGE
            )
        )
    }

    pub(super) fn parse_bulk_batch(
        bytes: &[u8],
        retcount: isize,
        need_metadata: bool,
        is_cancelled: &dyn Fn() -> bool,
        entries: &mut Vec<FastDirEntry>,
    ) -> io::Result<()> {
        let min_entry_size = mem::size_of::<u32>() + mem::size_of::<AttributeSet>();
        let mut entry_offset = 0usize;

        for _ in 0..retcount {
            if is_cancelled() {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "cancelled"));
            }

            let raw_entry_len = read_unaligned::<u32>(bytes, entry_offset).ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "truncated getattrlistbulk entry length",
                )
            })?;
            let entry_len = raw_entry_len as usize;
            let next_entry_offset = entry_offset.checked_add(entry_len).ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "overflow in getattrlistbulk entry length",
                )
            })?;
            if entry_len < min_entry_size || next_entry_offset > bytes.len() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "malformed getattrlistbulk entry bounds",
                ));
            }

            let entry_bytes = &bytes[..next_entry_offset];
            let mut cursor = entry_offset + mem::size_of::<u32>();
            let returned = read_unaligned::<AttributeSet>(entry_bytes, cursor).ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidData,
                    "truncated getattrlistbulk attribute set",
                )
            })?;
            cursor += mem::size_of::<AttributeSet>();

            // Darwin packs ATTR_CMN_NAME first among non-meta common attributes.
            let mut name_bytes: Option<&[u8]> = None;
            if returned.commonattr & ATTR_CMN_NAME != 0 {
                let ref_offset = cursor;
                let name_ref =
                    read_unaligned::<AttrReference>(entry_bytes, ref_offset).ok_or_else(|| {
                        io::Error::new(
                            io::ErrorKind::InvalidData,
                            "truncated getattrlistbulk name reference",
                        )
                    })?;
                cursor += mem::size_of::<AttrReference>();

                let start_isize = (ref_offset as isize) + (name_ref.attr_dataoffset as isize);
                let len = name_ref.attr_length as usize;
                if start_isize < entry_offset as isize {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidData,
                        "getattrlistbulk name offset out of bounds",
                    ));
                }
                if len > 0 {
                    let start = start_isize as usize;
                    let end = start.checked_add(len).ok_or_else(|| {
                        io::Error::new(
                            io::ErrorKind::InvalidData,
                            "getattrlistbulk name end overflow",
                        )
                    })?;
                    if end > next_entry_offset {
                        return Err(io::Error::new(
                            io::ErrorKind::InvalidData,
                            "getattrlistbulk name length out of bounds",
                        ));
                    }
                    let raw = &entry_bytes[start..end];
                    let nul_trimmed = match memchr::memchr(0, raw) {
                        Some(pos) => &raw[..pos],
                        None => raw,
                    };
                    name_bytes = Some(nul_trimmed);
                }
            }

            let objtype_returned = returned.commonattr & ATTR_CMN_OBJTYPE != 0;
            let mut file_type = NodeFileType::Unknown;
            if objtype_returned {
                let obj_type = read_unaligned::<u32>(entry_bytes, cursor).ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::InvalidData,
                        "truncated getattrlistbulk objtype",
                    )
                })?;
                cursor += mem::size_of::<u32>();
                file_type = match obj_type {
                    VREG => NodeFileType::File,
                    VDIR => NodeFileType::Dir,
                    VLNK => NodeFileType::Symlink,
                    _ => NodeFileType::Unknown,
                };
            }

            let mut ctime = None;
            if returned.commonattr & ATTR_CMN_CRTIME != 0 {
                let ts = read_unaligned::<libc::timespec>(entry_bytes, cursor).ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::InvalidData,
                        "truncated getattrlistbulk ctime",
                    )
                })?;
                cursor += mem::size_of::<libc::timespec>();
                ctime = timespec_to_nonzero_secs(ts);
            }

            let mut mtime = None;
            if returned.commonattr & ATTR_CMN_MODTIME != 0 {
                let ts = read_unaligned::<libc::timespec>(entry_bytes, cursor).ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::InvalidData,
                        "truncated getattrlistbulk mtime",
                    )
                })?;
                cursor += mem::size_of::<libc::timespec>();
                mtime = timespec_to_nonzero_secs(ts);
            }

            let mut size = 0u64;
            if returned.fileattr & ATTR_FILE_DATALENGTH != 0 {
                let data_len = read_unaligned::<i64>(entry_bytes, cursor).ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::InvalidData,
                        "truncated getattrlistbulk file datalength",
                    )
                })?;
                let _ = cursor + mem::size_of::<i64>();
                if !matches!(file_type, NodeFileType::Dir) && data_len > 0 {
                    size = data_len as u64;
                }
            }

            entry_offset = next_entry_offset;

            let Some(raw_name_bytes) = name_bytes else {
                continue;
            };
            if raw_name_bytes.is_empty() || raw_name_bytes == b"." || raw_name_bytes == b".." {
                continue;
            }

            let (name, raw_name) = match std::str::from_utf8(raw_name_bytes) {
                Ok(valid) => (valid.to_owned().into_boxed_str(), None),
                Err(_) => (
                    String::from_utf8_lossy(raw_name_bytes)
                        .into_owned()
                        .into_boxed_str(),
                    Some(OsStr::from_bytes(raw_name_bytes).to_os_string()),
                ),
            };

            let metadata = need_metadata.then_some(NodeMetadata {
                r#type: file_type,
                size,
                ctime,
                mtime,
            });

            entries.push(FastDirEntry {
                name,
                raw_name,
                file_type,
                objtype_returned,
                metadata,
            });
        }

        Ok(())
    }

    #[allow(dead_code)]
    pub(super) fn read_dir_entries_fast(
        dir_path: &Path,
        need_metadata: bool,
    ) -> io::Result<Vec<FastDirEntry>> {
        read_dir_entries_fast_with_cancel(dir_path, need_metadata, &|| false)
    }

    pub(super) fn read_dir_entries_fast_with_cancel(
        dir_path: &Path,
        need_metadata: bool,
        is_cancelled: &dyn Fn() -> bool,
    ) -> io::Result<Vec<FastDirEntry>> {
        let c_path = CString::new(dir_path.as_os_str().as_bytes())
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "path contains NUL byte"))?;

        let raw_fd = loop {
            if is_cancelled() {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "cancelled"));
            }
            // SAFETY: `c_path` is a valid NUL-terminated string.
            let fd = unsafe {
                libc::open(
                    c_path.as_ptr(),
                    libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
                )
            };
            if fd >= 0 {
                break fd;
            }
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(err);
        };
        let fd = OwnedFd(raw_fd);

        let mut commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME | ATTR_CMN_OBJTYPE;
        let mut fileattr = 0u32;
        if need_metadata {
            commonattr |= ATTR_CMN_CRTIME | ATTR_CMN_MODTIME;
            fileattr |= ATTR_FILE_DATALENGTH;
        }

        let mut attr_list = libc::attrlist {
            bitmapcount: libc::ATTR_BIT_MAP_COUNT,
            reserved: 0,
            commonattr,
            volattr: 0,
            dirattr: 0,
            fileattr,
            forkattr: 0,
        };

        // Reuse per-thread 8-byte aligned 64KB buffer as expected by `getattrlistbulk(2)`.
        let mut entries = Vec::new();

        BULK_BUF.with(|cell| {
            let mut buf = cell.borrow_mut();
            loop {
                if is_cancelled() {
                    return Err(io::Error::new(io::ErrorKind::Interrupted, "cancelled"));
                }

                // SAFETY: `fd.0` is an open directory fd, `attr_list` is fully initialized,
                // and `buf` provides `BULK_BUFFER_BYTES` writable bytes.
                let retcount = unsafe {
                    libc::getattrlistbulk(
                        fd.0,
                        (&mut attr_list as *mut libc::attrlist).cast::<libc::c_void>(),
                        buf.as_mut_ptr().cast::<libc::c_void>(),
                        BULK_BUFFER_BYTES,
                        0,
                    )
                };

                if retcount < 0 {
                    let err = io::Error::last_os_error();
                    if err.kind() == io::ErrorKind::Interrupted {
                        if is_cancelled() {
                            return Err(io::Error::new(io::ErrorKind::Interrupted, "cancelled"));
                        }
                        continue;
                    }
                    return Err(err);
                }
                if retcount == 0 {
                    break;
                }

                // SAFETY: `buf` is initialized and valid for `BULK_BUFFER_BYTES` bytes.
                let bytes = unsafe {
                    std::slice::from_raw_parts(buf.as_ptr() as *const u8, BULK_BUFFER_BYTES)
                };
                parse_bulk_batch(bytes, retcount as isize, need_metadata, is_cancelled, &mut entries)?;
            }

            Ok(entries)
        })
    }

    #[cfg(test)]
    pub(super) fn make_malformed_len_batch(entry_len: u32) -> Vec<u8> {
        let mut buf = vec![0u8; 64];
        buf[..4].copy_from_slice(&entry_len.to_ne_bytes());
        buf
    }

    #[cfg(test)]
    pub(super) fn make_entry_without_objtype_batch(name: &[u8]) -> Vec<u8> {
        let header_size = mem::size_of::<u32>() + mem::size_of::<AttributeSet>();
        let ref_offset = header_size;
        let data_offset = ref_offset + mem::size_of::<AttrReference>();
        let name_len_with_nul = name.len() + 1;
        let entry_len = data_offset + name_len_with_nul;
        let mut buf = vec![0u8; entry_len];
        buf[..4].copy_from_slice(&(entry_len as u32).to_ne_bytes());
        let attr_set = AttributeSet {
            commonattr: ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_NAME,
            volattr: 0,
            dirattr: 0,
            fileattr: 0,
            forkattr: 0,
        };
        let attr_ref = AttrReference {
            attr_dataoffset: (data_offset - ref_offset) as i32,
            attr_length: name_len_with_nul as u32,
        };
        // SAFETY: `buf` is large enough and we write raw byte representations via `copy_nonoverlapping`.
        unsafe {
            ptr::copy_nonoverlapping(
                (&attr_set as *const AttributeSet).cast::<u8>(),
                buf.as_mut_ptr().add(4),
                mem::size_of::<AttributeSet>(),
            );
            ptr::copy_nonoverlapping(
                (&attr_ref as *const AttrReference).cast::<u8>(),
                buf.as_mut_ptr().add(ref_offset),
                mem::size_of::<AttrReference>(),
            );
        }
        buf[data_offset..data_offset + name.len()].copy_from_slice(name);
        buf[data_offset + name.len()] = 0;
        buf
    }
}

/// Note: this function will create a Node for the given path even if it's
/// missing or inaccessible, but the metadata will be None in that case.
fn walk<F: Fn() -> bool + Send + Sync>(path: &Path, walk_data: &WalkData<'_, F>) -> Option<Node> {
    #[cfg(target_os = "macos")]
    {
        walk_macos_bulk(path, walk_data)
    }
    #[cfg(not(target_os = "macos"))]
    {
        walk_read_dir(path, walk_data)
    }
}

#[cfg(target_os = "macos")]
fn walk_macos_bulk<F: Fn() -> bool + Send + Sync>(
    path: &Path,
    walk_data: &WalkData<'_, F>,
) -> Option<Node> {
    let metadata = metadata_of_path(path);
    let children = if metadata.as_ref().map(|x| x.is_dir()).unwrap_or_default() {
        walk_data.num_dirs.fetch_add(1, Ordering::Relaxed);
        let cancel_fn = || walk_data.is_cancelled();
        match macos_bulk::read_dir_entries_fast_with_cancel(
            path,
            walk_data.need_metadata,
            &cancel_fn,
        ) {
            Ok(entries) => {
                let mut children = Vec::with_capacity(entries.len());
                let mut subdirs = Vec::new();
                let mut file_count = 0usize;

                for entry in entries {
                    if walk_data.is_cancelled() {
                        return None;
                    }
                    let child_path = path.join(entry.os_name());
                    if walk_data.should_ignore(&child_path) {
                        continue;
                    }
                    let (file_type, fallback_meta) = if entry.objtype_returned {
                        (entry.file_type, None)
                    } else {
                        let meta = metadata_of_path(&child_path);
                        let ft = meta
                            .as_ref()
                            .map(|m| NodeFileType::from(m.file_type()))
                            .unwrap_or(NodeFileType::Unknown);
                        (ft, meta.map(NodeMetadata::from))
                    };
                    if matches!(file_type, NodeFileType::Dir) {
                        subdirs.push(child_path);
                    } else {
                        file_count += 1;
                        let metadata = if walk_data.need_metadata {
                            if let Some(meta) = fallback_meta {
                                Some(meta)
                            } else if matches!(file_type, NodeFileType::Symlink) {
                                // Match lstat().st_size for symlinks (target path length).
                                metadata_of_path(&child_path)
                                    .map(NodeMetadata::from)
                                    .or(entry.metadata)
                            } else {
                                entry.metadata
                            }
                        } else {
                            None
                        };
                        children.push(Node {
                            children: vec![],
                            name: entry.name,
                            metadata,
                        });
                    }
                }

                if file_count > 0 {
                    walk_data.num_files.fetch_add(file_count, Ordering::Relaxed);
                }

                if subdirs.len() == 1 {
                    let subdir = subdirs.pop().unwrap();
                    children.push(walk_macos_bulk(&subdir, walk_data)?);
                } else if !subdirs.is_empty() {
                    let cancelled = AtomicBool::new(false);
                    let dir_nodes: Vec<Option<Node>> = subdirs
                        .into_par_iter()
                        .map(|subdir| {
                            if walk_data.is_cancelled() {
                                cancelled.store(true, Ordering::Relaxed);
                                return None;
                            }
                            let node = walk_macos_bulk(&subdir, walk_data);
                            if node.is_none() {
                                cancelled.store(true, Ordering::Relaxed);
                            }
                            node
                        })
                        .collect();
                    if cancelled.load(Ordering::Acquire) {
                        return None;
                    }
                    children.extend(dir_nodes.into_iter().flatten());
                }

                children
            }
            Err(err) if err.kind() == ErrorKind::Interrupted && walk_data.is_cancelled() => {
                return None;
            }
            Err(err) if macos_bulk::should_fallback_to_read_dir(&err) => {
                match read_dir_children_fallback(path, walk_data) {
                    Some(fallback_children) => fallback_children,
                    None => return None,
                }
            }
            Err(_) => Vec::new(),
        }
    } else {
        walk_data.num_files.fetch_add(1, Ordering::Relaxed);
        Vec::new()
    };
    if walk_data.is_cancelled() {
        return None;
    }
    let name = path
        .file_name()
        .map(|x| x.to_string_lossy().into_owned().into_boxed_str())
        .unwrap_or_default();
    let mut children = children;
    children.sort_unstable_by(|a, b| a.name.cmp(&b.name));
    Some(Node {
        children,
        name,
        metadata: metadata.map(NodeMetadata::from),
    })
}

fn read_dir_children_fallback<F: Fn() -> bool + Send + Sync>(
    path: &Path,
    walk_data: &WalkData<'_, F>,
) -> Option<Vec<Node>> {
    let read_dir = fs::read_dir(path);
    match read_dir {
        Ok(entries) => {
            let cancelled = AtomicBool::new(false);
            let results: Vec<_> = entries
                .into_iter()
                .par_bridge()
                .map(|entry| {
                    match &entry {
                        Ok(entry) => {
                            if walk_data.is_cancelled() {
                                cancelled.store(true, Ordering::Relaxed);
                                return None;
                            }
                            let path = entry.path();
                            if walk_data.should_ignore(&path) {
                                return None;
                            }
                            // doesn't traverse symlink
                            if let Ok(data) = entry.file_type() {
                                if data.is_dir() {
                                    walk_read_dir(&path, walk_data)
                                } else {
                                    walk_data.num_files.fetch_add(1, Ordering::Relaxed);
                                    let name = entry
                                        .file_name()
                                        .to_string_lossy()
                                        .into_owned()
                                        .into_boxed_str();
                                    Some(Node {
                                        children: vec![],
                                        name,
                                        metadata: walk_data
                                            .need_metadata
                                            .then_some(entry)
                                            .and_then(|entry| {
                                                // doesn't traverse symlink
                                                entry.metadata().ok().map(NodeMetadata::from)
                                            }),
                                    })
                                }
                            } else {
                                None
                            }
                        }
                        Err(_) => None,
                    }
                })
                .collect();
            if cancelled.load(Ordering::Acquire) {
                return None;
            }
            Some(results.into_iter().flatten().collect())
        }
        Err(_) => Some(Vec::new()),
    }
}

/// Note: this function will create a Node for the given path even if it's
/// missing or inaccessible, but the metadata will be None in that case.
#[cfg_attr(not(test), allow(dead_code))]
fn walk_read_dir<F: Fn() -> bool + Send + Sync>(
    path: &Path,
    walk_data: &WalkData<'_, F>,
) -> Option<Node> {
    let metadata = metadata_of_path(path);
    let children = if metadata.as_ref().map(|x| x.is_dir()).unwrap_or_default() {
        walk_data.num_dirs.fetch_add(1, Ordering::Relaxed);
        read_dir_children_fallback(path, walk_data)?
    } else {
        walk_data.num_files.fetch_add(1, Ordering::Relaxed);
        Vec::new()
    };
    if walk_data.is_cancelled() {
        return None;
    }
    let name = path
        .file_name()
        .map(|x| x.to_string_lossy().into_owned().into_boxed_str())
        .unwrap_or_default();
    let mut children = children;
    children.sort_unstable_by(|a, b| a.name.cmp(&b.name));
    Some(Node {
        children,
        name,
        metadata: metadata.map(NodeMetadata::from),
    })
}

fn handle_error_and_retry(failed: &Error) -> bool {
    failed.kind() == std::io::ErrorKind::Interrupted
}

fn metadata_of_path(path: &Path) -> Option<Metadata> {
    // doesn't traverse symlink
    match path.symlink_metadata() {
        Ok(metadata) => Some(metadata),
        // If it's not found, we definitely don't want it.
        Err(e) if e.kind() == ErrorKind::NotFound => None,
        // If it's permission denied or something, we still want to insert it into the tree.
        Err(e) => {
            if handle_error_and_retry(&e) {
                // doesn't traverse symlink
                path.symlink_metadata().ok()
            } else {
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        io::Write,
        path::{Component, Path, PathBuf},
        sync::atomic::AtomicBool,
        time::{Duration, Instant},
    };
    use tempdir::TempDir;

    fn node_for_path<'a>(node: &'a Node, path: &Path) -> &'a Node {
        let mut current = node;
        for component in path.components() {
            match component {
                Component::RootDir => {
                    assert_eq!(&*current.name, "/");
                }
                Component::Normal(name) => {
                    let name = name.to_string_lossy();
                    current = current
                        .children
                        .iter()
                        .find(|child| *child.name == name)
                        .unwrap_or_else(|| panic!("missing path segment: {name}"));
                }
                _ => {}
            }
        }
        current
    }

    #[test]
    fn test_walk_simple_tree_without_metadata() {
        let tmp = TempDir::new("fswalk_simple").unwrap();
        let root = tmp.path();
        fs::create_dir(root.join("dir_a")).unwrap();
        fs::File::create(root.join("file_a.txt")).unwrap();
        fs::File::create(root.join("dir_a/file_b.log")).unwrap();
        let walk_data = WalkData::simple(root, false);
        let node = walk_it(&walk_data).unwrap();
        let root_node = node_for_path(&node, root);
        assert_eq!(
            &*root_node.name,
            root.file_name().unwrap().to_str().unwrap()
        );
        // Root + dir + 2 files
        let mut counts = (0, 0);
        fn traverse(n: &Node, counts: &mut (usize, usize)) {
            if n.children.is_empty() {
                counts.0 += 1;
            } else {
                counts.1 += 1;
            }
            for c in &n.children {
                traverse(c, counts);
            }
        }
        traverse(root_node, &mut counts);
        assert_eq!(counts.0 + counts.1, 4);
        // Metadata for files should be None (walk_data.need_metadata = false)
        fn assert_no_file_metadata(n: &Node) {
            if n.children.is_empty() {
                assert!(
                    n.metadata.is_none(),
                    "file node metadata should be None when not requested: {:?}",
                    n.name
                );
            } else {
                // directory metadata may be Some (free metadata) but it's optional; ensure type correctness when present
                if let Some(m) = n.metadata {
                    assert!(matches!(m.r#type, NodeFileType::Dir));
                }
                for c in &n.children {
                    assert_no_file_metadata(c);
                }
            }
        }
        assert_no_file_metadata(root_node);
    }

    #[test]
    fn test_walk_sorts_children_and_preserves_global_order() {
        let tmp = TempDir::new("fswalk_sorted_children").unwrap();
        let root = tmp.path();
        fs::create_dir(root.join("dir_beta")).unwrap();
        fs::create_dir(root.join("dir_alpha")).unwrap();
        fs::File::create(root.join("file_delta.txt")).unwrap();
        fs::File::create(root.join("file_alpha.txt")).unwrap();
        fs::File::create(root.join("file_gamma.txt")).unwrap();

        let walk_data = WalkData::simple(root, false);
        let node = walk_it(&walk_data).expect("walked tree");
        let root_node = node_for_path(&node, root);

        let observed: Vec<&str> = root_node
            .children
            .iter()
            .map(|child| &*child.name)
            .collect();
        let expected = vec![
            "dir_alpha",
            "dir_beta",
            "file_alpha.txt",
            "file_delta.txt",
            "file_gamma.txt",
        ];
        assert_eq!(observed, expected);

        fn collect_paths(node: &Node, prefix: &Path, acc: &mut Vec<PathBuf>) {
            let current = if prefix.as_os_str().is_empty() {
                PathBuf::from(&*node.name)
            } else {
                prefix.join(&*node.name)
            };
            acc.push(current.clone());
            for child in &node.children {
                collect_paths(child, &current, acc);
            }
        }

        let mut preorder = Vec::new();
        collect_paths(root_node, Path::new(""), &mut preorder);
        let mut sorted = preorder.clone();
        sorted.sort();
        assert_eq!(
            preorder, sorted,
            "preorder traversal should match lexicographic path order"
        );
    }

    #[test]
    fn test_walk_with_metadata_enabled() {
        let tmp = TempDir::new("fswalk_meta").unwrap();
        let root = tmp.path();
        fs::File::create(root.join("meta_file.txt")).unwrap();
        let walk_data = WalkData::simple(root, true);
        let node = walk_it(&walk_data).unwrap();
        let root_node = node_for_path(&node, root);
        fn find<'a>(node: &'a Node, name: &str) -> Option<&'a Node> {
            if &*node.name == name {
                return Some(node);
            }
            for c in &node.children {
                if let Some(n) = find(c, name) {
                    return Some(n);
                }
            }
            None
        }
        let file_node = find(root_node, "meta_file.txt").unwrap();
        assert!(matches!(
            file_node.metadata.map(|m| m.r#type),
            Some(NodeFileType::File)
        ));
    }

    #[test]
    fn test_symlink_not_traversed() {
        let tmp = TempDir::new("fswalk_symlink").unwrap();
        let root = tmp.path();
        fs::create_dir(root.join("real_dir")).unwrap();
        fs::File::create(root.join("real_dir/file.txt")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("real_dir"), root.join("link_dir")).unwrap();
        let walk_data = WalkData::simple(root, true);
        let node = walk_it(&walk_data).unwrap();
        let root_node = node_for_path(&node, root);
        // Ensure link_dir exists as a file system entry but not traversed (should be a file node with no children)
        fn get_child<'a>(n: &'a Node, name: &str) -> Option<&'a Node> {
            n.children.iter().find(|c| &*c.name == name)
        }
        let link = get_child(root_node, "link_dir").unwrap();
        assert!(
            link.children.is_empty(),
            "symlink directory should not be traversed"
        );
    }

    // ── should_ignore tests (prefix-based matching) ──────────────────────

    #[test]
    fn should_ignore_exact_match() {
        let ignore = vec![PathBuf::from("/a/b/c")];
        let wd = WalkData::new(Path::new("/"), &ignore, &[], false, || false);
        assert!(wd.should_ignore(Path::new("/a/b/c")));
    }

    #[test]
    fn should_ignore_child_of_ignored_dir() {
        let ignore = vec![PathBuf::from("/a/b")];
        let wd = WalkData::new(Path::new("/"), &ignore, &[], false, || false);
        // direct child
        assert!(wd.should_ignore(Path::new("/a/b/c")));
        // deeply nested
        assert!(wd.should_ignore(Path::new("/a/b/c/d/e")));
    }

    #[test]
    fn should_ignore_does_not_match_sibling_with_shared_prefix_string() {
        // "/tmp/abc" is NOT a child of "/tmp/ab" — Path::starts_with is
        // component-aware, not string-prefix.
        let ignore = vec![PathBuf::from("/tmp/ab")];
        let wd = WalkData::new(Path::new("/"), &ignore, &[], false, || false);
        assert!(!wd.should_ignore(Path::new("/tmp/abc")));
        assert!(!wd.should_ignore(Path::new("/tmp/abc/d")));
    }

    #[test]
    fn should_ignore_unrelated_path() {
        let ignore = vec![PathBuf::from("/a/b")];
        let wd = WalkData::new(Path::new("/"), &ignore, &[], false, || false);
        assert!(!wd.should_ignore(Path::new("/x/y")));
        assert!(!wd.should_ignore(Path::new("/a")));
    }

    #[test]
    fn should_ignore_empty_ignore_list() {
        let ignore: Vec<PathBuf> = vec![];
        let wd = WalkData::new(Path::new("/"), &ignore, &[], false, || false);
        assert!(!wd.should_ignore(Path::new("/anything")));
    }

    #[test]
    fn should_ignore_multiple_ignore_dirs() {
        let ignore = vec![PathBuf::from("/a"), PathBuf::from("/x/y")];
        let wd = WalkData::new(Path::new("/"), &ignore, &[], false, || false);
        assert!(wd.should_ignore(Path::new("/a")));
        assert!(wd.should_ignore(Path::new("/a/b/c")));
        assert!(wd.should_ignore(Path::new("/x/y")));
        assert!(wd.should_ignore(Path::new("/x/y/z")));
        assert!(!wd.should_ignore(Path::new("/x")));
        assert!(!wd.should_ignore(Path::new("/b")));
    }

    #[test]
    fn should_ignore_parent_of_ignored_dir_is_not_ignored() {
        let ignore = vec![PathBuf::from("/a/b/c")];
        let wd = WalkData::new(Path::new("/"), &ignore, &[], false, || false);
        assert!(!wd.should_ignore(Path::new("/a")));
        assert!(!wd.should_ignore(Path::new("/a/b")));
    }

    // ── include_paths (exception) tests ──────────────────────────────────

    #[test]
    fn include_path_carves_out_subtree_from_ignored_dir() {
        let ignore = vec![PathBuf::from("/a")];
        let include = vec![PathBuf::from("/a/b")];
        let wd = WalkData::new(Path::new("/"), &ignore, &include, false, || false);
        // ancestor must be traversable to reach the include
        assert!(!wd.should_ignore(Path::new("/a")));
        // included subtree
        assert!(!wd.should_ignore(Path::new("/a/b")));
        assert!(!wd.should_ignore(Path::new("/a/b/c")));
        assert!(!wd.should_ignore(Path::new("/a/b/c/d")));
        // siblings of the include remain ignored
        assert!(wd.should_ignore(Path::new("/a/x")));
        assert!(wd.should_ignore(Path::new("/a/x/y")));
    }

    #[test]
    fn include_path_does_not_rescue_unrelated_ignored_dirs() {
        let ignore = vec![PathBuf::from("/a"), PathBuf::from("/z")];
        let include = vec![PathBuf::from("/a/b")];
        let wd = WalkData::new(Path::new("/"), &ignore, &include, false, || false);
        // /z has no overlapping include, so it stays ignored
        assert!(wd.should_ignore(Path::new("/z")));
        assert!(wd.should_ignore(Path::new("/z/q")));
    }

    #[test]
    fn multiple_include_paths_under_same_ignored_dir() {
        let ignore = vec![PathBuf::from("/a")];
        let include = vec![PathBuf::from("/a/b"), PathBuf::from("/a/c")];
        let wd = WalkData::new(Path::new("/"), &ignore, &include, false, || false);
        assert!(!wd.should_ignore(Path::new("/a")));
        assert!(!wd.should_ignore(Path::new("/a/b")));
        assert!(!wd.should_ignore(Path::new("/a/c")));
        assert!(wd.should_ignore(Path::new("/a/d")));
    }

    #[test]
    fn deeper_ignore_re_ignores_subtree_of_an_include() {
        // ignore /a, then include /a/b, then re-ignore /a/b/c.
        // longest-prefix wins: /a/b/c (depth 4) > /a/b (depth 3) > /a (depth 2).
        let ignore = vec![PathBuf::from("/a"), PathBuf::from("/a/b/c")];
        let include = vec![PathBuf::from("/a/b")];
        let wd = WalkData::new(Path::new("/"), &ignore, &include, false, || false);

        // ancestor of the include is still walkable
        assert!(!wd.should_ignore(Path::new("/a")));

        // include subtree is kept (depth 3 beats /a's depth 2)
        assert!(!wd.should_ignore(Path::new("/a/b")));
        assert!(!wd.should_ignore(Path::new("/a/b/file.txt")));

        // the re-ignore (depth 4) beats the include (depth 3)
        assert!(wd.should_ignore(Path::new("/a/b/c")));
        assert!(wd.should_ignore(Path::new("/a/b/c/sub")));
        assert!(wd.should_ignore(Path::new("/a/b/c/sub/file.txt")));

        // sibling outside both override layers is still ignored by /a
        assert!(wd.should_ignore(Path::new("/a/x")));
    }

    // ── other unit tests ─────────────────────────────────────────────────

    #[test]
    fn walk_data_debug_shows_cancel_state() {
        let ignore = vec![PathBuf::from("/a")];
        let wd = WalkData::new(Path::new("/root"), &ignore, &[], true, || false);
        let dbg = format!("{wd:?}");
        assert!(
            dbg.contains("cancel: false"),
            "Debug output should show cancel closure result: {dbg}"
        );
        assert!(
            dbg.contains("root_path"),
            "Debug output should include root_path: {dbg}"
        );
        assert!(
            dbg.contains("need_metadata: true"),
            "Debug output should include need_metadata: {dbg}"
        );

        let wd_cancelled = WalkData::new(Path::new("/root"), &ignore, &[], false, || true);
        let dbg2 = format!("{wd_cancelled:?}");
        assert!(
            dbg2.contains("cancel: true"),
            "Debug output should reflect cancel=true: {dbg2}"
        );
    }

    #[test]
    fn walk_data_closure_cancellation_is_dynamic() {
        let flag = AtomicBool::new(false);
        let ignore: Vec<PathBuf> = vec![];
        let wd = WalkData::new(Path::new("/"), &ignore, &[], false, || {
            flag.load(Ordering::Relaxed)
        });
        assert!(
            !wd.is_cancelled(),
            "should not be cancelled when flag is false"
        );

        flag.store(true, Ordering::Relaxed);
        assert!(
            wd.is_cancelled(),
            "should be cancelled after flag flipped to true"
        );

        flag.store(false, Ordering::Relaxed);
        assert!(
            !wd.is_cancelled(),
            "should reflect dynamic state of the closure"
        );
    }

    #[test]
    fn walk_data_simple_never_cancels() {
        let wd = WalkData::simple(Path::new("/tmp"), false);
        assert!(
            !wd.is_cancelled(),
            "simple WalkData should never report cancelled"
        );
    }

    #[test]
    fn test_handle_error_and_retry_only_interrupted() {
        let interrupted = Error::from(ErrorKind::Interrupted);
        assert!(handle_error_and_retry(&interrupted));
        let not_found = Error::from(ErrorKind::NotFound);
        assert!(!handle_error_and_retry(&not_found));
    }

    #[test]
    fn test_large_number_of_files_counts() {
        let tmp = TempDir::new("fswalk_many").unwrap();
        let root = tmp.path();
        for i in 0..50u32 {
            let mut f = fs::File::create(root.join(format!("f{i}.txt"))).unwrap();
            writeln!(f, "hello {i}").unwrap();
        }
        let walk_data = WalkData::simple(root, false);
        let node = walk_it(&walk_data).unwrap();
        let root_node = node_for_path(&node, root);
        // Expect 1 (root) + 50 file children
        assert_eq!(
            root_node.children.len(),
            50,
            "expected 50 files directly under root"
        );
    }

    #[test]
    fn regression_missing_root_path_currently_returns_some_node() {
        let tmp = TempDir::new("fswalk_missing_root").unwrap();
        let root = tmp.path().to_path_buf();
        drop(tmp);

        let ignore: Vec<PathBuf> = vec![];
        let walk_data = WalkData::new(&root, &ignore, &[], false, || false);
        let node = match walk_it_without_root_chain(&walk_data) {
            Some(node) => node,
            None => panic!("current behavior regression: expected Some, got None"),
        };

        assert!(
            node.children.is_empty(),
            "missing root currently produces a leaf node"
        );
        assert!(
            node.metadata.is_none(),
            "missing root currently has no metadata"
        );
        assert_eq!(
            walk_data.num_files.load(Ordering::Relaxed),
            1,
            "missing root currently increments file counter"
        );
    }

    #[test]
    fn missing_root_via_walk_it_returns_some_with_none_metadata() {
        let tmp = TempDir::new("fswalk_missing_walk_it").unwrap();
        let root = tmp.path().to_path_buf();
        drop(tmp); // remove the directory

        let ignore: Vec<PathBuf> = vec![];
        let walk_data = WalkData::new(&root, &ignore, &[], true, || false);
        let node = walk_it(&walk_data).expect("walk_it should return Some even for missing root");

        // Navigate to the leaf that represents the (now-missing) root.
        let root_node = node_for_path(&node, &root);
        assert!(
            root_node.children.is_empty(),
            "missing root should have no children"
        );
        assert!(
            root_node.metadata.is_none(),
            "missing root should have None metadata even when need_metadata is true"
        );
    }

    #[test]
    fn missing_root_metadata_is_none_regardless_of_need_metadata_flag() {
        let tmp = TempDir::new("fswalk_missing_meta_flag").unwrap();
        let root = tmp.path().to_path_buf();
        drop(tmp);

        for need_metadata in [false, true] {
            let ignore: Vec<PathBuf> = vec![];
            let walk_data = WalkData::new(&root, &ignore, &[], need_metadata, || false);
            let node = walk_it_without_root_chain(&walk_data)
                .expect("walk should return Some for missing path");
            assert!(
                node.metadata.is_none(),
                "missing path metadata should be None (need_metadata={need_metadata})"
            );
            assert!(
                node.children.is_empty(),
                "missing path should have no children (need_metadata={need_metadata})"
            );
        }
    }

    #[test]
    fn missing_root_name_is_preserved() {
        let tmp = TempDir::new("fswalk_missing_name").unwrap();
        let root = tmp.path().to_path_buf();
        let expected_name = root.file_name().unwrap().to_string_lossy().into_owned();
        drop(tmp);

        let ignore: Vec<PathBuf> = vec![];
        let walk_data = WalkData::new(&root, &ignore, &[], false, || false);
        let node = walk_it_without_root_chain(&walk_data)
            .expect("walk should return Some for missing path");
        assert_eq!(
            &*node.name, expected_name,
            "missing root node should preserve the directory name"
        );
    }

    #[test]
    #[ignore]
    fn test_search_root() {
        let done = AtomicBool::new(false);
        let path = [PathBuf::from("/System/Volumes/Data")];
        let walk_data = WalkData::new(Path::new("/"), &path, &[], false, || false);
        std::thread::scope(|s| {
            s.spawn(|| {
                let node = walk_it(&walk_data).unwrap();
                println!("root has {} children", node.children.len());
                done.store(true, Ordering::Relaxed);
            });
            s.spawn(|| {
                while !done.load(Ordering::Relaxed) {
                    let files = walk_data.num_files.load(Ordering::Relaxed);
                    let dirs = walk_data.num_dirs.load(Ordering::Relaxed);
                    println!("so far: {files} files, {dirs} dirs");
                    std::thread::sleep(std::time::Duration::from_secs(1));
                }
            });
        });
    }

    #[test]
    #[ignore]
    fn test_search_simulator() {
        let done = AtomicBool::new(false);
        let ignore = vec![PathBuf::from("/System/Volumes/Data")];
        let walk_data = WalkData::new(
            Path::new("/Library/Developer/CoreSimulator/Volumes/iOS_23A343"),
            &ignore,
            &[],
            true,
            || false,
        );
        std::thread::scope(|s| {
            s.spawn(|| {
                let node = walk_it(&walk_data).unwrap();
                println!("sim has {} children", node.children.len());
                done.store(true, Ordering::Relaxed);
            });
            s.spawn(|| {
                while !done.load(Ordering::Relaxed) {
                    let files = walk_data.num_files.load(Ordering::Relaxed);
                    let dirs = walk_data.num_dirs.load(Ordering::Relaxed);
                    println!("so far: {files} files, {dirs} dirs");
                    std::thread::sleep(std::time::Duration::from_secs(1));
                }
            });
        });
    }

    #[test]
    fn test_search_cancel() {
        let cancel = AtomicBool::new(false);
        let done = AtomicBool::new(false);
        let ignore = vec![PathBuf::from("/System/Volumes/Data")];
        let walk_data = WalkData::new(Path::new("/"), &ignore, &[], false, || {
            cancel.load(Ordering::Relaxed)
        });
        std::thread::scope(|s| {
            s.spawn(|| {
                let node = walk_it(&walk_data);
                done.store(true, Ordering::Relaxed);
                assert!(node.is_none(), "expected walk to be cancelled");
            });
            s.spawn(|| {
                std::thread::sleep(std::time::Duration::from_millis(100));
                let time = Instant::now();
                cancel.store(true, Ordering::Relaxed);
                while !done.load(Ordering::Relaxed) {
                    std::thread::yield_now();
                }
                // Ensure cancellation happened quickly
                dbg!(time.elapsed());
                assert!(time.elapsed() < Duration::from_secs(1));
            });
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_getattrlistbulk_matches_read_dir_tree() {
        let tmp = TempDir::new("fswalk_bulk_parity").unwrap();
        let root = tmp.path();

        // Multi-level directories
        fs::create_dir_all(root.join("level1/level2/深层目录")).unwrap();
        fs::create_dir_all(root.join("ignored_dir/sub_ignored")).unwrap();
        fs::create_dir_all(root.join("ignored_dir/included_sub/nested")).unwrap();
        fs::create_dir_all(root.join("ignored_dir/included_sub/reignored")).unwrap();

        // Empty file
        fs::File::create(root.join("empty.txt")).unwrap();
        // Large file (256 KiB)
        {
            let mut large = fs::File::create(root.join("large.bin")).unwrap();
            let buf = vec![0xABu8; 256 * 1024];
            large.write_all(&buf).unwrap();
        }
        // Chinese filename + nested files
        fs::write(
            root.join("level1/level2/深层目录/测试文件_中文.md"),
            "你好，APFS getattrlistbulk!",
        )
        .unwrap();
        fs::write(root.join("ignored_dir/skip_me.txt"), "ignored").unwrap();
        fs::write(root.join("ignored_dir/sub_ignored/skip2.txt"), "ignored2").unwrap();
        fs::write(root.join("ignored_dir/included_sub/keep.txt"), "included").unwrap();
        fs::write(
            root.join("ignored_dir/included_sub/nested/deep_keep.txt"),
            "deep included",
        )
        .unwrap();
        fs::write(
            root.join("ignored_dir/included_sub/reignored/skip3.txt"),
            "reignored",
        )
        .unwrap();

        // Symlinks (to file and to dir)
        std::os::unix::fs::symlink(root.join("large.bin"), root.join("link_to_large.bin")).unwrap();
        std::os::unix::fs::symlink(root.join("level1"), root.join("link_to_dir")).unwrap();

        // Direct entry reader sanity check (skips `.` and `..`)
        let raw_entries = macos_bulk::read_dir_entries_fast(root, true).unwrap();
        assert!(raw_entries.iter().all(|e| &*e.name != "." && &*e.name != ".."));
        assert!(raw_entries.iter().any(|e| &*e.name == "large.bin"
            && e.metadata.unwrap().size == 256 * 1024
            && e.metadata.unwrap().r#type == NodeFileType::File));

        let ignore = vec![
            root.join("ignored_dir"),
            root.join("ignored_dir/included_sub/reignored"),
        ];
        let include = vec![root.join("ignored_dir/included_sub")];

        for need_metadata in [false, true] {
            let bulk_data = WalkData::new(root, &ignore, &include, need_metadata, || false);
            let fallback_data = WalkData::new(root, &ignore, &include, need_metadata, || false);

            let bulk_tree = walk_macos_bulk(root, &bulk_data).expect("bulk walk");
            let fallback_tree = walk_read_dir(root, &fallback_data).expect("read_dir walk");

            assert_eq!(
                bulk_tree, fallback_tree,
                "getattrlistbulk tree mismatch vs read_dir (need_metadata={need_metadata})"
            );
            assert_eq!(
                bulk_data.num_files.load(Ordering::Relaxed),
                fallback_data.num_files.load(Ordering::Relaxed),
                "num_files mismatch (need_metadata={need_metadata})"
            );
            assert_eq!(
                bulk_data.num_dirs.load(Ordering::Relaxed),
                fallback_data.num_dirs.load(Ordering::Relaxed),
                "num_dirs mismatch (need_metadata={need_metadata})"
            );
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_getattrlistbulk_benchmark_vs_read_dir() {
        let tmp = TempDir::new("fswalk_bulk_bench").unwrap();
        let root = tmp.path();

        // Build a 5,000-file fixture across 50 subdirectories.
        for d in 0..50u32 {
            let dir = root.join(format!("dir_{d:02}"));
            fs::create_dir(&dir).unwrap();
            for f in 0..100u32 {
                let mut file = fs::File::create(dir.join(format!("file_{f:03}.txt"))).unwrap();
                file.write_all(b"benchmark payload").unwrap();
            }
        }

        // Warm OS page cache once before timing both implementations identically.
        let warm_data = WalkData::simple(root, true);
        let _ = walk_read_dir(root, &warm_data).unwrap();

        let bench_path = |label: &str, target: &Path, need_metadata: bool| {
            let runs = 3;
            let mut bulk_best = Duration::MAX;
            let mut rd_best = Duration::MAX;
            let mut bulk_files = 0;
            let mut bulk_dirs = 0;
            let mut rd_files = 0;
            let mut rd_dirs = 0;

            for _ in 0..runs {
                let rd_data = WalkData::simple(target, need_metadata);
                let t0 = Instant::now();
                let _ = walk_read_dir(target, &rd_data).unwrap();
                rd_best = rd_best.min(t0.elapsed());
                rd_files = rd_data.num_files.load(Ordering::Relaxed);
                rd_dirs = rd_data.num_dirs.load(Ordering::Relaxed);

                let bulk_data = WalkData::simple(target, need_metadata);
                let t1 = Instant::now();
                let _ = walk_macos_bulk(target, &bulk_data).unwrap();
                bulk_best = bulk_best.min(t1.elapsed());
                bulk_files = bulk_data.num_files.load(Ordering::Relaxed);
                bulk_dirs = bulk_data.num_dirs.load(Ordering::Relaxed);
            }

            assert_eq!(bulk_files, rd_files, "{label}: file count mismatch");
            assert_eq!(bulk_dirs, rd_dirs, "{label}: dir count mismatch");
            let speedup = rd_best.as_secs_f64() / bulk_best.as_secs_f64().max(1e-9);
            println!(
                "[bench] {label} (need_metadata={need_metadata}, {bulk_files} files, {bulk_dirs} dirs): read_dir={:.2}ms vs getattrlistbulk={:.2}ms ({speedup:.2}x)",
                rd_best.as_secs_f64() * 1000.0,
                bulk_best.as_secs_f64() * 1000.0,
            );
        };

        bench_path("5k_temp_files", root, true);
        bench_path("5k_temp_files", root, false);

        let sys_fw = Path::new("/System/Library/Frameworks");
        if sys_fw.is_dir() {
            bench_path("/System/Library/Frameworks", sys_fw, true);
            bench_path("/System/Library/Frameworks", sys_fw, false);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_bulk_malformed_batch_triggers_read_dir_fallback() {
        let too_short = macos_bulk::make_malformed_len_batch(4);
        let mut entries = Vec::new();
        let err = macos_bulk::parse_bulk_batch(&too_short, 1, false, &|| false, &mut entries)
            .err()
            .expect("entry_len < min_entry_size must return error");
        assert_eq!(err.kind(), ErrorKind::InvalidData);
        assert!(macos_bulk::should_fallback_to_read_dir(&err));

        let out_of_bounds = macos_bulk::make_malformed_len_batch(1024);
        let err = macos_bulk::parse_bulk_batch(&out_of_bounds, 1, false, &|| false, &mut entries)
            .err()
            .expect("entry_len exceeding batch buffer must return error");
        assert_eq!(err.kind(), ErrorKind::InvalidData);
        assert!(macos_bulk::should_fallback_to_read_dir(&err));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_bulk_missing_objtype_marks_entry_for_metadata_fallback() {
        let batch = macos_bulk::make_entry_without_objtype_batch(b"subdir");
        let mut entries = Vec::new();
        macos_bulk::parse_bulk_batch(&batch, 1, true, &|| false, &mut entries)
            .expect("entry without ATTR_CMN_OBJTYPE should parse cleanly");
        assert_eq!(entries.len(), 1);
        assert_eq!(&*entries[0].name, "subdir");
        assert!(!entries[0].objtype_returned);
        assert_eq!(entries[0].file_type, NodeFileType::Unknown);
    }
}
