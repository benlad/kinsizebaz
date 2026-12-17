//! Scan history: a summary of each finished scan (its largest folders and their sizes), kept on
//! disk next to the settings, to show what changed since an earlier scan and growth over time.
//!
//! Layout: `<dir>/<root key>/<unix time>.json`, one file per scan, one folder per scanned root.

use crate::scanner::Node;
use chrono::{Datelike, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const DEFAULT_FOLDERS: usize = 10_000;
pub const MAX_FOLDERS: usize = 100_000;
/// Changes smaller than this are not listed on their own.
const MIN_CHANGE: u64 = 1 << 20;

/// One scan, reduced to its largest folders.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Snapshot {
    /// Unix time the scan finished.
    pub at: i64,
    /// The scanned folder.
    pub root: String,
    /// Scan options that change the totals (exclusions, one file system), to spot breaks.
    pub opts: String,
    pub size: u64,
    pub files: u64,
    pub dirs: u64,
    /// Every folder at least this big is recorded; smaller ones may be missing. 0: all are.
    pub cut: u64,
    /// `(parent index or -1, name, size, files)`, largest first. A parent always comes before
    /// its subfolders, so the recorded folders form one tree from the root (index 0, named "").
    pub folders: Vec<(i64, String, u64, u64)>,
}

impl Snapshot {
    /// The `limit` largest folders of `tree` (at least the root).
    pub fn from_tree(tree: &Node, root: &str, opts: &str, at: i64, limit: usize) -> Snapshot {
        // Best first: a folder can only be taken after its parent, which is at least as big.
        // `found` holds every candidate seen, with the index of its parent in `folders`; the heap
        // orders them by size, then by when they were found, so the result is stable.
        let mut found: Vec<(&Node, usize)> = Vec::new();
        let mut heap: BinaryHeap<(u64, Reverse<usize>)> = BinaryHeap::new();
        let mut folders = vec![(-1, String::new(), tree.size, tree.files)];
        fn offer<'a>(node: &'a Node, at: usize, found: &mut Vec<(&'a Node, usize)>, heap: &mut BinaryHeap<(u64, Reverse<usize>)>) {
            for c in node.children.iter().filter(|c| c.is_dir) {
                heap.push((c.size, Reverse(found.len())));
                found.push((c, at));
            }
        }
        offer(tree, 0, &mut found, &mut heap);
        while folders.len() < limit.max(1) {
            let Some((_, Reverse(i))) = heap.pop() else { break };
            let (c, parent) = found[i];
            folders.push((parent as i64, c.name.to_string(), c.size, c.files));
            offer(c, folders.len() - 1, &mut found, &mut heap);
        }
        let cut = heap.peek().map_or(0, |h| h.0 + 1);
        Snapshot { at, root: root.to_string(), opts: opts.to_string(), size: tree.size, files: tree.files, dirs: tree.dirs, cut, folders }
    }

    /// Index of the folder at `rel` (`/`-separated, relative to the root).
    fn find(&self, rel: &str) -> Option<usize> {
        let mut cur = 0usize;
        for seg in rel.split('/').filter(|s| !s.is_empty()) {
            cur = self.folders.iter().position(|f| f.0 == cur as i64 && f.1 == seg)?;
        }
        (!self.folders.is_empty()).then_some(cur)
    }

    fn children(&self, i: usize) -> impl Iterator<Item = &(i64, String, u64, u64)> {
        self.folders.iter().filter(move |f| f.0 == i as i64)
    }

    /// The recorded folders as a tree of folders (no files), to compare with another snapshot.
    pub fn to_node(&self) -> Node {
        let mut kids: Vec<Vec<usize>> = vec![Vec::new(); self.folders.len()];
        for (i, f) in self.folders.iter().enumerate() {
            if let Some(p) = usize::try_from(f.0).ok().filter(|&p| p < i) {
                kids[p].push(i);
            }
        }
        fn build(s: &Snapshot, kids: &[Vec<usize>], i: usize) -> Node {
            let (_, name, size, files) = &s.folders[i];
            // Folders are stored largest first, so children come out sorted as in a scan.
            let children: Vec<Node> = kids[i].iter().map(|&k| build(s, kids, k)).collect();
            Node {
                name: name.as_str().into(),
                is_dir: true,
                size: *size,
                allocated: 0,
                files: *files,
                dirs: children.len() as u64,
                mtime: 0,
                used: 0,
                error: false,
                complete: true,
                children,
            }
        }
        if self.folders.is_empty() {
            return Node { name: "".into(), is_dir: true, size: self.size, allocated: 0, files: self.files, dirs: 0, mtime: 0, used: 0, error: false, complete: true, children: vec![] };
        }
        build(self, &kids, 0)
    }
}

/// A snapshot indexed by path, for comparing with a full scan.
pub struct Baseline {
    pub at: i64,
    pub cut: u64,
    pub opts: String,
    /// rel path -> size
    sizes: HashMap<String, u64>,
    /// rel path -> subfolders (name, size)
    kids: HashMap<String, Vec<(String, u64)>>,
}

impl Baseline {
    pub fn new(s: &Snapshot) -> Baseline {
        let mut paths: Vec<String> = Vec::with_capacity(s.folders.len());
        let mut sizes = HashMap::with_capacity(s.folders.len());
        let mut kids: HashMap<String, Vec<(String, u64)>> = HashMap::new();
        for (parent, name, size, _) in &s.folders {
            let path = match usize::try_from(*parent).ok().and_then(|p| paths.get(p)) {
                Some(p) => {
                    kids.entry(p.clone()).or_default().push((name.clone(), *size));
                    join(p, name)
                }
                None => String::new(),
            };
            sizes.insert(path.clone(), *size);
            paths.push(path);
        }
        Baseline { at: s.at, cut: s.cut, opts: s.opts.clone(), sizes, kids }
    }

    pub fn size(&self, rel: &str) -> Option<u64> {
        self.sizes.get(rel).copied()
    }

    /// Change of a folder now `size` big: known, or "new" (it was not recorded and is now at
    /// least as big as the smallest recorded folder), or unknown.
    pub fn change(&self, rel: &str, size: u64) -> Option<(i64, bool)> {
        match self.size(rel) {
            Some(then) => Some((size as i64 - then as i64, false)),
            None if size >= self.cut.max(1) => Some((size as i64, true)),
            None => None,
        }
    }
}

fn join(base: &str, name: &str) -> String {
    if base.is_empty() {
        name.to_string()
    } else {
        format!("{base}/{name}")
    }
}

#[derive(Debug, Serialize, PartialEq)]
pub struct ChangeRow {
    /// Relative to the compared folder; "" is the folder itself.
    pub path: String,
    pub now: Option<u64>,
    pub then: Option<u64>,
    /// The change this row stands for. For a folder that also has subfolders listed (`rest`),
    /// only the part they don't explain.
    pub delta: i64,
    /// "grew", "shrank", "new" (not recorded before) or "gone".
    pub kind: &'static str,
    /// The row is what is left of its folder's change after its listed subfolders.
    pub rest: bool,
}

#[derive(Debug, Serialize)]
pub struct Changes {
    pub then: u64,
    pub now: u64,
    pub delta: i64,
    /// Largest first, at most the requested number.
    pub rows: Vec<ChangeRow>,
    /// The rest of `delta`: small changes not listed.
    pub other: i64,
    /// Smallest change listed on its own.
    pub min_change: u64,
}

/// What changed in `node` (at `rel` in the scan) since `base`, as the deepest folders that explain
/// it: a folder's change is split over its subfolders that changed by at least `min_change`, and
/// what they don't explain stays with the folder. The rows add up to the total change.
pub fn changes(node: &Node, rel: &str, base: &Baseline, limit: usize) -> Option<Changes> {
    changes_over(node, rel, base, limit, base.cut.max(MIN_CHANGE))
}

/// `changes` between two snapshots: `now` (the later one) against `base`. Folders too small to be
/// recorded in either are left out, so only changes of at least both cut-offs are listed; a folder
/// missing from `now` may have shrunk under its cut-off rather than gone.
pub fn changes_between(now: &Snapshot, rel: &str, base: &Baseline, limit: usize) -> Option<Changes> {
    let tree = now.to_node();
    let node = tree.find(rel)?;
    changes_over(node, rel, base, limit, base.cut.max(now.cut).max(MIN_CHANGE))
}

fn changes_over(node: &Node, rel: &str, base: &Baseline, limit: usize, min_change: u64) -> Option<Changes> {
    let then = base.size(rel)?;
    let mut rows = Vec::new();
    walk(node, rel, rel, then, base, min_change, &mut rows);
    rows.sort_by_key(|r| Reverse(r.delta.unsigned_abs()));
    rows.truncate(limit);
    let delta = node.size as i64 - then as i64;
    let other = delta - rows.iter().map(|r| r.delta).sum::<i64>();
    Some(Changes { then, now: node.size, delta, rows, other, min_change })
}

fn walk(n: &Node, rel: &str, top: &str, then: u64, base: &Baseline, min: u64, rows: &mut Vec<ChangeRow>) {
    let short = |p: &str| p[top.len()..].trim_start_matches('/').to_string();
    let mut explained = 0i64;
    let mut listed = false;
    let mut here = HashSet::new();
    for c in n.children.iter().filter(|c| c.is_dir) {
        here.insert(&*c.name);
        let crel = join(rel, &c.name);
        match base.size(&crel) {
            Some(t) => {
                let d = c.size as i64 - t as i64;
                if d.unsigned_abs() >= min {
                    walk(c, &crel, top, t, base, min, rows);
                    explained += d;
                    listed = true;
                }
            }
            // A new folder is listed whole: its insides are all new too.
            None if c.size >= min => {
                rows.push(ChangeRow { path: short(&crel), now: Some(c.size), then: None, delta: c.size as i64, kind: "new", rest: false });
                explained += c.size as i64;
                listed = true;
            }
            None => {}
        }
    }
    for (name, t) in base.kids.get(rel).into_iter().flatten() {
        if *t >= min && !here.contains(name.as_str()) {
            rows.push(ChangeRow { path: short(&join(rel, name)), now: None, then: Some(*t), delta: -(*t as i64), kind: "gone", rest: false });
            explained -= *t as i64;
            listed = true;
        }
    }
    let rest = n.size as i64 - then as i64 - explained;
    if rest.unsigned_abs() >= min {
        let kind = if rest > 0 { "grew" } else { "shrank" };
        rows.push(ChangeRow { path: short(rel), now: Some(n.size), then: Some(then), delta: rest, kind, rest: listed });
    }
}

#[derive(Debug, Serialize)]
pub struct Point {
    pub at: i64,
    /// None: the folder was not recorded in this scan.
    pub size: Option<u64>,
    /// Size of each series' folder; None where it was not recorded (smaller than `cut`).
    pub parts: Vec<Option<u64>>,
    pub cut: u64,
    /// Scan options differ from the previous point's, so totals may jump.
    pub opts_changed: bool,
}

#[derive(Debug, Serialize)]
pub struct Series {
    /// Subfolders shown as their own band, largest (in the latest scan) first.
    pub names: Vec<String>,
    pub points: Vec<Point>,
}

/// Size of `rel` and of its `parts` largest subfolders in each snapshot, oldest first.
pub fn series(snaps: &[Snapshot], rel: &str, parts: usize) -> Series {
    let names: Vec<String> = snaps
        .iter()
        .rev()
        .find_map(|s| s.find(rel).map(|i| (s, i)))
        .map(|(s, i)| s.children(i).take(parts).map(|f| f.1.clone()).collect())
        .unwrap_or_default();
    let mut prev_opts: Option<&str> = None;
    let points = snaps
        .iter()
        .map(|s| {
            let i = s.find(rel);
            let parts = names
                .iter()
                .map(|n| i.and_then(|i| s.children(i).find(|f| &f.1 == n)).map(|f| f.2))
                .collect();
            let opts_changed = prev_opts.is_some_and(|o| o != s.opts);
            prev_opts = Some(&s.opts);
            Point { at: s.at, size: i.map(|i| s.folders[i].2), parts, cut: s.cut, opts_changed }
        })
        .collect();
    Series { names, points }
}

/// Which snapshots (unix times, any order) to keep at `now`: all from the last 2 days, then the
/// newest of each day up to 30 days, of each week up to a year, and of each month after that.
pub fn retain(ats: &[i64], now: i64) -> HashSet<i64> {
    const DAY: i64 = 86_400;
    let mut sorted: Vec<i64> = ats.to_vec();
    sorted.sort_unstable_by_key(|&a| Reverse(a));
    let mut seen = HashSet::new();
    sorted
        .into_iter()
        .filter(|&at| {
            let age = now - at;
            let bucket = if age < 2 * DAY {
                return true;
            } else if age < 30 * DAY {
                (1, at.div_euclid(DAY))
            } else if age < 365 * DAY {
                (2, at.div_euclid(7 * DAY))
            } else {
                let d = Utc.timestamp_opt(at, 0).single().unwrap_or_default();
                (3, i64::from(d.year()) * 12 + i64::from(d.month()))
            };
            seen.insert(bucket)
        })
        .collect()
}

/// What the list of saved scans shows about one snapshot, without its folders.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Record {
    pub at: i64,
    pub size: u64,
    pub files: u64,
    pub dirs: u64,
    pub opts: String,
    pub cut: u64,
    /// Folders recorded.
    pub folders: usize,
    /// Size of its file; 0 when kept in memory.
    pub bytes: u64,
}

impl Record {
    fn of(s: &Snapshot, bytes: u64) -> Record {
        Record { at: s.at, size: s.size, files: s.files, dirs: s.dirs, opts: s.opts.clone(), cut: s.cut, folders: s.folders.len(), bytes }
    }
}

/// A snapshot file read for its `Record`: the folders are counted, not kept.
#[derive(Deserialize)]
struct RecordFile {
    at: i64,
    root: String,
    opts: String,
    size: u64,
    files: u64,
    dirs: u64,
    cut: u64,
    #[serde(deserialize_with = "count_seq")]
    folders: usize,
}

/// Deserialize a sequence as the number of its elements, skipping their contents.
fn count_seq<'de, D: serde::Deserializer<'de>>(d: D) -> Result<usize, D::Error> {
    struct Count;
    impl<'de> serde::de::Visitor<'de> for Count {
        type Value = usize;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            f.write_str("a sequence")
        }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<usize, A::Error> {
            let mut n = 0;
            while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {
                n += 1;
            }
            Ok(n)
        }
    }
    d.deserialize_seq(Count)
}

/// Where snapshots are kept: on disk, or (without a settings folder) in memory for this run.
pub struct History {
    dir: Option<PathBuf>,
    memory: Mutex<Vec<Snapshot>>,
    /// Serializes writes, so pruning never races another write.
    write: Mutex<()>,
}

impl History {
    pub fn new(dir: Option<PathBuf>) -> History {
        History { dir, memory: Mutex::default(), write: Mutex::default() }
    }

    pub fn dir(&self) -> Option<&Path> {
        self.dir.as_deref()
    }

    fn root_dir(&self, root: &str) -> Option<PathBuf> {
        Some(self.dir.as_ref()?.join(root_key(root)))
    }

    /// Save a snapshot and drop the ones `retain` no longer keeps.
    pub fn add(&self, snap: Snapshot) -> std::io::Result<()> {
        let _guard = self.write.lock().unwrap();
        let now = snap.at;
        let Some(dir) = self.root_dir(&snap.root) else {
            let mut mem = self.memory.lock().unwrap();
            mem.retain(|s| s.root != snap.root || s.at != snap.at);
            mem.push(snap.clone());
            let ats: Vec<i64> = mem.iter().filter(|s| s.root == snap.root).map(|s| s.at).collect();
            let keep = retain(&ats, now);
            mem.retain(|s| s.root != snap.root || keep.contains(&s.at));
            mem.sort_by_key(|s| s.at);
            return Ok(());
        };
        std::fs::create_dir_all(&dir)?;
        let file = dir.join(format!("{}.json", snap.at));
        let tmp = dir.join(format!("{}.json.tmp", snap.at));
        std::fs::write(&tmp, serde_json::to_vec(&snap).map_err(std::io::Error::other)?)?;
        std::fs::rename(&tmp, &file)?;
        let ats = self.list(&snap.root);
        let keep = retain(&ats, now);
        for at in ats.into_iter().filter(|a| !keep.contains(a)) {
            let _ = std::fs::remove_file(dir.join(format!("{at}.json")));
        }
        Ok(())
    }

    /// Unix times of the snapshots of `root`, oldest first.
    pub fn list(&self, root: &str) -> Vec<i64> {
        let Some(dir) = self.root_dir(root) else {
            return self.memory.lock().unwrap().iter().filter(|s| s.root == root).map(|s| s.at).collect();
        };
        let mut ats: Vec<i64> = std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter_map(|e| e.file_name().to_str()?.strip_suffix(".json")?.parse().ok())
            .collect();
        ats.sort_unstable();
        ats
    }

    pub fn load(&self, root: &str, at: i64) -> Option<Snapshot> {
        let Some(dir) = self.root_dir(root) else {
            return self.memory.lock().unwrap().iter().find(|s| s.root == root && s.at == at).cloned();
        };
        let text = std::fs::read(dir.join(format!("{at}.json"))).ok()?;
        serde_json::from_slice::<Snapshot>(&text).ok().filter(|s| s.root == root)
    }

    /// Every snapshot of `root`, oldest first.
    pub fn load_all(&self, root: &str) -> Vec<Snapshot> {
        if self.dir.is_none() {
            return self.memory.lock().unwrap().iter().filter(|s| s.root == root).cloned().collect();
        }
        self.list(root).into_iter().filter_map(|at| self.load(root, at)).collect()
    }

    /// The saved scans of `root`, oldest first, without their folders.
    pub fn records(&self, root: &str) -> Vec<Record> {
        let Some(dir) = self.root_dir(root) else {
            return self.memory.lock().unwrap().iter().filter(|s| s.root == root).map(|s| Record::of(s, 0)).collect();
        };
        self.list(root)
            .into_iter()
            .filter_map(|at| {
                let text = std::fs::read(dir.join(format!("{at}.json"))).ok()?;
                let f: RecordFile = serde_json::from_slice(&text).ok().filter(|f: &RecordFile| f.root == root && f.at == at)?;
                Some(Record {
                    at,
                    size: f.size,
                    files: f.files,
                    dirs: f.dirs,
                    opts: f.opts,
                    cut: f.cut,
                    folders: f.folders,
                    bytes: text.len() as u64,
                })
            })
            .collect()
    }

    /// Delete the saved scans of `root` taken at `ats`; returns how many there were.
    pub fn remove(&self, root: &str, ats: &[i64]) -> std::io::Result<usize> {
        let _guard = self.write.lock().unwrap();
        let Some(dir) = self.root_dir(root) else {
            let mut mem = self.memory.lock().unwrap();
            let before = mem.len();
            mem.retain(|s| s.root != root || !ats.contains(&s.at));
            return Ok(before - mem.len());
        };
        let mut n = 0;
        for at in self.list(root).into_iter().filter(|a| ats.contains(a)) {
            std::fs::remove_file(dir.join(format!("{at}.json")))?;
            n += 1;
        }
        Ok(n)
    }

    /// Bytes used on disk by the snapshots of `root`.
    pub fn bytes(&self, root: &str) -> u64 {
        let Some(dir) = self.root_dir(root) else { return 0 };
        std::fs::read_dir(dir).into_iter().flatten().flatten().filter_map(|e| e.metadata().ok()).map(|m| m.len()).sum()
    }
}

/// A folder name for `root`: readable, and unique thanks to a hash of the full path.
fn root_key(root: &str) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325; // FNV-1a
    for b in root.bytes() {
        h = (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3);
    }
    let readable: String = root
        .split('/')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' { c } else { '_' })
        .take(48)
        .collect();
    format!("{}-{:08x}", if readable.is_empty() { "root" } else { &readable }, h as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir(name: &str, kids: Vec<Node>, own: u64) -> Node {
        let size = own + kids.iter().map(|k| k.size).sum::<u64>();
        let mut kids = kids;
        kids.sort_by_key(|k| Reverse(k.size));
        Node { name: name.into(), is_dir: true, size, allocated: size, files: 1, dirs: 0, mtime: 0, used: 0, error: false, complete: true, children: kids }
    }

    const MB: u64 = 1 << 20;

    fn sample(drone: bool, photos: u64, old: bool) -> Node {
        let mut media = vec![dir("photos", vec![dir("2025", vec![], 50 * MB), dir("2026", vec![], photos)], 0)];
        let mut videos = vec![dir("2021", vec![], 600 * MB)];
        if drone {
            videos.push(dir("drone", vec![dir("raw", vec![], 300 * MB)], 700 * MB));
        }
        media.push(dir("videos", videos, 0));
        let mut top = vec![dir("media", media, 0), dir("tiny", vec![], 1000)];
        if old {
            top.push(dir("old", vec![], 40 * MB));
        }
        dir("", top, 2 * MB)
    }

    #[test]
    fn snapshot_keeps_largest_connected() {
        let t = sample(true, 80 * MB, true);
        let s = Snapshot::from_tree(&t, "/x", "", 1, 4);
        let names: Vec<&str> = s.folders.iter().map(|f| f.1.as_str()).collect();
        assert_eq!(names, ["", "media", "videos", "drone"]);
        for (i, f) in s.folders.iter().enumerate().skip(1) {
            assert!((f.0 as usize) < i, "parent before child");
        }
        assert_eq!(s.cut, 600 * MB + 1, "2021 is the largest left out");
        let all = Snapshot::from_tree(&t, "/x", "", 1, 1000);
        assert_eq!(all.cut, 0);
        assert_eq!(all.folders.len(), 11);
        assert_eq!(all.find("media/photos/2026").map(|i| all.folders[i].2), Some(80 * MB));
        assert_eq!(all.find("media/nope"), None);
    }

    #[test]
    fn changes_explained_by_deepest_folders() {
        let before = Snapshot::from_tree(&sample(false, 80 * MB, true), "/x", "", 1, 1000);
        let base = Baseline::new(&before);
        let now = sample(true, 300 * MB, false);
        let c = changes(&now, "", &base, 100).unwrap();
        let rows: Vec<(&str, i64, &str)> = c.rows.iter().map(|r| (r.path.as_str(), r.delta, r.kind)).collect();
        assert_eq!(rows, [
            ("media/videos/drone", (1000 * MB) as i64, "new"),
            ("media/photos/2026", (220 * MB) as i64, "grew"),
            ("old", -((40 * MB) as i64), "gone"),
        ]);
        assert_eq!(c.delta, rows.iter().map(|r| r.1).sum::<i64>() + c.other);
        assert_eq!(c.other, 0);
        // From inside a folder, paths are relative to it.
        let media = now.find("media").unwrap();
        let c = changes(media, "media", &base, 100).unwrap();
        assert_eq!(c.rows[0].path, "videos/drone");
        // A folder's own growth next to a listed subfolder is its "rest".
        let mut more = sample(true, 300 * MB, false);
        more.children.iter_mut().find(|c| &*c.name == "media").unwrap().size += 5 * MB;
        more.size += 5 * MB;
        let c = changes(&more, "", &base, 100).unwrap();
        let rest = c.rows.iter().find(|r| r.path == "media").unwrap();
        assert!(rest.rest && rest.delta == (5 * MB) as i64);
    }

    #[test]
    fn changes_between_snapshots_match_changes_against_the_scan() {
        let old = Snapshot::from_tree(&sample(false, 80 * MB, true), "/srv", "", 1, 1000);
        let new_tree = sample(true, 120 * MB, false);
        let new = Snapshot::from_tree(&new_tree, "/srv", "", 2, 1000);
        let base = Baseline::new(&old);
        let from_scan = changes(&new_tree, "", &base, 50).unwrap();
        let from_saved = changes_between(&new, "", &base, 50).unwrap();
        assert_eq!((from_saved.then, from_saved.now, from_saved.delta), (from_scan.then, from_scan.now, from_scan.delta));
        assert_eq!(from_saved.rows, from_scan.rows);
        assert_eq!(new.to_node().find("").unwrap().size, new_tree.size);
    }

    #[test]
    fn change_of_unrecorded_folder() {
        let before = Snapshot::from_tree(&sample(false, 80 * MB, true), "/x", "", 1, 3);
        let base = Baseline::new(&before);
        assert!(base.cut > 0);
        assert_eq!(base.change("media", before.folders[1].2 + 7), Some((7, false)));
        assert_eq!(base.change("media/new", base.cut), Some((base.cut as i64, true)));
        assert_eq!(base.change("media/new", base.cut - 1), None);
    }

    #[test]
    fn series_over_snapshots() {
        let a = Snapshot::from_tree(&sample(false, 80 * MB, true), "/x", "", 10, 1000);
        let b = Snapshot::from_tree(&sample(true, 300 * MB, false), "/x", "x", 20, 1000);
        let s = series(&[a, b], "media", 1);
        assert_eq!(s.names, ["videos"]);
        assert_eq!(s.points.len(), 2);
        assert_eq!(s.points[0].parts, [Some(600 * MB)]);
        assert_eq!(s.points[1].parts, [Some(1600 * MB)]);
        assert_eq!(s.points[1].size, Some(1950 * MB));
        assert!(!s.points[0].opts_changed && s.points[1].opts_changed);
        assert_eq!(series(&[], "media", 3).points.len(), 0);
    }

    #[test]
    fn retention() {
        const H: i64 = 3600;
        const D: i64 = 86_400;
        let now = 400 * 7 * D;
        // Hourly scans for two years.
        let ats: Vec<i64> = (0..2 * 365 * 24).map(|h| now - h * H).collect();
        let keep = retain(&ats, now);
        // 48 hourly + ~29 daily + ~50 weekly + ~13 monthly, give or take partial buckets at the edges.
        assert!(keep.len() <= 145, "{}", keep.len());
        assert!((0..48).all(|h| keep.contains(&(now - h * H))), "all from the last two days");
        assert!(keep.contains(&now));
        // Keeping is stable: what was kept stays kept a day later, until it moves to a coarser tier.
        let later = retain(&keep.iter().copied().collect::<Vec<_>>(), now + D);
        assert!(later.len() <= keep.len());
    }

    #[test]
    fn store_on_disk_and_in_memory() {
        let tmp = std::env::temp_dir().join(format!("ksb-history-{}", std::process::id()));
        for h in [History::new(Some(tmp.clone())), History::new(None)] {
            let a = Snapshot::from_tree(&sample(false, 80 * MB, true), "/srv/data", "", 1_000_000, 1000);
            let b = Snapshot::from_tree(&sample(true, 80 * MB, true), "/srv/data", "", 1_000_100, 1000);
            h.add(b.clone()).unwrap();
            h.add(a.clone()).unwrap();
            assert_eq!(h.list("/srv/data"), [1_000_000, 1_000_100]);
            assert_eq!(h.load("/srv/data", 1_000_100), Some(b.clone()));
            assert_eq!(h.load_all("/srv/data")[0], a);
            assert!(h.list("/srv").is_empty());
            let recs = h.records("/srv/data");
            assert_eq!(recs.iter().map(|r| r.at).collect::<Vec<_>>(), [1_000_000, 1_000_100]);
            assert_eq!((recs[1].size, recs[1].files, recs[1].folders), (b.size, b.files, b.folders.len()));
            assert_eq!(recs[1].bytes > 0, h.dir().is_some());
            assert_eq!(h.remove("/srv/data", &[1_000_000, 42]).unwrap(), 1);
            assert_eq!(h.list("/srv/data"), [1_000_100]);
            assert_eq!(h.remove("/srv", &[1_000_100]).unwrap(), 0, "other folders' scans are not touched");
            h.add(a.clone()).unwrap();
        }
        assert!(tmp.join(root_key("/srv/data")).is_dir());
        std::fs::remove_dir_all(&tmp).unwrap();
        assert_ne!(root_key("/a/b"), root_key("/a_b"));
        assert!(root_key("/").starts_with("root-"));
    }
}
