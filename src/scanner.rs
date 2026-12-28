//! Parallel filesystem scanner that builds an in-memory size tree.

use rayon::prelude::*;
use serde::Serialize;
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::fs::{self, Metadata};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

/// Folders with at least this many entries have their entries looked up in parallel.
const PAR_STAT: usize = 64;

/// The most threads a scan uses, whatever is asked for.
pub const MAX_THREADS: usize = 256;

/// How many threads scan: a fixed number, or so many per core.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Threads {
    Fixed(usize),
    PerCore(f64),
}

impl Threads {
    /// `16` for 16 threads, `4x` (or `1.5x`, `4×`, `4 per core`) for so many per core.
    pub fn parse(s: &str) -> Result<Threads, String> {
        let t = s.trim().to_lowercase();
        let per_core = ["per core", "x", "×"].iter().find_map(|end| t.strip_suffix(end));
        let bad = || format!("\"{}\" is not a number of threads, such as 16, or so many per core, such as 4x", s.trim());
        match per_core {
            Some(f) => {
                let f: f64 = f.trim().parse().map_err(|_| bad())?;
                if !(f > 0.0 && f <= MAX_THREADS as f64) {
                    return Err(format!("Use more than 0 and at most {MAX_THREADS} threads per core"));
                }
                Ok(Threads::PerCore(f))
            }
            None => {
                let n: usize = t.parse().map_err(|_| bad())?;
                if !(1..=MAX_THREADS).contains(&n) {
                    return Err(format!("Use 1 to {MAX_THREADS} threads"));
                }
                Ok(Threads::Fixed(n))
            }
        }
    }

    /// The number of threads on this machine.
    pub fn count(self) -> usize {
        match self {
            Threads::Fixed(n) => n,
            Threads::PerCore(f) => ((cores() as f64 * f).round() as usize).max(1),
        }
        .min(MAX_THREADS)
    }
}

impl std::fmt::Display for Threads {
    fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        match self {
            Threads::Fixed(n) => write!(f, "{n}"),
            Threads::PerCore(x) => write!(f, "{x}x"),
        }
    }
}

/// The cores this process may use.
pub fn cores() -> usize {
    std::thread::available_parallelism().map_or(4, |n| n.get())
}

/// How many threads scan at once by default. Scanning mostly waits for the disk, and disks
/// (spinning ones and RAID most of all) answer faster with many requests queued, so this is
/// well above the number of cores.
pub fn default_threads() -> usize {
    (cores() * 4).clamp(16, 64)
}

/// Kernel/virtual filesystems that never hold user data and must not be walked.
const PSEUDO_FS: &[&str] = &[
    "proc", "sysfs", "devtmpfs", "devpts", "cgroup", "cgroup2", "debugfs", "tracefs", "securityfs",
    "pstore", "bpf", "configfs", "fusectl", "mqueue", "hugetlbfs", "autofs", "binfmt_misc",
    "efivarfs", "nsfs", "rpc_pipefs", "selinuxfs",
];

/// One file or directory. Directory totals include the whole subtree.
#[derive(Clone)]
pub struct Node {
    pub name: Box<str>,
    pub is_dir: bool,
    /// Logical size in bytes.
    pub size: u64,
    /// Size on disk in bytes (st_blocks * 512).
    pub allocated: u64,
    /// Files in subtree (0 for files).
    pub files: u64,
    /// Directories in subtree, excluding self.
    pub dirs: u64,
    /// Modification time (unix seconds); for directories, the newest in the subtree.
    pub mtime: i64,
    /// Files: when last used, the later of access and modification time (unix seconds).
    /// Access times are only as fresh as the mount allows (relatime: about once a day; noatime: never).
    pub used: i64,
    /// Directory could not be (fully) read.
    pub error: bool,
    /// The whole subtree was scanned (false where a cancelled scan stopped early).
    /// Unreadable folders count as complete: scanning them again would give the same result.
    pub complete: bool,
    /// Children, sorted by size descending.
    pub children: Vec<Node>,
}

impl Node {
    /// Find a descendant by a `/`-separated path relative to this node.
    pub fn find(&self, rel: &str) -> Option<&Node> {
        let mut cur = self;
        for seg in rel.split('/').filter(|s| !s.is_empty()) {
            cur = cur.children.iter().find(|c| &*c.name == seg)?;
        }
        Some(cur)
    }
}

/// How many folder levels below the scan root get a live node.
pub const LIVE_DEPTH: usize = 3;

/// How many of its largest files each live folder keeps track of.
pub const LIVE_TOP: usize = 200;

/// A file in a live folder's largest files: (size, path from the scan root, size on disk, mtime).
/// Smallest on top of the heap, so it is the one to drop.
type TopEntry = Reverse<(u64, Arc<str>, u64, i64)>;

/// Running totals for one folder, updated while the scan is in progress.
/// Only the top `LIVE_DEPTH` levels get one, so memory stays small.
#[derive(Default)]
pub struct LiveDir {
    pub name: Box<str>,
    pub size: AtomicU64,
    pub allocated: AtomicU64,
    pub files: AtomicU64,
    pub dirs: AtomicU64,
    /// The whole subtree has been scanned.
    pub done: AtomicBool,
    pub children: Mutex<Vec<Arc<LiveDir>>>,
    /// Bytes and files per age band (see `Layers`), with ages measured from `Progress::started`.
    layer_bytes: [AtomicU64; AGE_LAYERS],
    layer_files: [AtomicU64; AGE_LAYERS],
    /// Files and bytes per extension.
    exts: Mutex<HashMap<Box<str>, (u64, u64)>>,
    /// The `LIVE_TOP` largest files found so far.
    top: Mutex<BinaryHeap<TopEntry>>,
}

impl LiveDir {
    fn new(name: Box<str>) -> Self {
        Self { name, ..Default::default() }
    }

    /// Age layers of the files found so far.
    pub fn layers(&self) -> Layers {
        let mut l = Layers::default();
        for i in 0..AGE_LAYERS {
            l.bytes[i] = self.layer_bytes[i].load(Relaxed);
            l.files[i] = self.layer_files[i].load(Relaxed);
        }
        l
    }

    /// Size and count per extension of the files found so far, largest first.
    pub fn extensions(&self) -> Vec<ExtStat> {
        let exts = self.exts.lock().unwrap();
        let mut out: Vec<ExtStat> = exts.iter().map(|(e, &(files, size))| ExtStat { ext: e.to_string(), files, size }).collect();
        drop(exts);
        out.sort_unstable_by(|a, b| b.size.cmp(&a.size));
        out
    }

    /// The largest files found so far, largest first, with paths relative to this folder
    /// (`rel`: this folder's path from the scan root).
    pub fn top_files(&self, rel: &str) -> Vec<FileHit> {
        let rel = rel.trim_matches('/');
        let heap = self.top.lock().unwrap().clone();
        let mut out: Vec<FileHit> = heap
            .into_iter()
            .map(|Reverse((size, path, alloc, mtime))| {
                let path = if rel.is_empty() { path.to_string() } else { path.get(rel.len() + 1..).unwrap_or(&path).to_string() };
                FileHit { path, size, alloc, mtime }
            })
            .collect();
        out.sort_unstable_by(|a, b| b.size.cmp(&a.size));
        out
    }

    /// Find a descendant by a `/`-separated path relative to this node.
    pub fn find(self: &Arc<Self>, rel: &str) -> Option<Arc<LiveDir>> {
        let mut cur = self.clone();
        for seg in rel.split('/').filter(|s| !s.is_empty()) {
            let next = cur.children.lock().unwrap().iter().find(|c| &*c.name == seg).cloned()?;
            cur = next;
        }
        Some(cur)
    }
}

/// Live counters, readable while a scan runs.
#[derive(Default)]
pub struct Progress {
    pub files: AtomicU64,
    pub dirs: AtomicU64,
    pub bytes: AtomicU64,
    pub errors: AtomicU64,
    pub cancel: AtomicBool,
    pub current: Mutex<String>,
    /// Unix seconds the scan started: live age layers are measured from it.
    pub started: AtomicI64,
    /// Partial folder totals of the scan root, for showing results before the scan ends.
    pub live: Arc<LiveDir>,
}

#[derive(Clone, Default)]
pub struct ScanOptions {
    /// Do not descend into directories on other filesystems.
    pub one_file_system: bool,
    /// Absolute directory paths to skip entirely (in addition to pseudo-filesystem mounts).
    pub exclude: Vec<PathBuf>,
    /// Threads reading the disk at once; 0 for `default_threads()`.
    pub threads: usize,
}

struct Ctx<'a> {
    /// The folder being scanned.
    root: &'a Path,
    /// Unix seconds the scan started.
    now: i64,
    /// An earlier result for a folder inside this scan: its complete subtrees are reused.
    reuse: Option<(&'a Path, &'a Node)>,
    opts: &'a ScanOptions,
    progress: &'a Progress,
    root_dev: u64,
    skip: HashSet<PathBuf>,
    seen_inodes: Mutex<HashSet<(u64, u64)>>,
}

impl Ctx<'_> {
    fn should_descend(&self, path: &Path, md: &Metadata) -> bool {
        (!self.opts.one_file_system || md.dev() == self.root_dev) && !self.skip.contains(path)
    }

    /// (logical, allocated) size of a file; hard links are counted once.
    fn file_sizes(&self, md: &Metadata) -> (u64, u64) {
        if md.nlink() > 1 && !self.seen_inodes.lock().unwrap().insert((md.dev(), md.ino())) {
            return (0, 0);
        }
        (md.len(), md.blocks() * 512)
    }

    /// A folder's path from the scan root, `/`-separated ("" for the root).
    fn rel(&self, path: &Path) -> String {
        path.strip_prefix(self.root).map(|r| r.to_string_lossy().into_owned()).unwrap_or_default()
    }
}

/// Lower-case extension of a file name; "" for none.
fn ext_of(name: &str) -> String {
    Path::new(name).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default()
}

/// Add the files directly in one folder (`dir_rel`: its path from the scan root) to the age
/// layers, extensions and largest files of the live folders in `live` (the folder's live
/// ancestors, and its own live node if it has one). Each live folder is locked once per call.
fn publish_files(live: &[&LiveDir], dir_rel: &str, files: &[&Node], now: i64) {
    if live.is_empty() || files.is_empty() {
        return;
    }
    let mut layers = Layers::default();
    let mut exts: HashMap<String, (u64, u64)> = HashMap::new();
    for f in files {
        layers.add_file(f, now);
        let e = exts.entry(ext_of(&f.name)).or_default();
        e.0 += 1;
        e.1 += f.size;
    }
    // Paths are made only for files that make it into a list.
    let mut paths: Vec<Option<Arc<str>>> = vec![None; files.len()];
    for l in live {
        for i in 0..AGE_LAYERS {
            if layers.files[i] > 0 {
                l.layer_bytes[i].fetch_add(layers.bytes[i], Relaxed);
                l.layer_files[i].fetch_add(layers.files[i], Relaxed);
            }
        }
        {
            let mut map = l.exts.lock().unwrap();
            for (e, &(n, size)) in &exts {
                match map.get_mut(e.as_str()) {
                    Some(v) => {
                        v.0 += n;
                        v.1 += size;
                    }
                    None => {
                        map.insert(e.as_str().into(), (n, size));
                    }
                }
            }
        }
        let mut heap = l.top.lock().unwrap();
        for (f, path) in files.iter().zip(paths.iter_mut()) {
            if heap.len() < LIVE_TOP || heap.peek().is_some_and(|Reverse(min)| f.size > min.0) {
                let path = path
                    .get_or_insert_with(|| if dir_rel.is_empty() { (*f.name).into() } else { format!("{dir_rel}/{}", f.name).into() })
                    .clone();
                heap.push(Reverse((f.size, path, f.allocated, f.mtime)));
                if heap.len() > LIVE_TOP {
                    heap.pop();
                }
            }
        }
    }
}

/// `publish_files` for every folder of a reused result `node`, at `dir_rel` and `depth`.
/// `live` holds the live nodes of its ancestors and, while `depth <= LIVE_DEPTH`, its own.
fn publish_reused(node: &Node, dir_rel: &str, depth: usize, live: &[&LiveDir], now: i64) {
    let files: Vec<&Node> = node.children.iter().filter(|c| !c.is_dir).collect();
    publish_files(live, dir_rel, &files, now);
    // Live nodes of the subfolders, made by `fill_live`.
    let kids: HashMap<Box<str>, Arc<LiveDir>> = if depth < LIVE_DEPTH {
        live.last().map(|l| l.children.lock().unwrap().iter().map(|k| (k.name.clone(), k.clone())).collect()).unwrap_or_default()
    } else {
        HashMap::new()
    };
    for c in node.children.iter().filter(|c| c.is_dir) {
        let rel = if dir_rel.is_empty() { c.name.to_string() } else { format!("{dir_rel}/{}", c.name) };
        match kids.get(&c.name) {
            Some(k) => {
                let chain: Vec<&LiveDir> = live.iter().copied().chain([&**k]).collect();
                publish_reused(c, &rel, depth + 1, &chain, now);
            }
            None => publish_reused(c, &rel, depth + 1, live, now),
        }
    }
}

/// Mount points of pseudo filesystems (proc, sysfs, ...) from /proc/self/mountinfo.
/// This also catches a host's /proc bind-mounted into a container (e.g. /host/proc).
pub fn pseudo_fs_mounts() -> Vec<PathBuf> {
    fs::read_to_string("/proc/self/mountinfo")
        .map(|s| parse_mountinfo(&s))
        .unwrap_or_default()
}

fn parse_mountinfo(text: &str) -> Vec<PathBuf> {
    mounts_in(text).into_iter().filter(|m| PSEUDO_FS.contains(&m.fs_type.as_str())).map(|m| m.path).collect()
}

/// A mounted filesystem, from /proc/self/mountinfo.
#[derive(Clone, Debug)]
pub struct Mount {
    pub path: PathBuf,
    pub fs_type: String,
    /// The device or dataset it comes from (/dev/sda2, pool/media).
    pub source: String,
}

impl Mount {
    /// Which drive it is on: the device, or for ZFS the pool. Bind mounts of the same device and
    /// datasets of the same pool are the same drive.
    pub fn drive(&self) -> &str {
        if self.fs_type == "zfs" {
            self.source.split('/').next().unwrap_or(&self.source)
        } else {
            &self.source
        }
    }

    /// Whether it holds data on a drive of its own: not a pseudo filesystem, memory, a
    /// container's overlay or a read-only image (snaps).
    pub fn is_drive(&self) -> bool {
        !PSEUDO_FS.contains(&self.fs_type.as_str())
            && !matches!(self.fs_type.as_str(), "tmpfs" | "ramfs" | "overlay" | "squashfs" | "iso9660" | "nsfs")
    }
}

/// Every mounted filesystem, from /proc/self/mountinfo.
pub fn mounts() -> Vec<Mount> {
    fs::read_to_string("/proc/self/mountinfo").map(|s| mounts_in(&s)).unwrap_or_default()
}

fn mounts_in(text: &str) -> Vec<Mount> {
    text.lines()
        .filter_map(|line| {
            // "<id> <parent> <maj:min> <root> <mountpoint> <opts> [optional...] - <fstype> <source> <superopts>"
            let (left, right) = line.split_once(" - ")?;
            let mount_point = left.split(' ').nth(4)?;
            let mut r = right.split(' ');
            let fs_type = r.next()?.to_string();
            let source = unescape_octal(r.next().unwrap_or(""));
            Some(Mount { path: PathBuf::from(unescape_octal(mount_point)), fs_type, source })
        })
        .collect()
}

/// The size of the filesystem holding `path`, and its free and used space, in bytes.
/// Free is what ordinary users can still use (space reserved for root left out).
pub fn fs_space(path: &Path) -> std::io::Result<(u64, u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes())?;
    // SAFETY: statvfs fills in the struct it is given; zeroed is a valid starting value for it.
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    if unsafe { libc::statvfs(c.as_ptr(), &mut s) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    let unit = s.f_frsize as u64;
    let total = s.f_blocks as u64 * unit;
    Ok((total, s.f_bavail as u64 * unit, total - s.f_bfree as u64 * unit))
}

/// mountinfo escapes space, tab, newline and backslash as \NNN octal.
fn unescape_octal(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\' && i + 3 < b.len() && b[i + 1..i + 4].iter().all(|c| (b'0'..=b'7').contains(c)) {
            out.push((b[i + 1] - b'0') * 64 + (b[i + 2] - b'0') * 8 + (b[i + 3] - b'0'));
            i += 4;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn mtime_of(md: &Metadata) -> i64 {
    md.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_secs() as i64)
}

/// Scan `root` recursively. Returns a partial tree if cancelled.
#[cfg(test)]
pub fn scan(root: &Path, opts: &ScanOptions, progress: &Progress) -> std::io::Result<Node> {
    scan_reusing(root, opts, progress, None)
}

/// Like `scan`, but where `reuse` (the path of an earlier scan's root, and its result) lies
/// inside `root`, the complete parts of that result are taken over instead of read again.
/// Hard links between the reused part and the rest are not matched up.
pub fn scan_reusing(root: &Path, opts: &ScanOptions, progress: &Progress, reuse: Option<(&Path, &Node)>) -> std::io::Result<Node> {
    let threads = if opts.threads > 0 { opts.threads } else { default_threads() };
    match rayon::ThreadPoolBuilder::new().num_threads(threads).thread_name(|i| format!("scan-{i}")).build() {
        Ok(pool) => pool.install(|| scan_in_pool(root, opts, progress, reuse)),
        Err(_) => scan_in_pool(root, opts, progress, reuse), // rayon's shared pool
    }
}

fn scan_in_pool(root: &Path, opts: &ScanOptions, progress: &Progress, reuse: Option<(&Path, &Node)>) -> std::io::Result<Node> {
    let md = fs::metadata(root)?;
    let now = std::time::SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
    progress.started.store(now, Relaxed);
    let ctx = Ctx {
        root,
        now,
        reuse,
        opts,
        progress,
        root_dev: md.dev(),
        skip: opts.exclude.iter().cloned().chain(pseudo_fs_mounts()).collect(),
        seen_inodes: Mutex::new(HashSet::new()),
    };
    let name: Box<str> = root.to_string_lossy().into();
    if md.is_dir() {
        let live = &*progress.live;
        let prev = reuse.filter(|(p, _)| *p == root).map(|(_, n)| n);
        Ok(scan_dir(&ctx, root, name, mtime_of(&md), 0, &[live], prev))
    } else {
        let (size, allocated) = ctx.file_sizes(&md);
        Ok(file_node(name, size, allocated, &md))
    }
}

fn file_node(name: Box<str>, size: u64, allocated: u64, md: &Metadata) -> Node {
    let mtime = mtime_of(md);
    let used = mtime.max(md.atime());
    Node { name, is_dir: false, size, allocated, files: 0, dirs: 0, mtime, used, error: false, complete: true, children: Vec::new() }
}

/// `live` holds the live nodes of the ancestors and, while `depth <= LIVE_DEPTH`, of this folder too
/// (then it is the last element).
/// `prev` is this folder in an earlier result, if any: reused as is when complete.
fn scan_dir<'a>(
    ctx: &Ctx<'a>,
    path: &Path,
    name: Box<str>,
    mtime: i64,
    depth: usize,
    live: &[&LiveDir],
    prev: Option<&'a Node>,
) -> Node {
    let own_live = (depth <= LIVE_DEPTH).then(|| live[live.len() - 1]);
    let node = match prev {
        Some(old) if old.is_dir && old.complete => graft(ctx, old, path, name, depth, live, own_live),
        _ => scan_dir_inner(ctx, path, name, mtime, depth, live, own_live, prev),
    };
    if let Some(l) = own_live {
        l.done.store(true, Relaxed);
    }
    node
}

/// Take over an earlier, complete result for a folder, counting it in the progress and live totals.
fn graft(ctx: &Ctx, old: &Node, path: &Path, name: Box<str>, depth: usize, live: &[&LiveDir], own_live: Option<&LiveDir>) -> Node {
    let mut node = old.clone();
    node.name = name;
    let p = ctx.progress;
    p.dirs.fetch_add(1 + node.dirs, Relaxed);
    p.files.fetch_add(node.files, Relaxed);
    p.bytes.fetch_add(node.size, Relaxed);
    // The parent already counted this folder itself; add what is inside it.
    for l in live {
        l.size.fetch_add(node.size, Relaxed);
        l.allocated.fetch_add(node.allocated, Relaxed);
        l.files.fetch_add(node.files, Relaxed);
        l.dirs.fetch_add(node.dirs, Relaxed);
    }
    if let Some(l) = own_live {
        fill_live(&node, l, depth);
    }
    publish_reused(&node, &ctx.rel(path), depth, live, ctx.now);
    node
}

/// Live nodes for the subfolders of a finished `node`, down to `LIVE_DEPTH`.
fn fill_live(node: &Node, live: &LiveDir, depth: usize) {
    if depth >= LIVE_DEPTH {
        return;
    }
    let kids: Vec<Arc<LiveDir>> = node
        .children
        .iter()
        .filter(|c| c.is_dir)
        .map(|c| {
            let l = LiveDir::new(c.name.clone());
            l.size.store(c.size, Relaxed);
            l.allocated.store(c.allocated, Relaxed);
            l.files.store(c.files, Relaxed);
            l.dirs.store(c.dirs, Relaxed);
            l.done.store(true, Relaxed);
            fill_live(c, &l, depth + 1);
            Arc::new(l)
        })
        .collect();
    live.children.lock().unwrap().extend(kids);
}

#[allow(clippy::too_many_arguments)]
fn scan_dir_inner<'a>(
    ctx: &Ctx<'a>,
    path: &Path,
    name: Box<str>,
    mtime: i64,
    depth: usize,
    live: &[&LiveDir],
    own_live: Option<&LiveDir>,
    prev: Option<&'a Node>,
) -> Node {
    let p = ctx.progress;
    p.dirs.fetch_add(1, Relaxed);
    if let Ok(mut cur) = p.current.try_lock() {
        *cur = path.to_string_lossy().into_owned();
    }
    let mut node =
        Node {
            name,
            is_dir: true,
            size: 0,
            allocated: 0,
            files: 0,
            dirs: 0,
            mtime,
            used: 0,
            error: false,
            complete: false,
            children: Vec::new(),
        };
    if p.cancel.load(Relaxed) {
        return node;
    }

    let entries = match fs::read_dir(path) {
        Ok(rd) => rd,
        Err(_) => {
            node.error = true;
            node.complete = true;
            p.errors.fetch_add(1, Relaxed);
            return node;
        }
    };

    let mut listed = Vec::new();
    for entry in entries {
        match entry {
            Ok(e) => listed.push(e),
            Err(_) => {
                node.error = true;
                p.errors.fetch_add(1, Relaxed);
            }
        }
    }
    // DirEntry::metadata does not follow symlinks. Each lookup can wait for the disk, so in
    // big folders they run in parallel.
    let looked_up: Vec<_> = if listed.len() >= PAR_STAT {
        listed.into_par_iter().map(|e| { let md = e.metadata(); (e, md) }).collect()
    } else {
        listed.into_iter().map(|e| { let md = e.metadata(); (e, md) }).collect()
    };

    let mut subdirs = Vec::new();
    let (mut own_size, mut own_alloc, mut own_files) = (0u64, 0u64, 0u64);
    for (entry, md) in looked_up {
        let Ok(md) = md else {
            node.error = true;
            p.errors.fetch_add(1, Relaxed);
            continue;
        };
        let child_name: Box<str> = entry.file_name().to_string_lossy().into();
        if md.is_dir() {
            let child_path = entry.path();
            if !ctx.should_descend(&child_path, &md) {
                continue;
            }
            subdirs.push((child_path, child_name, mtime_of(&md)));
        } else {
            let (size, allocated) = ctx.file_sizes(&md);
            p.files.fetch_add(1, Relaxed);
            p.bytes.fetch_add(size, Relaxed);
            own_size += size;
            own_alloc += allocated;
            own_files += 1;
            node.children.push(file_node(child_name, size, allocated, &md));
        }
    }

    // Publish this folder's own files to the live totals of every live ancestor.
    let files: Vec<&Node> = node.children.iter().collect(); // only files so far
    publish_files(live, &ctx.rel(path), &files, ctx.now);
    for l in live {
        l.size.fetch_add(own_size, Relaxed);
        l.allocated.fetch_add(own_alloc, Relaxed);
        l.files.fetch_add(own_files, Relaxed);
        l.dirs.fetch_add(subdirs.len() as u64, Relaxed);
    }
    // Live nodes for the subfolders, created before descending so they show up at once.
    let sub_live: Vec<Option<Arc<LiveDir>>> = match own_live {
        Some(l) if depth < LIVE_DEPTH => {
            let made: Vec<Arc<LiveDir>> = subdirs.iter().map(|(_, n, _)| Arc::new(LiveDir::new(n.clone()))).collect();
            l.children.lock().unwrap().extend(made.iter().cloned());
            made.into_iter().map(Some).collect()
        }
        _ => vec![None; subdirs.len()],
    };

    // Earlier results for the subfolders: the reused scan's root, or this folder's old children.
    let old_dirs: HashMap<&str, &'a Node> =
        prev.map(|n| n.children.iter().filter(|c| c.is_dir).map(|c| (&*c.name, c)).collect()).unwrap_or_default();
    let old_for = |path: &Path, name: &str| -> Option<&'a Node> {
        match ctx.reuse {
            Some((rp, rn)) if rp == path => Some(rn),
            _ => old_dirs.get(name).copied(),
        }
    };

    let visit = |((path, name, mtime), sl): ((PathBuf, Box<str>, i64), Option<Arc<LiveDir>>)| {
        let old = old_for(&path, &name);
        match &sl {
            Some(sl) => {
                let chain: Vec<&LiveDir> = live.iter().copied().chain([&**sl]).collect();
                scan_dir(ctx, &path, name, mtime, depth + 1, &chain, old)
            }
            None => scan_dir(ctx, &path, name, mtime, depth + 1, live, old),
        }
    };
    // Take over finished subfolders first (instant), so they don't queue behind ones being read.
    let (reused, to_scan): (Vec<_>, Vec<_>) = subdirs
        .into_iter()
        .zip(sub_live)
        .partition(|((path, name, _), _)| old_for(path, name).is_some_and(|o| o.is_dir && o.complete));
    node.children.extend(reused.into_iter().map(visit));
    let sub: Vec<Node> = to_scan.into_par_iter().map(visit).collect();
    node.children.extend(sub);
    node.complete = !p.cancel.load(Relaxed) && node.children.iter().all(|c| c.complete);

    for c in &node.children {
        node.size += c.size;
        node.allocated += c.allocated;
        node.mtime = node.mtime.max(c.mtime);
        if c.is_dir {
            node.dirs += 1 + c.dirs;
            node.files += c.files;
        } else {
            node.files += 1;
        }
    }
    node.children.sort_unstable_by(|a, b| b.size.cmp(&a.size));
    node.children.shrink_to_fit();
    node
}

#[derive(Serialize)]
pub struct FileHit {
    pub path: String,
    pub size: u64,
    pub alloc: u64,
    pub mtime: i64,
}

/// The `limit` largest files under `node`, largest first. Paths are relative to `node`.
pub fn top_files(node: &Node, limit: usize) -> Vec<FileHit> {
    fn walk(n: &Node, prefix: &mut String, heap: &mut BinaryHeap<Reverse<(u64, String, u64, i64)>>, limit: usize) {
        for c in &n.children {
            if c.is_dir {
                let len = prefix.len();
                prefix.push_str(&c.name);
                prefix.push('/');
                walk(c, prefix, heap, limit);
                prefix.truncate(len);
            } else if heap.len() < limit || heap.peek().is_some_and(|Reverse(min)| c.size > min.0) {
                heap.push(Reverse((c.size, format!("{prefix}{}", c.name), c.allocated, c.mtime)));
                if heap.len() > limit {
                    heap.pop();
                }
            }
        }
    }
    if limit == 0 {
        return Vec::new();
    }
    let mut heap = BinaryHeap::with_capacity(limit + 1);
    walk(node, &mut String::new(), &mut heap, limit);
    let mut out: Vec<FileHit> = heap
        .into_iter()
        .map(|Reverse((size, path, alloc, mtime))| FileHit { path, size, alloc, mtime })
        .collect();
    out.sort_unstable_by(|a, b| b.size.cmp(&a.size));
    out
}

/// Upper ends of the age bands, in days since last use; older files fall in the last band.
pub const AGE_BANDS_DAYS: [i64; 7] = [30, 91, 182, 365, 730, 1095, 1825];
pub const AGE_LAYERS: usize = AGE_BANDS_DAYS.len() + 1;

/// Bytes and file counts per age band.
#[derive(Clone, Copy, Default, Serialize)]
pub struct Layers {
    pub bytes: [u64; AGE_LAYERS],
    pub files: [u64; AGE_LAYERS],
}

impl Layers {
    pub fn add(&mut self, o: &Layers) {
        for i in 0..AGE_LAYERS {
            self.bytes[i] += o.bytes[i];
            self.files[i] += o.files[i];
        }
    }

    /// When the bytes were last used, estimated from the bands: the age by which half the bytes
    /// were last used (assuming ages spread evenly within a band), and the bytes a year or older.
    /// Coarse next to `last_use`, but needs no file list. None for no bytes.
    pub fn last_use(&self) -> Option<LastUse> {
        const DAY: i64 = 86_400;
        let total: u64 = self.bytes.iter().sum();
        if total == 0 {
            return None;
        }
        let year = AGE_BANDS_DAYS.iter().position(|&d| d == 365).map_or(0, |i| i + 1);
        let old = self.bytes[year..].iter().sum();
        // Band i spans [lower, upper) days; the last band is taken to end at 10 years.
        let lower = |i: usize| if i == 0 { 0 } else { AGE_BANDS_DAYS[i - 1] };
        let upper = |i: usize| AGE_BANDS_DAYS.get(i).copied().unwrap_or(3650);
        let half = total as f64 / 2.0;
        let mut acc = 0.0;
        for (i, &b) in self.bytes.iter().enumerate() {
            if b > 0 && acc + b as f64 >= half {
                let frac = (half - acc) / b as f64;
                let days = lower(i) as f64 + frac * (upper(i) - lower(i)) as f64;
                return Some(LastUse { age: (days * DAY as f64) as i64, old });
            }
            acc += b as f64;
        }
        None
    }

    fn add_file(&mut self, f: &Node, now: i64) {
        let days = (now - f.used).max(0) / 86400;
        let band = AGE_BANDS_DAYS.iter().take_while(|&&d| days >= d).count();
        self.bytes[band] += f.size;
        self.files[band] += 1;
    }
}

/// Age layers of everything under `node`; `now` is unix seconds.
pub fn age_layers(node: &Node, now: i64) -> Layers {
    let mut l = Layers::default();
    if node.is_dir {
        for c in &node.children {
            if c.is_dir {
                l.add(&age_layers(c, now));
            } else {
                l.add_file(c, now);
            }
        }
    } else {
        l.add_file(node, now);
    }
    l
}

/// Age layers of the files directly in `node` (not in its subfolders).
pub fn own_age_layers(node: &Node, now: i64) -> Layers {
    let mut l = Layers::default();
    for c in node.children.iter().filter(|c| !c.is_dir) {
        l.add_file(c, now);
    }
    l
}

/// How long ago the bytes under a node were last used.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct LastUse {
    /// Seconds since last use by which half the bytes were last used (the median by bytes).
    pub age: i64,
    /// Bytes not used for a year or more.
    pub old: u64,
}

/// Fine, logarithmic age buckets: 7 per factor of e (about 2.7) in hours, from minutes to decades.
const USE_BUCKETS: usize = 100;
const USE_SCALE: f64 = 7.0;

fn use_bucket(age: i64) -> usize {
    (((1.0 + age.max(0) as f64 / 3600.0).ln() * USE_SCALE) as usize).min(USE_BUCKETS - 1)
}

fn bucket_age(b: f64) -> i64 {
    (((b / USE_SCALE).exp() - 1.0) * 3600.0) as i64
}

/// When the bytes under `node` were last used; `now` is unix seconds. None for no bytes.
pub fn last_use(node: &Node, now: i64) -> Option<LastUse> {
    fn walk(n: &Node, now: i64, hist: &mut [u64; USE_BUCKETS], old: &mut u64) {
        if n.is_dir {
            for c in &n.children {
                walk(c, now, hist, old);
            }
        } else {
            let age = now - n.used;
            hist[use_bucket(age)] += n.size;
            if age >= 365 * 86400 {
                *old += n.size;
            }
        }
    }
    let mut hist = [0u64; USE_BUCKETS];
    let mut old = 0;
    walk(node, now, &mut hist, &mut old);
    let total: u64 = hist.iter().sum();
    if total == 0 {
        return None;
    }
    if !node.is_dir {
        return Some(LastUse { age: (now - node.used).max(0), old });
    }
    // The bucket holding the middle byte, and how far into it, for a smooth estimate.
    let half = total as f64 / 2.0;
    let mut acc = 0.0;
    for (b, &v) in hist.iter().enumerate() {
        if v > 0 && acc + v as f64 >= half {
            let frac = (half - acc) / v as f64;
            return Some(LastUse { age: bucket_age(b as f64 + frac), old });
        }
        acc += v as f64;
    }
    None
}

#[derive(Serialize)]
pub struct ExtStat {
    pub ext: String,
    pub files: u64,
    pub size: u64,
}

/// Size and count per file extension under `node`, largest first.
pub fn extensions(node: &Node) -> Vec<ExtStat> {
    fn walk(n: &Node, map: &mut HashMap<String, (u64, u64)>) {
        for c in &n.children {
            if c.is_dir {
                walk(c, map);
            } else {
                let e = map.entry(ext_of(&c.name)).or_default();
                e.0 += 1;
                e.1 += c.size;
            }
        }
    }
    let mut map = HashMap::new();
    if node.is_dir {
        walk(node, &mut map);
    }
    let mut out: Vec<ExtStat> = map.into_iter().map(|(ext, (files, size))| ExtStat { ext, files, size }).collect();
    out.sort_unstable_by(|a, b| b.size.cmp(&a.size));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_temp_tree() {
        let root = std::env::temp_dir().join(format!("ksb-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("a/b")).unwrap();
        fs::write(root.join("big.bin"), vec![0u8; 5000]).unwrap();
        fs::write(root.join("a/one.txt"), vec![0u8; 100]).unwrap();
        fs::write(root.join("a/b/two.TXT"), vec![0u8; 300]).unwrap();

        let progress = Progress::default();
        let tree = scan(&root, &ScanOptions::default(), &progress).unwrap();
        fs::remove_dir_all(&root).unwrap();

        assert_eq!(tree.size, 5400);
        assert_eq!(tree.files, 3);
        assert_eq!(tree.dirs, 2);
        assert_eq!(&*tree.children[0].name, "big.bin");
        assert_eq!(tree.find("a/b").unwrap().size, 300);

        let top = top_files(&tree, 2);
        assert_eq!(top.len(), 2);
        assert_eq!(top[1].path, "a/b/two.TXT");

        let ext = extensions(&tree);
        assert_eq!(ext[0].ext, "bin");
        assert_eq!((ext[1].ext.as_str(), ext[1].files, ext[1].size), ("txt", 2, 400));
    }

    #[test]
    fn live_totals_match_tree() {
        let root = std::env::temp_dir().join(format!("ksb-live-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("a/b/c/d/e")).unwrap();
        fs::write(root.join("top"), vec![0u8; 10]).unwrap();
        fs::write(root.join("a/x"), vec![0u8; 20]).unwrap();
        fs::write(root.join("a/b/c/d/e/deep"), vec![0u8; 40]).unwrap();
        let progress = Progress::default();
        let tree = scan(&root, &ScanOptions::default(), &progress).unwrap();
        fs::remove_dir_all(&root).unwrap();

        let live = progress.live.clone();
        assert!(live.done.load(Relaxed));
        assert_eq!(live.size.load(Relaxed), tree.size);
        assert_eq!(live.files.load(Relaxed), tree.files);
        assert_eq!(live.dirs.load(Relaxed), tree.dirs);
        // Levels up to LIVE_DEPTH have live nodes, deeper ones are folded into their ancestors.
        let c = live.find("a/b/c").unwrap();
        assert_eq!(c.size.load(Relaxed), 40);
        assert!(c.children.lock().unwrap().is_empty());
        assert_eq!(live.find("a").unwrap().size.load(Relaxed), 60);
        assert_live_stats_match(&live, &tree, progress.started.load(Relaxed));
    }

    /// The live age layers, extensions and largest files of the root and of `a`, `a/b`, `a/b/c`
    /// (where present) agree with the finished tree.
    fn assert_live_stats_match(live: &Arc<LiveDir>, tree: &Node, now: i64) {
        for rel in ["", "a", "a/b", "a/b/c", "sub", "sub/done"] {
            let (Some(l), Some(n)) = (live.find(rel), tree.find(rel)) else { continue };
            let (got, want) = (l.layers(), age_layers(n, now));
            assert_eq!((got.bytes, got.files), (want.bytes, want.files), "layers of {rel:?}");
            let key = |v: Vec<ExtStat>| {
                let mut v: Vec<_> = v.into_iter().map(|e| (e.ext, e.files, e.size)).collect();
                v.sort();
                v
            };
            assert_eq!(key(l.extensions()), key(extensions(n)), "extensions of {rel:?}");
            let paths = |v: Vec<FileHit>| v.into_iter().map(|f| (f.size, f.path)).collect::<Vec<_>>();
            assert_eq!(paths(l.top_files(rel)), paths(top_files(n, LIVE_TOP)), "largest files of {rel:?}");
        }
    }

    #[test]
    fn reuses_complete_parts_of_an_earlier_scan() {
        let root = std::env::temp_dir().join(format!("ksb-reuse-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("sub/done")).unwrap();
        fs::create_dir_all(root.join("sub/partial")).unwrap();
        fs::create_dir_all(root.join("other")).unwrap();
        fs::write(root.join("sub/done/a"), vec![0u8; 100]).unwrap();
        fs::write(root.join("sub/partial/b"), vec![0u8; 200]).unwrap();
        fs::write(root.join("other/c"), vec![0u8; 400]).unwrap();
        let fresh = scan(&root, &ScanOptions::default(), &Progress::default()).unwrap();

        // An earlier scan of root/sub, where "done" finished and "partial" was cut short.
        let mut old = scan(&root.join("sub"), &ScanOptions::default(), &Progress::default()).unwrap();
        for c in &mut old.children {
            match &*c.name {
                "done" => c.size = 1_000_000, // marker: shows up only if reused
                "partial" => {
                    c.complete = false;
                    c.size = 7;
                }
                _ => {}
            }
        }
        old.complete = false;

        let progress = Progress::default();
        let sub = root.join("sub");
        let tree = scan_reusing(&root, &ScanOptions::default(), &progress, Some((&sub, &old))).unwrap();
        fs::remove_dir_all(&root).unwrap();

        assert!(tree.complete);
        assert_eq!(tree.find("sub/done").unwrap().size, 1_000_000, "complete part reused");
        assert_eq!(tree.find("sub/partial").unwrap().size, 200, "incomplete part scanned again");
        assert_eq!(tree.find("other").unwrap().size, 400);
        assert_eq!(&*tree.find("sub").unwrap().name, "sub");
        assert_eq!(tree.files, fresh.files);
        assert_eq!(tree.dirs, fresh.dirs);
        // Live totals and progress include the reused part.
        assert_eq!(progress.live.size.load(Relaxed), tree.size);
        assert_eq!(progress.live.find("sub/done").unwrap().size.load(Relaxed), 1_000_000);
        assert_eq!(progress.files.load(Relaxed), tree.files);
        assert_eq!(progress.dirs.load(Relaxed), tree.dirs + 1);
        // Reused parts count in the live layers, extensions and largest files too.
        assert_live_stats_match(&progress.live, &tree, progress.started.load(Relaxed));
        let sub_top = progress.live.find("sub").unwrap().top_files("sub");
        assert!(sub_top.iter().any(|f| f.path == "done/a"), "reused file listed");
    }

    #[test]
    fn cancelled_scan_is_incomplete() {
        let root = std::env::temp_dir().join(format!("ksb-cancel-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("a")).unwrap();
        let progress = Progress::default();
        progress.cancel.store(true, Relaxed);
        let tree = scan(&root, &ScanOptions::default(), &progress).unwrap();
        let done = scan(&root, &ScanOptions::default(), &Progress::default()).unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert!(!tree.complete);
        assert!(done.complete && done.children.iter().all(|c| c.complete));
    }

    #[test]
    fn age_layers_by_last_use() {
        let now = 1_000_000_000;
        let f = |size, days_ago: i64| Node {
            name: "f".into(),
            is_dir: false,
            size,
            allocated: size,
            files: 0,
            dirs: 0,
            mtime: 0,
            used: now - days_ago * 86400,
            error: false,
            complete: true,
            children: vec![],
        };
        let mut dir = f(0, 0);
        dir.is_dir = true;
        let mut sub = dir.clone();
        sub.children = vec![f(5, 400), f(7, 4000)];
        dir.children = vec![f(1, 0), f(2, 29), f(3, 30), sub, f(9, -5)];
        let l = age_layers(&dir, now);
        assert_eq!(l.bytes, [1 + 2 + 9, 3, 0, 0, 5, 0, 0, 7]);
        assert_eq!(l.files.iter().sum::<u64>(), 6);
        assert_eq!(own_age_layers(&dir, now).bytes, [12, 3, 0, 0, 0, 0, 0, 0]);
        // 12 of the 27 bytes are in the first band, 3 in the next (30–91 days): the 13.5th byte
        // is half way through that band, at 60.5 days. 5 + 7 bytes are a year or older.
        let u = l.last_use().unwrap();
        assert_eq!(u.old, 12);
        assert_eq!(u.age, 60 * 86_400 + 43_200);
    }

    #[test]
    fn hard_links_counted_once() {
        let root = std::env::temp_dir().join(format!("ksb-hl-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("a"), vec![1u8; 8192]).unwrap();
        fs::hard_link(root.join("a"), root.join("b")).unwrap();
        let tree = scan(&root, &ScanOptions::default(), &Progress::default()).unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert_eq!(tree.size, 8192);
        assert_eq!(tree.files, 2);
    }

    #[test]
    fn last_use_median_by_bytes() {
        let day = 86_400;
        let now = 1000 * day;
        let file = |name: &str, size: u64, age_days: i64| Node {
            name: name.into(), is_dir: false, size, allocated: size, files: 0, dirs: 0,
            mtime: now - age_days * day, used: now - age_days * day, error: false, complete: true, children: vec![],
        };
        let dir = |kids: Vec<Node>| Node {
            name: "d".into(), is_dir: true, size: kids.iter().map(|k| k.size).sum(), allocated: 0, files: kids.len() as u64,
            dirs: 0, mtime: 0, used: 0, error: false, complete: true, children: kids,
        };
        // Most bytes are two years old: the median is about two years, whatever the small files say.
        let d = dir(vec![file("a", 900, 730), file("b", 50, 1), file("c", 50, 3)]);
        let u = last_use(&d, now).unwrap();
        assert!((u.age - 730 * day).abs() < 730 * day / 10, "{}", u.age / day);
        assert_eq!(u.old, 900);
        // A file's age is exact.
        assert_eq!(last_use(&file("x", 5, 40), now).unwrap().age, 40 * day);
        assert_eq!(last_use(&dir(vec![]), now), None);
    }

    #[test]
    fn parses_mountinfo() {
        let text = "\
22 1 0:21 / /proc rw,nosuid shared:5 - proc proc rw
23 1 0:22 / /sys rw,nosuid shared:6 - sysfs sysfs rw
25 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw
90 25 0:21 / /host/my\\040proc rw - proc proc rw
91 25 0:40 / /mnt/data rw - xfs /dev/sdb1 rw";
        let got = parse_mountinfo(text);
        let want: Vec<PathBuf> = ["/proc", "/sys", "/host/my proc"].iter().map(PathBuf::from).collect();
        assert_eq!(got, want);
    }

    #[test]
    fn threads_parse() {
        assert_eq!(Threads::parse("16"), Ok(Threads::Fixed(16)));
        assert_eq!(Threads::parse(" 4x "), Ok(Threads::PerCore(4.0)));
        assert_eq!(Threads::parse("1.5X"), Ok(Threads::PerCore(1.5)));
        assert_eq!(Threads::parse("2×"), Ok(Threads::PerCore(2.0)));
        assert_eq!(Threads::parse("3 per core"), Ok(Threads::PerCore(3.0)));
        for bad in ["", "0", "x", "-2x", "0x", "lots", "1000"] {
            assert!(Threads::parse(bad).is_err(), "{bad}");
        }
        assert_eq!(Threads::PerCore(4.0).to_string(), "4x");
        assert_eq!(Threads::PerCore(1.5).to_string(), "1.5x");
        assert_eq!(Threads::Fixed(16).to_string(), "16");
        assert_eq!(Threads::Fixed(16).count(), 16);
        assert_eq!(Threads::PerCore(0.01).count(), 1);
        assert_eq!(Threads::PerCore(2.0).count(), (cores() * 2).min(MAX_THREADS));
    }
}
