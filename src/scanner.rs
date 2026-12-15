//! Parallel filesystem scanner that builds an in-memory size tree.

use rayon::prelude::*;
use serde::Serialize;
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::fs::{self, Metadata};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

/// Kernel/virtual filesystems that never hold user data and must not be walked.
const PSEUDO_FS: &[&str] = &[
    "proc", "sysfs", "devtmpfs", "devpts", "cgroup", "cgroup2", "debugfs", "tracefs", "securityfs",
    "pstore", "bpf", "configfs", "fusectl", "mqueue", "hugetlbfs", "autofs", "binfmt_misc",
    "efivarfs", "nsfs", "rpc_pipefs", "selinuxfs",
];

/// One file or directory. Directory totals include the whole subtree.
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
    /// Directory could not be (fully) read.
    pub error: bool,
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
}

impl LiveDir {
    fn new(name: Box<str>) -> Self {
        Self { name, ..Default::default() }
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
    /// Partial folder totals of the scan root, for showing results before the scan ends.
    pub live: Arc<LiveDir>,
}

#[derive(Clone, Default)]
pub struct ScanOptions {
    /// Do not descend into directories on other filesystems.
    pub one_file_system: bool,
    /// Absolute directory paths to skip entirely (in addition to pseudo-filesystem mounts).
    pub exclude: Vec<PathBuf>,
}

struct Ctx<'a> {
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
}

/// Mount points of pseudo filesystems (proc, sysfs, ...) from /proc/self/mountinfo.
/// This also catches a host's /proc bind-mounted into a container (e.g. /host/proc).
pub fn pseudo_fs_mounts() -> Vec<PathBuf> {
    fs::read_to_string("/proc/self/mountinfo")
        .map(|s| parse_mountinfo(&s))
        .unwrap_or_default()
}

fn parse_mountinfo(text: &str) -> Vec<PathBuf> {
    text.lines()
        .filter_map(|line| {
            // "<id> <parent> <maj:min> <root> <mountpoint> <opts> [optional...] - <fstype> <source> <superopts>"
            let (left, right) = line.split_once(" - ")?;
            let mount_point = left.split(' ').nth(4)?;
            let fs_type = right.split(' ').next()?;
            PSEUDO_FS.contains(&fs_type).then(|| PathBuf::from(unescape_octal(mount_point)))
        })
        .collect()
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
pub fn scan(root: &Path, opts: &ScanOptions, progress: &Progress) -> std::io::Result<Node> {
    let md = fs::metadata(root)?;
    let ctx = Ctx {
        opts,
        progress,
        root_dev: md.dev(),
        skip: opts.exclude.iter().cloned().chain(pseudo_fs_mounts()).collect(),
        seen_inodes: Mutex::new(HashSet::new()),
    };
    let name: Box<str> = root.to_string_lossy().into();
    if md.is_dir() {
        let live = &*progress.live;
        Ok(scan_dir(&ctx, root, name, mtime_of(&md), 0, &[live]))
    } else {
        let (size, allocated) = ctx.file_sizes(&md);
        Ok(file_node(name, size, allocated, mtime_of(&md)))
    }
}

fn file_node(name: Box<str>, size: u64, allocated: u64, mtime: i64) -> Node {
    Node { name, is_dir: false, size, allocated, files: 0, dirs: 0, mtime, error: false, children: Vec::new() }
}

/// `live` holds the live nodes of the ancestors and, while `depth <= LIVE_DEPTH`, of this folder too
/// (then it is the last element).
fn scan_dir(ctx: &Ctx, path: &Path, name: Box<str>, mtime: i64, depth: usize, live: &[&LiveDir]) -> Node {
    let own_live = (depth <= LIVE_DEPTH).then(|| live[live.len() - 1]);
    let node = scan_dir_inner(ctx, path, name, mtime, depth, live, own_live);
    if let Some(l) = own_live {
        l.done.store(true, Relaxed);
    }
    node
}

fn scan_dir_inner(
    ctx: &Ctx,
    path: &Path,
    name: Box<str>,
    mtime: i64,
    depth: usize,
    live: &[&LiveDir],
    own_live: Option<&LiveDir>,
) -> Node {
    let p = ctx.progress;
    p.dirs.fetch_add(1, Relaxed);
    if let Ok(mut cur) = p.current.try_lock() {
        *cur = path.to_string_lossy().into_owned();
    }
    let mut node = Node { name, is_dir: true, size: 0, allocated: 0, files: 0, dirs: 0, mtime, error: false, children: Vec::new() };
    if p.cancel.load(Relaxed) {
        return node;
    }

    let entries = match fs::read_dir(path) {
        Ok(rd) => rd,
        Err(_) => {
            node.error = true;
            p.errors.fetch_add(1, Relaxed);
            return node;
        }
    };

    let mut subdirs = Vec::new();
    let (mut own_size, mut own_alloc, mut own_files) = (0u64, 0u64, 0u64);
    for entry in entries {
        let Ok(entry) = entry else {
            node.error = true;
            p.errors.fetch_add(1, Relaxed);
            continue;
        };
        // DirEntry::metadata does not follow symlinks.
        let Ok(md) = entry.metadata() else {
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
            node.children.push(file_node(child_name, size, allocated, mtime_of(&md)));
        }
    }

    // Publish this folder's own files to the live totals of every live ancestor.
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

    let sub: Vec<Node> = subdirs
        .into_par_iter()
        .zip(sub_live)
        .map(|((path, name, mtime), sl)| match &sl {
            Some(sl) => {
                let chain: Vec<&LiveDir> = live.iter().copied().chain([&**sl]).collect();
                scan_dir(ctx, &path, name, mtime, depth + 1, &chain)
            }
            None => scan_dir(ctx, &path, name, mtime, depth + 1, live),
        })
        .collect();
    node.children.extend(sub);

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
                let ext = Path::new(&*c.name)
                    .extension()
                    .map(|e| e.to_string_lossy().to_lowercase())
                    .unwrap_or_default();
                let e = map.entry(ext).or_default();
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
}
