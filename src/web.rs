//! HTTP API and embedded web UI.

use crate::history::{self, Baseline, History, Snapshot};
use crate::scanner::{self, LiveDir, Node, Progress};
use crate::schedule::{self, Marked, Schedule, Settings};
use crate::Args;
use axum::{
    extract::{Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering::Relaxed;
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy, PartialEq)]
enum ScanState {
    Idle,
    Running,
    Done,
    Cancelled,
    Failed,
}

impl ScanState {
    fn as_str(self) -> &'static str {
        match self {
            ScanState::Idle => "idle",
            ScanState::Running => "running",
            ScanState::Done => "done",
            ScanState::Cancelled => "cancelled",
            ScanState::Failed => "failed",
        }
    }
}

struct ScanSlot {
    id: u64,
    state: ScanState,
    root: Option<String>,
    error: Option<String>,
    progress: Arc<Progress>,
    started: Instant,
    elapsed: Duration,
    tree: Option<Arc<Node>>,
    /// When `tree` was produced (the end of the scan that made it).
    tree_at: Option<SystemTime>,
    /// The folder `tree` is a scan of.
    tree_root: Option<String>,
    /// When the last scan ended, however it ended.
    last_finished: Option<SystemTime>,
    /// The current (or last) scan was started by the schedule. Either way the previous results stay
    /// available while a scan runs; a scheduled rescan shows only them, a manual scan shows live
    /// totals where it can and the previous results elsewhere.
    scheduled: bool,
}

pub struct AppState {
    args: Args,
    slot: RwLock<ScanSlot>,
    next_rescan: Mutex<Option<SystemTime>>,
    /// Woken when a scan starts or ends or the schedule changes, so the scheduler recomputes at once.
    pub wake: tokio::sync::Notify,
    rescan: RwLock<RescanCfg>,
    /// The schedule comes from `--rescan` and cannot be changed from the UI.
    rescan_locked: bool,
    /// Where UI settings are saved; none if there is no config folder.
    settings_path: Option<PathBuf>,
    /// The settings file's contents (with `--rescan`, the schedule in effect differs from these).
    settings: Mutex<Settings>,
    /// Differs between server runs, so pages can tell that the server restarted.
    instance: u64,
    /// Summaries of earlier scans.
    history: History,
    /// The summary last compared with: (root, unix time, index).
    baseline: Mutex<Option<(String, i64, Arc<Baseline>)>>,
}

#[derive(Clone, Default)]
struct RescanCfg {
    schedule: Option<Schedule>,
    /// Folder to rescan; none means the last scanned folder.
    path: Option<PathBuf>,
}

/// What the scheduler needs to know.
pub struct RescanInfo {
    /// The folder a rescan would scan.
    pub target: Option<PathBuf>,
    pub running: bool,
    pub last_finished: Option<SystemTime>,
}

impl AppState {
    pub fn new(args: Args, settings_path: Option<PathBuf>, settings: &Settings) -> Self {
        let rescan_locked = args.rescan.is_some();
        let rescan = if rescan_locked {
            RescanCfg { schedule: args.rescan, path: None }
        } else {
            RescanCfg { schedule: settings.schedule(), path: settings.rescan_path.clone() }
        };
        // History lives next to the settings file; without one, in memory for this run only.
        let history = History::new(settings_path.as_ref().and_then(|p| p.parent()).map(|d| d.join("history")));
        Self {
            args,
            history,
            baseline: Mutex::new(None),
            rescan: RwLock::new(rescan),
            rescan_locked,
            settings_path,
            settings: Mutex::new(settings.clone()),
            instance: SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_nanos() as u64),
            slot: RwLock::new(ScanSlot {
                id: 0,
                state: ScanState::Idle,
                root: None,
                error: None,
                progress: Arc::default(),
                started: Instant::now(),
                elapsed: Duration::ZERO,
                tree: None,
                tree_at: None,
                tree_root: None,
                last_finished: None,
                scheduled: false,
            }),
            next_rescan: Mutex::new(None),
            wake: tokio::sync::Notify::new(),
        }
    }

    pub fn rescan_info(&self) -> RescanInfo {
        let s = self.slot.read().unwrap();
        let target = self
            .rescan
            .read()
            .unwrap()
            .path
            .clone()
            .or_else(|| s.root.as_ref().map(PathBuf::from))
            .or_else(|| self.settings.lock().unwrap().last_scanned.clone());
        RescanInfo { target, running: s.state == ScanState::Running, last_finished: s.last_finished }
    }

    pub fn schedule(&self) -> Option<Schedule> {
        self.rescan.read().unwrap().schedule
    }

    /// The folder to scan when the server starts: with a schedule from the settings file and
    /// "scan at startup" on, the schedule's folder or else the last scanned one.
    pub fn startup_scan_path(&self) -> Option<PathBuf> {
        if self.rescan_locked || self.schedule().is_none() {
            return None;
        }
        // One lock at a time (rescan_info takes them in the other order).
        let (on, last) = {
            let settings = self.settings.lock().unwrap();
            (settings.scan_at_startup, settings.last_scanned.clone())
        };
        let path = self.rescan.read().unwrap().path.clone();
        on.then(|| path.or(last)).flatten()
    }

    /// Change the settings and save them; on a save error nothing changes.
    fn update_settings(&self, change: impl FnOnce(&mut Settings)) -> Result<(), String> {
        let mut current = self.settings.lock().unwrap();
        let mut next = current.clone();
        change(&mut next);
        if next == *current {
            return Ok(());
        }
        if let Some(file) = &self.settings_path {
            next.save(file).map_err(|e| format!("Could not save {}: {e}", file.display()))?;
        }
        *current = next;
        Ok(())
    }

    /// The title set with `--title`, which overrides the one set in the UI.
    fn locked_title(&self) -> Option<&str> {
        self.args.title.as_deref().map(str::trim).filter(|t| !t.is_empty())
    }

    /// The browser window title; none means the default.
    fn title(&self) -> Option<String> {
        self.locked_title().map(str::to_string).or_else(|| self.settings.lock().unwrap().title.clone())
    }

    /// Scan threads from the UI's setting, unless `--scan-threads` overrides it; none: the default.
    fn scan_threads(&self) -> Option<scanner::Threads> {
        self.args.scan_threads.or_else(|| {
            self.settings.lock().unwrap().scan_threads.as_deref().and_then(|t| scanner::Threads::parse(t).ok())
        })
    }

    /// How many folders each history summary keeps; 0: history is off.
    fn history_folders(&self) -> usize {
        self.settings.lock().unwrap().history_folders.unwrap_or(history::DEFAULT_FOLDERS)
    }

    /// Scan options that change totals, recorded with each summary to spot breaks in history.
    fn options_key(&self) -> String {
        let o = self.args.scan_options();
        let mut ex: Vec<String> = o.exclude.iter().map(|p| p.display().to_string()).collect();
        ex.sort();
        format!("one_file_system={} exclude=[{}]", o.one_file_system, ex.join(","))
    }

    /// Save a summary of a finished scan in the history.
    fn record_history(&self, tree: &Node, root: &str, at: SystemTime) {
        let limit = self.history_folders();
        if limit == 0 {
            return;
        }
        let snap = Snapshot::from_tree(tree, root, &self.options_key(), unix(at) as i64, limit);
        if let Err(e) = self.history.add(snap) {
            eprintln!("Could not save scan history: {e}");
        }
    }

    /// The folder whose saved history the History tab, its list of saved scans and the history
    /// settings are about: while a scan runs, the folder being scanned (its history is on disk, so
    /// it can be shown before the scan has results); otherwise the folder of the results.
    /// With no results at all (after a restart, say), the last scanned folder, whose history is
    /// still on disk.
    fn history_root(&self) -> Option<String> {
        let s = self.slot.read().unwrap();
        if s.state == ScanState::Running {
            return s.root.clone();
        }
        s.tree_root.clone().or_else(|| self.settings.lock().unwrap().last_scanned.as_ref().map(|p| p.display().to_string()))
    }

    /// The summary to compare the current results with: the one taken at `since`, or else the
    /// newest one from before the current results. Indexed once and cached.
    fn baseline(&self, since: Option<i64>) -> Option<(Arc<Node>, Arc<Baseline>)> {
        let (tree, root, at) = {
            let s = self.slot.read().unwrap();
            (s.tree.clone()?, s.tree_root.clone()?, unix(s.tree_at?) as i64)
        };
        let ats = self.history.list(&root);
        let pick = since
            .filter(|t| *t != at && ats.contains(t))
            .or_else(|| ats.iter().rev().find(|t| **t < at).copied())?;
        let mut cache = self.baseline.lock().unwrap();
        if let Some((r, t, b)) = &*cache {
            if *r == root && *t == pick {
                return Some((tree, b.clone()));
            }
        }
        let b = Arc::new(Baseline::new(&self.history.load(&root, pick)?));
        *cache = Some((root, pick, b.clone()));
        Some((tree, b))
    }

    pub fn set_next_rescan(&self, t: Option<SystemTime>) {
        *self.next_rescan.lock().unwrap() = t;
    }

    pub fn cancel_scan(&self) {
        self.slot.read().unwrap().progress.cancel.store(true, Relaxed);
    }

    fn is_allowed(&self, path: &Path) -> bool {
        if self.args.roots.is_empty() {
            return true;
        }
        let Ok(path) = path.canonicalize() else { return false };
        self.args
            .roots
            .iter()
            .any(|r| r.canonicalize().is_ok_and(|r| path.starts_with(r)))
    }

    /// Where the host's `/` is mounted (`--host-root`), if anywhere but `/`.
    fn host_root(&self) -> Option<&Path> {
        self.args.host_root.as_deref().filter(|h| h.is_absolute() && h.parent().is_some())
    }

    /// A path as the user knows it: on the host, with `--host-root` taken off.
    pub fn show(&self, p: impl AsRef<Path>) -> String {
        show_on_host(self.host_root(), p.as_ref())
    }

    /// A path the user gave (on the host) as this process sees it, under `--host-root`.
    pub fn take(&self, s: &str) -> PathBuf {
        take_from_host(self.host_root(), s)
    }

    fn suggested_roots(&self) -> Vec<String> {
        if !self.args.roots.is_empty() {
            return self.args.roots.iter().map(|p| self.show(p)).collect();
        }
        let mut v = vec!["/".to_string()];
        if let Some(home) = std::env::var_os("HOME") {
            v.push(PathBuf::from(home).display().to_string());
        }
        for dir in ["/home", "/var", "/srv", "/opt", "/mnt", "/media"] {
            if Path::new(dir).is_dir() && !v.iter().any(|x| x == dir) {
                v.push(dir.to_string());
            }
        }
        v
    }
}

type Shared = Arc<AppState>;

/// `p` with the host's mount point `host` taken off: /host/media -> /media, /host -> /.
fn show_on_host(host: Option<&Path>, p: &Path) -> String {
    match host.and_then(|h| p.strip_prefix(h).ok()) {
        Some(rest) => Path::new("/").join(rest).display().to_string(),
        None => p.display().to_string(),
    }
}

/// A host path under the mount point `host`: /media -> /host/media, / -> /host. Relative paths are
/// left alone (and refused later).
fn take_from_host(host: Option<&Path>, s: &str) -> PathBuf {
    let p = PathBuf::from(s.trim());
    match (host, p.strip_prefix("/")) {
        (Some(h), Ok(rest)) if rest.as_os_str().is_empty() => h.to_path_buf(),
        (Some(h), Ok(rest)) => h.join(rest),
        _ => p,
    }
}

pub struct ApiError(pub StatusCode, pub String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

fn not_found(msg: &str) -> ApiError {
    ApiError(StatusCode::NOT_FOUND, msg.to_string())
}

pub fn router(state: Shared) -> Router {
    Router::new()
        .route("/", get(|h: HeaderMap| async move { asset(&h, "text/html; charset=utf-8", include_str!("../web/index.html")) }))
        .route("/app.js", get(|h: HeaderMap| async move { asset(&h, JS, include_str!("../web/app.js")) }))
        .route("/city.js", get(|h: HeaderMap| async move { asset(&h, JS, include_str!("../web/city.js")) }))
        .route("/vendor/three.min.js", get(|h: HeaderMap| async move { asset(&h, JS, include_str!("../web/vendor/three.min.js")) }))
        .route("/style.css", get(|h: HeaderMap| async move { asset(&h, "text/css; charset=utf-8", include_str!("../web/style.css")) }))
        .route("/favicon.svg", get(|h: HeaderMap| async move { asset(&h, "image/svg+xml", include_str!("../web/favicon.svg")) }))
        .route("/api/config", get(config))
        .route("/api/status", get(status))
        .route("/api/scan", post(start_scan))
        .route("/api/scan/cancel", post(cancel_scan))
        .route("/api/live", get(live))
        .route("/api/live/strata", get(live_strata))
        .route("/api/live/scatter", get(live_scatter))
        .route("/api/live/top", get(live_top))
        .route("/api/live/extensions", get(live_extensions))
        .route("/api/schedule", get(get_schedule).put(put_schedule))
        .route("/api/rescan", post(rescan_now))
        .route("/api/browse", get(browse))
        .route("/api/node", get(node))
        .route("/api/top", get(top))
        .route("/api/strata", get(strata))
        .route("/api/scatter", get(scatter))
        .route("/api/extensions", get(extensions))
        .route("/api/history", get(history_series))
        .route("/api/history/scans", get(history_scans))
        .route("/api/title", axum::routing::put(put_title))
        .route("/api/scan-threads", axum::routing::put(put_scan_threads))
        .route("/api/marked", get(get_marked).post(add_marked).delete(remove_marked))
        .route("/api/history/settings", axum::routing::put(put_history_settings))
        .route("/api/disk", get(disk))
        .route("/api/history/records", get(history_records).delete(delete_history_records))
        .route("/api/changes", get(changes))
        .with_state(state)
}

const JS: &str = "text/javascript; charset=utf-8";

/// A file built into the binary. Browsers check it each time (no-cache), and an ETag lets them
/// keep their copy while it is unchanged: Three.js alone is over 500 KB.
fn asset(req: &HeaderMap, content_type: &'static str, body: &'static str) -> Response {
    let etag = asset_etag(body);
    let fresh = req
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(',').any(|t| t.trim().trim_start_matches("W/") == etag));
    let headers = [(header::CACHE_CONTROL, "no-cache".to_string()), (header::ETAG, etag)];
    if fresh {
        return (StatusCode::NOT_MODIFIED, headers).into_response();
    }
    (headers, [(header::CONTENT_TYPE, content_type)], body).into_response()
}

/// A quoted tag that changes with the file's contents (FNV-1a).
fn asset_etag(body: &str) -> String {
    let hash = body.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x100_0000_01b3));
    format!("\"{hash:016x}\"")
}

async fn config(State(st): State<Shared>) -> Json<serde_json::Value> {
    Json(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "roots": st.suggested_roots(),
        "restricted": !st.args.roots.is_empty(),
        "last_scanned": st.settings.lock().unwrap().last_scanned.as_ref().map(|p| st.show(p)),
        "title": st.title(),
        "title_locked": st.locked_title().is_some(),
        "scan_threads": st.scan_threads().map(|t| t.to_string()),
        "scan_threads_locked": st.args.scan_threads.is_some(),
        "scan_threads_count": st.scan_threads().map_or_else(scanner::default_threads, scanner::Threads::count),
        "scan_threads_default": scanner::default_threads(),
        "cores": scanner::cores(),
        "settings_path": st.settings_path.as_ref().map(|p| p.display().to_string()),
    }))
}

#[derive(Deserialize)]
struct TitleIn {
    /// Empty or missing: the default title.
    title: Option<String>,
}

/// The longest window title, in characters.
const MAX_TITLE: usize = 100;

async fn put_title(State(st): State<Shared>, Json(req): Json<TitleIn>) -> Result<Json<serde_json::Value>, ApiError> {
    if st.locked_title().is_some() {
        return Err(ApiError(StatusCode::CONFLICT, "The title is set with KSB_TITLE or --title when the server starts".into()));
    }
    let title = req.title.map(|t| t.trim().to_string()).filter(|t| !t.is_empty());
    if title.as_ref().is_some_and(|t| t.chars().count() > MAX_TITLE) {
        return Err(ApiError(StatusCode::BAD_REQUEST, format!("Keep the title to {MAX_TITLE} characters")));
    }
    st.update_settings(|s| s.title = title).map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    Ok(config(State(st)).await)
}

#[derive(Deserialize)]
struct ThreadsIn {
    /// Empty or missing: the default.
    threads: Option<String>,
}

/// Set the scan threads (used from the next scan): a number, or so many per core (4x).
async fn put_scan_threads(State(st): State<Shared>, Json(req): Json<ThreadsIn>) -> Result<Json<serde_json::Value>, ApiError> {
    if st.args.scan_threads.is_some() {
        return Err(ApiError(StatusCode::CONFLICT, "The scan threads are set with KSB_SCAN_THREADS or --scan-threads when the server starts".into()));
    }
    let threads = match req.threads.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) => Some(scanner::Threads::parse(t).map_err(|e| ApiError(StatusCode::BAD_REQUEST, e))?.to_string()),
        None => None,
    };
    st.update_settings(|s| s.scan_threads = threads).map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    Ok(config(State(st)).await)
}

// ---------- marked files and folders ----------

/// The most files and folders that can be marked.
const MAX_MARKED: usize = 10_000;

#[derive(Serialize)]
struct MarkedOut {
    path: String,
    dir: bool,
    /// Now, if it is in the current results (`here`); else when it was marked.
    size: u64,
    files: u64,
    /// Now, if it is in the current results.
    alloc: Option<u64>,
    mtime: Option<i64>,
    added: i64,
    /// In the current results.
    here: bool,
    /// Where it is in the current results (from their folder), if it is.
    rel: Option<String>,
}

/// `path` (as the user knows it) relative to `root` (likewise), if it is inside it or is it.
fn rel_in(root: &str, path: &str) -> Option<String> {
    let root = root.trim_end_matches('/');
    let path = path.trim_end_matches('/');
    if path == root {
        return Some(String::new());
    }
    let rest = path.strip_prefix(root)?.strip_prefix('/')?;
    (!rest.is_empty()).then(|| rest.to_string())
}

/// The marked files and folders, with their sizes now where the current results have them.
fn marked_out(st: &AppState) -> serde_json::Value {
    let (tree, root) = {
        let s = st.slot.read().unwrap();
        (s.tree.clone(), s.tree_root.as_ref().map(|r| st.show(r)))
    };
    let marked = st.settings.lock().unwrap().marked.clone();
    let items: Vec<MarkedOut> = marked
        .into_iter()
        .map(|m| {
            let rel = root.as_deref().and_then(|r| rel_in(r, &m.path));
            let now = tree.as_ref().zip(rel.as_deref()).and_then(|(t, r)| t.find(r)).filter(|n| n.is_dir == m.dir);
            MarkedOut {
                size: now.map_or(m.size, |n| n.size),
                files: now.map_or(m.files, |n| if n.is_dir { n.files } else { 1 }),
                alloc: now.map(|n| n.allocated),
                mtime: now.map(|n| n.mtime),
                here: now.is_some(),
                rel: now.and(rel),
                path: m.path,
                dir: m.dir,
                added: m.added,
            }
        })
        .collect();
    json!({ "items": items, "root": root })
}

async fn get_marked(State(st): State<Shared>) -> Json<serde_json::Value> {
    Json(marked_out(&st))
}

#[derive(Deserialize)]
struct MarkIn {
    /// The full path, as the user knows it.
    path: String,
    dir: bool,
    /// As the page knows them, for what the current results do not have (a scan in progress).
    #[serde(default)]
    size: u64,
    #[serde(default)]
    files: u64,
}

/// Mark a file or folder (again: nothing changes).
async fn add_marked(State(st): State<Shared>, Json(req): Json<MarkIn>) -> Result<Json<serde_json::Value>, ApiError> {
    let path = req.path.trim();
    let path = if path.len() > 1 { path.trim_end_matches('/') } else { path };
    if !path.starts_with('/') || path.split('/').any(|seg| seg == ".." || seg == ".") {
        return Err(ApiError(StatusCode::BAD_REQUEST, "Give the full path of a file or folder".into()));
    }
    if path == "/" {
        return Err(ApiError(StatusCode::BAD_REQUEST, "The whole file system cannot be marked".into()));
    }
    let (tree, root) = {
        let s = st.slot.read().unwrap();
        (s.tree.clone(), s.tree_root.as_ref().map(|r| st.show(r)))
    };
    let found = tree.as_ref().zip(root.as_deref().and_then(|r| rel_in(r, path))).and_then(|(t, r)| t.find(&r).map(|n| (n.size, n.files, n.is_dir)));
    let (size, files) = match found {
        Some((size, files, dir)) if dir == req.dir => (size, if dir { files } else { 1 }),
        _ => (req.size, if req.dir { req.files } else { 1 }),
    };
    let added = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
    let mut full = false;
    st.update_settings(|s| {
        if s.marked.iter().any(|m| m.path == path) {
            return;
        }
        if s.marked.len() >= MAX_MARKED {
            full = true;
            return;
        }
        s.marked.push(Marked { path: path.to_string(), dir: req.dir, size, files, added });
    })
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    if full {
        return Err(ApiError(StatusCode::BAD_REQUEST, format!("At most {MAX_MARKED} files and folders can be marked")));
    }
    Ok(Json(marked_out(&st)))
}

#[derive(Deserialize)]
struct UnmarkIn {
    #[serde(default)]
    paths: Vec<String>,
    /// Unmark everything.
    #[serde(default)]
    all: bool,
}

async fn remove_marked(State(st): State<Shared>, Json(req): Json<UnmarkIn>) -> Result<Json<serde_json::Value>, ApiError> {
    st.update_settings(|s| {
        if req.all {
            s.marked.clear();
        } else {
            s.marked.retain(|m| !req.paths.contains(&m.path));
        }
    })
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    Ok(Json(marked_out(&st)))
}

#[derive(Serialize)]
struct StatusOut {
    /// Changes when the server restarts.
    instance: u64,
    id: u64,
    state: &'static str,
    root: Option<String>,
    error: Option<String>,
    files: u64,
    dirs: u64,
    bytes: u64,
    errors: u64,
    elapsed_ms: u64,
    current: String,
    /// Results can be browsed (while a scan runs, these are the previous ones).
    has_results: bool,
    /// Unix time the results were produced.
    results_at: Option<u64>,
    /// The folder the results are a scan of (while a scan runs, it can differ from `root`).
    results_root: Option<String>,
    /// The current (or last) scan was a scheduled rescan.
    scheduled: bool,
    /// The rescan schedule, e.g. "daily at 03:00".
    rescan: Option<String>,
    /// Unix time of the next scheduled rescan.
    next_rescan: Option<u64>,
    /// The folder the next rescan would scan.
    rescan_target: Option<String>,
    /// Server clock (unix ms), so pages can count down correctly even if their clock differs.
    now_ms: u64,
}

fn unix(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

async fn status(State(st): State<Shared>) -> Json<StatusOut> {
    let s = st.slot.read().unwrap();
    let p = &s.progress;
    let running = s.state == ScanState::Running;
    Json(StatusOut {
        instance: st.instance,
        id: s.id,
        state: s.state.as_str(),
        root: s.root.as_ref().map(|r| st.show(r)),
        error: s.error.clone(),
        files: p.files.load(Relaxed),
        dirs: p.dirs.load(Relaxed),
        bytes: p.bytes.load(Relaxed),
        errors: p.errors.load(Relaxed),
        elapsed_ms: if running { s.started.elapsed() } else { s.elapsed }.as_millis() as u64,
        current: if running { p.current.lock().map(|c| st.show(&*c)).unwrap_or_default() } else { String::new() },
        has_results: s.tree.is_some(),
        results_at: s.tree_at.map(unix),
        results_root: s.tree_root.as_ref().map(|r| st.show(r)),
        scheduled: s.scheduled,
        rescan: st.schedule().map(|r| r.to_string()),
        next_rescan: st.next_rescan.lock().unwrap().map(unix),
        rescan_target: if st.schedule().is_some() {
            st.rescan.read().unwrap().path.clone().or_else(|| s.root.as_ref().map(PathBuf::from)).map(|p| st.show(p))
        } else {
            None
        },
        now_ms: SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64),
    })
}

#[derive(Deserialize)]
struct ScanReq {
    path: String,
    /// When `path` contains the current scan's folder: carry on from that scan (stopping it if it
    /// is running) and reuse what it finished, instead of starting from nothing.
    #[serde(default)]
    reuse: bool,
}

async fn start_scan(State(st): State<Shared>, Json(req): Json<ScanReq>) -> Result<Json<serde_json::Value>, ApiError> {
    let path = st.take(&req.path);
    // Check first, so a running scan is not stopped for a folder that cannot be scanned.
    check_scan_path(&st, &path)?;
    let reuse = if req.reuse { take_for_reuse(&st, &path).await } else { None };
    let id = begin_scan_reusing(&st, path, false, reuse)?;
    Ok(Json(json!({ "id": id })))
}

/// The current scan's folder and result, if `path` strictly contains that folder. A running scan
/// is stopped first, and its partial result used.
async fn take_for_reuse(st: &Shared, path: &Path) -> Option<(PathBuf, Arc<Node>)> {
    let root = PathBuf::from(st.slot.read().unwrap().root.clone()?);
    if root == path || !root.starts_with(path) {
        return None;
    }
    let was_running = st.slot.read().unwrap().state == ScanState::Running;
    if was_running {
        st.cancel_scan();
        // Every folder checks for cancellation before reading, so this is quick.
        let deadline = Instant::now() + Duration::from_secs(60);
        while st.slot.read().unwrap().state == ScanState::Running && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }
    let s = st.slot.read().unwrap();
    // The results must be of `root` (not previous results of another folder).
    let of_root = |r: &Option<String>| r.as_deref().map(PathBuf::from).as_deref() == Some(&*root);
    if s.state == ScanState::Running || !of_root(&s.root) || !of_root(&s.tree_root) {
        return None;
    }
    s.tree.clone().map(|t| (root, t))
}

/// Validate `path` and start scanning it in the background, replacing any previous scan.
/// With `keep_previous` (scheduled rescans), the previous results stay available until the new
/// scan has finished, and are kept if it is cancelled or fails.
pub fn begin_scan(st: &Shared, path: PathBuf, keep_previous: bool) -> Result<u64, ApiError> {
    begin_scan_reusing(st, path, keep_previous, None)
}

/// `begin_scan`, reusing the complete parts of `reuse` (an earlier root folder inside `path`, and its result).
fn begin_scan_reusing(st: &Shared, path: PathBuf, keep_previous: bool, reuse: Option<(PathBuf, Arc<Node>)>) -> Result<u64, ApiError> {
    check_scan_path(st, &path)?;
    start_scan_task(st, path, keep_previous, reuse)
}

fn check_scan_path(st: &AppState, path: &Path) -> Result<(), ApiError> {
    if path.as_os_str().is_empty() {
        return Err(ApiError(StatusCode::BAD_REQUEST, "Enter a folder to scan".into()));
    }
    if !path.is_dir() {
        return Err(ApiError(StatusCode::BAD_REQUEST, format!("Not a readable folder: {}", st.show(path))));
    }
    if !st.is_allowed(&path) {
        return Err(ApiError(StatusCode::FORBIDDEN, format!("Scanning {} is not allowed on this server", st.show(path))));
    }
    Ok(())
}

fn start_scan_task(st: &Shared, path: PathBuf, keep_previous: bool, reuse: Option<(PathBuf, Arc<Node>)>) -> Result<u64, ApiError> {
    let progress = Arc::new(Progress::default());
    let id = {
        let mut s = st.slot.write().unwrap();
        s.progress.cancel.store(true, Relaxed);
        s.id += 1;
        s.state = ScanState::Running;
        s.root = Some(path.display().to_string());
        s.error = None;
        s.progress = progress.clone();
        s.started = Instant::now();
        s.elapsed = Duration::ZERO;
        // The previous results stay until this scan ends, so tabs that cannot show a scan in
        // progress can show them meanwhile.
        s.scheduled = keep_previous;
        s.id
    };
    st.wake.notify_one();
    if let Err(e) = st.update_settings(|s| s.last_scanned = Some(path.clone())) {
        eprintln!("{e}");
    }

    let st = st.clone();
    let mut opts = st.args.scan_options();
    opts.threads = st.scan_threads().map_or(0, scanner::Threads::count);
    tokio::task::spawn_blocking(move || {
        if let Some((from, _)) = &reuse {
            println!("Scanning {}, reusing the results for {}", path.display(), from.display());
        }
        let result = scanner::scan_reusing(&path, &opts, &progress, reuse.as_ref().map(|(p, t)| (p.as_path(), &**t)));
        drop(reuse);
        let mut s = st.slot.write().unwrap();
        if s.id != id {
            return; // superseded by a newer scan
        }
        s.elapsed = s.started.elapsed();
        s.last_finished = Some(SystemTime::now());
        let mut finished = None;
        match result {
            Ok(tree) => {
                let cancelled = progress.cancel.load(Relaxed);
                // A cancelled rescan keeps the complete previous results rather than partial ones.
                if !(cancelled && keep_previous && s.tree.is_some()) {
                    let tree = Arc::new(tree);
                    s.tree = Some(tree.clone());
                    s.tree_at = s.last_finished;
                    s.tree_root = Some(path.display().to_string());
                    // Only complete scans go into the history.
                    if !cancelled {
                        finished = s.last_finished.map(|at| (tree, at));
                    }
                }
                s.state = if cancelled { ScanState::Cancelled } else { ScanState::Done };
            }
            Err(e) => {
                s.state = ScanState::Failed;
                s.error = Some(e.to_string());
                // A failed rescan keeps the previous results; a failed scan of a folder does not.
                if !keep_previous {
                    s.tree = None;
                    s.tree_at = None;
                    s.tree_root = None;
                }
            }
        }
        drop(s);
        st.wake.notify_one();
        if let Some((tree, at)) = finished {
            st.record_history(&tree, &path.display().to_string(), at);
        }
    });
    Ok(id)
}

async fn cancel_scan(State(st): State<Shared>) -> StatusCode {
    st.cancel_scan();
    StatusCode::NO_CONTENT
}

fn current_tree(st: &AppState) -> Result<Arc<Node>, ApiError> {
    st.slot.read().unwrap().tree.clone().ok_or_else(|| not_found("No scan results yet"))
}

#[derive(Deserialize)]
struct NodeQuery {
    #[serde(default)]
    path: String,
    depth: Option<u32>,
    limit: Option<usize>,
    /// Omit children smaller than this fraction of the requested node.
    min_frac: Option<f64>,
    /// Add each folder's change since this history summary (unix time; 0 or "last": the latest
    /// one before the current results).
    since: Option<String>,
    /// Order of the children; `limit` keeps the first ones in this order.
    #[serde(default)]
    sort: SortKey,
    /// asc or desc; the default is A to Z for names, largest (or newest) first for the rest.
    order: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum SortKey {
    #[default]
    Size,
    Name,
    Alloc,
    Files,
    Dirs,
    Mtime,
    /// Change since the compared summary (needs `since`).
    Change,
}

#[derive(Clone, Copy, Debug)]
struct Sort {
    key: SortKey,
    desc: bool,
}

impl Sort {
    /// `children` in this order. Entries without the value (files for the folder counts, folders
    /// with no known change) go last either way; ties go largest first.
    fn apply<'a>(self, children: &'a [Node], base: Option<(&Baseline, &str)>) -> Vec<&'a Node> {
        let mut v: Vec<&Node> = children.iter().collect();
        if self.key == SortKey::Size && self.desc {
            return v; // the scan's own order
        }
        let tie = |a: &Node, b: &Node| b.size.cmp(&a.size).then_with(|| a.name.cmp(&b.name));
        if self.key == SortKey::Name {
            v.sort_by_cached_key(|c| c.name.to_lowercase());
            if self.desc {
                v.reverse();
            }
            return v;
        }
        let key = |c: &Node| -> Option<i64> {
            match self.key {
                SortKey::Size => Some(c.size as i64),
                SortKey::Alloc => Some(c.allocated as i64),
                SortKey::Files => c.is_dir.then_some(c.files as i64),
                SortKey::Dirs => c.is_dir.then_some(c.dirs as i64),
                SortKey::Mtime => Some(c.mtime),
                SortKey::Change => {
                    let (b, rel) = base?;
                    c.is_dir.then(|| b.change(&child_rel(rel, &c.name), c.size)).flatten().map(|x| x.0)
                }
                SortKey::Name => None,
            }
        };
        let mut keyed: Vec<(Option<i64>, &Node)> = v.drain(..).map(|c| (key(c), c)).collect();
        keyed.sort_by(|(ka, a), (kb, b)| {
            match (ka, kb) {
                (Some(x), Some(y)) => if self.desc { y.cmp(x) } else { x.cmp(y) },
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => std::cmp::Ordering::Equal,
            }
            .then_with(|| tie(a, b))
        });
        keyed.into_iter().map(|(_, c)| c).collect()
    }
}

fn child_rel(rel: &str, name: &str) -> String {
    if rel.is_empty() { name.to_string() } else { format!("{rel}/{name}") }
}

#[derive(Serialize)]
struct NodeOut<'a> {
    name: &'a str,
    dir: bool,
    size: u64,
    alloc: u64,
    files: u64,
    dirs: u64,
    mtime: i64,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    err: bool,
    /// Number of direct children.
    count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    children: Option<Vec<NodeOut<'a>>>,
    /// Children left out by limit/min_frac.
    #[serde(skip_serializing_if = "is_zero")]
    more: usize,
    #[serde(skip_serializing_if = "is_zero")]
    more_size: u64,
    /// Change in size since the compared summary, for folders where it is known.
    #[serde(skip_serializing_if = "Option::is_none")]
    change: Option<i64>,
    /// Not in the compared summary: new, or grown from under its smallest recorded folder.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    new: bool,
}

fn is_zero<T: Default + PartialEq>(v: &T) -> bool {
    *v == T::default()
}

/// `base`: the summary to show changes against, and `n`'s path relative to the scan root.
fn node_out<'a>(n: &'a Node, depth: u32, limit: usize, min_size: u64, base: Option<(&Baseline, &str)>, sort: Sort) -> NodeOut<'a> {
    let change = base.filter(|_| n.is_dir).and_then(|(b, rel)| b.change(rel, n.size));
    let mut out = NodeOut {
        name: &n.name,
        dir: n.is_dir,
        size: n.size,
        alloc: n.allocated,
        files: n.files,
        dirs: n.dirs,
        mtime: n.mtime,
        err: n.error,
        count: n.children.len(),
        children: None,
        more: 0,
        more_size: 0,
        change: change.map(|c| c.0),
        new: change.is_some_and(|c| c.1),
    };
    if depth > 0 && n.is_dir {
        let shown: Vec<_> = sort
            .apply(&n.children, base)
            .into_iter()
            .filter(|c| c.size >= min_size)
            .take(limit)
            .map(|c| {
                let crel = base.map(|(_, rel)| child_rel(rel, &c.name));
                node_out(c, depth - 1, limit, min_size, base.zip(crel.as_deref()).map(|((b, _), r)| (b, r)), sort)
            })
            .collect();
        out.more = n.children.len() - shown.len();
        out.more_size = n.children.iter().map(|c| c.size).sum::<u64>() - shown.iter().map(|c| c.size).sum::<u64>();
        out.children = Some(shown);
    }
    out
}

async fn node(State(st): State<Shared>, Query(q): Query<NodeQuery>) -> Result<Response, ApiError> {
    let (tree, base) = match q.since.as_deref() {
        Some(since) => {
            let st2 = st.clone();
            let since = since.parse().ok().filter(|t| *t != 0);
            // Reading and indexing a summary touches the disk.
            match tokio::task::spawn_blocking(move || st2.baseline(since)).await.ok().flatten() {
                Some((tree, b)) => (tree, Some(b)),
                None => (current_tree(&st)?, None),
            }
        }
        None => (current_tree(&st)?, None),
    };
    let n = tree.find(&q.path).ok_or_else(|| not_found("Path not found in scan"))?;
    let depth = q.depth.unwrap_or(1).min(4);
    let limit = q.limit.unwrap_or(1000).clamp(1, 5000);
    let min_size = (n.size as f64 * q.min_frac.unwrap_or(0.0).clamp(0.0, 1.0)) as u64;
    let rel = q.path.trim_matches('/');
    let desc = match q.order.as_deref() {
        Some("asc") => false,
        Some("desc") => true,
        Some(o) => return Err(ApiError(StatusCode::BAD_REQUEST, format!("Unknown order {o:?}: use asc or desc"))),
        None => q.sort != SortKey::Name,
    };
    let sort = Sort { key: q.sort, desc };
    Ok(Json(node_out(n, depth, limit, min_size, base.as_deref().map(|b| (b, rel)), sort)).into_response())
}

// ---------- the drive ----------

#[derive(Serialize)]
struct DiskOut {
    /// The drive the scanned folder is on first, then each other drive mounted inside it.
    drives: Vec<DriveOut>,
}

#[derive(Serialize)]
struct DriveOut {
    /// The folder where the drive starts, relative to the scanned folder ("" for the folder itself,
    /// which may be anywhere on its drive).
    rel: String,
    /// Where the drive is mounted, and its filesystem.
    mount: String,
    fs_type: String,
    /// The drive's size, free space (for ordinary users) and used space, in bytes.
    total: u64,
    free: u64,
    used: u64,
    /// Bytes on disk of the folder at `rel` that are on this drive.
    on_drive: u64,
    /// Other drives mounted inside that folder, and their bytes on disk (not in `on_drive`).
    inner: usize,
    inner_bytes: u64,
}

#[derive(Deserialize)]
struct DiskQuery {
    /// Of the running scan, counting what it has found so far, instead of the results.
    #[serde(default)]
    live: bool,
}

/// The drives the current results' folder (or the running scan's) spans, and how much of each
/// it takes.
async fn disk(State(st): State<Shared>, Query(q): Query<DiskQuery>) -> Result<Json<DiskOut>, ApiError> {
    let (tree, root, progress) = {
        let s = st.slot.read().unwrap();
        if q.live {
            (None, s.root.clone(), Some(s.progress.clone()))
        } else {
            (s.tree.clone(), s.tree_root.clone(), None)
        }
    };
    let root = root.filter(|_| tree.is_some() || progress.is_some()).ok_or_else(|| not_found("No scan results yet"))?;
    tokio::task::spawn_blocking(move || {
        // Bytes on disk of the folder at a path relative to the root. Live folders only go a few
        // levels deep, so drives mounted deeper than that are not found until the scan ends.
        let alloc_of = |rel: &str| -> Option<u64> {
            match (&tree, &progress) {
                (Some(t), _) => t.find(rel).map(|n| n.allocated),
                (None, Some(p)) => p.live.find(rel).map(|n| n.allocated.load(Relaxed)),
                _ => None,
            }
        };
        let mut drives = drives_in(&scanner::mounts(), Path::new(&root), alloc_of, scanner::fs_space)
            .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, format!("Cannot read the drive's size: {e}")))?;
        for d in &mut drives {
            d.mount = st.show(&d.mount);
        }
        Ok(Json(DiskOut { drives }))
    })
    .await
    .unwrap()
}

/// The drive `root` is on, then each other drive mounted inside it that the scan went into.
/// `space` gives the size, free and used space of the filesystem holding a path.
fn drives_in(
    mounts: &[scanner::Mount],
    root: &Path,
    alloc_of: impl Fn(&str) -> Option<u64>,
    space: impl Fn(&Path) -> std::io::Result<(u64, u64, u64)>,
) -> std::io::Result<Vec<DriveOut>> {
    let mut mounts: Vec<&scanner::Mount> = mounts.iter().filter(|m| m.is_drive()).collect();
    // Shallowest first; a later mount on the same path hides an earlier one.
    mounts.sort_by_key(|m| m.path.components().count());
    // The mount a path is on: the deepest (and last) one at or above it.
    let mount_of = |p: &Path| mounts.iter().rev().find(|m| p.starts_with(&m.path)).copied();
    let home = mount_of(root);
    // (folder relative to root, mount) for the root and each drive that starts inside it.
    let mut tops: Vec<(String, Option<&scanner::Mount>)> = vec![(String::new(), home)];
    for m in &mounts {
        let Ok(rel) = m.path.strip_prefix(root) else { continue };
        let Some(rel) = rel.to_str().filter(|r| !r.is_empty()) else { continue };
        if tops.iter().any(|(r, _)| r == rel) || mount_of(&m.path).map(|x| x.path != m.path).unwrap_or(true) {
            continue; // already listed, or hidden by a later mount on the same path
        }
        // The drive of the folder it is mounted in.
        let parent = m.path.parent().and_then(|p| mount_of(p));
        if parent.is_some_and(|p| p.drive() == m.drive()) {
            continue; // a dataset or bind mount of the same drive: not a drive of its own
        }
        // Not scanned (skipped, or outside --one-file-system): nothing to show.
        if alloc_of(rel).unwrap_or(0) == 0 {
            continue;
        }
        tops.push((rel.to_string(), Some(m)));
    }
    let mut out = Vec::new();
    for (i, (rel, m)) in tops.iter().enumerate() {
        let at = if rel.is_empty() { root.to_path_buf() } else { root.join(rel) };
        let (total, free, used) = space(&at)?;
        // Drives directly inside this one: the nearest top above them is this one.
        let inner: Vec<&String> = tops
            .iter()
            .enumerate()
            .filter(|&(j, (r, _))| {
                j != i
                    && (rel.is_empty() || r.starts_with(&format!("{rel}/")))
                    && !tops.iter().any(|(o, _)| o != rel && o != r && (rel.is_empty() || o.starts_with(&format!("{rel}/"))) && r.starts_with(&format!("{o}/")))
            })
            .map(|(_, (r, _))| r)
            .collect();
        let inner_bytes: u64 = inner.iter().filter_map(|r| alloc_of(r)).sum();
        out.push(DriveOut {
            rel: rel.clone(),
            mount: m.map_or_else(|| at.display().to_string(), |m| m.path.display().to_string()),
            fs_type: m.map_or_else(String::new, |m| m.fs_type.clone()),
            total,
            free,
            used,
            on_drive: alloc_of(rel).unwrap_or(0).saturating_sub(inner_bytes),
            inner: inner.len(),
            inner_bytes,
        });
    }
    Ok(out)
}

// ---------- history ----------

#[derive(Serialize)]
struct HistoryScansOut {
    /// The folder the history is of (see `AppState::history_root`).
    root: Option<String>,
    /// Unix time of the current results, if they are of `root`.
    current: Option<u64>,
    /// Unix times of the stored summaries of `root`, oldest first.
    scans: Vec<i64>,
    /// Folders kept per summary; 0: history is off.
    folders: usize,
    default_folders: usize,
    max_folders: usize,
    /// Where summaries are saved; none: in memory until the server restarts.
    dir: Option<String>,
    /// Disk space the summaries of `root` take.
    bytes: u64,
}

fn history_scans_out(st: &AppState) -> HistoryScansOut {
    let root = st.history_root();
    // The results' time, if they are of that folder (during a scan they can be of another).
    let current = {
        let s = st.slot.read().unwrap();
        s.tree_at.map(unix).filter(|_| s.tree_root == root)
    };
    HistoryScansOut {
        scans: root.as_deref().map(|r| st.history.list(r)).unwrap_or_default(),
        bytes: root.as_deref().map(|r| st.history.bytes(r)).unwrap_or(0),
        root: root.as_deref().map(|r| st.show(r)),
        current,
        folders: st.history_folders(),
        default_folders: history::DEFAULT_FOLDERS,
        max_folders: history::MAX_FOLDERS,
        dir: st.history.dir().map(|d| d.display().to_string()),
    }
}

async fn history_scans(State(st): State<Shared>) -> Json<HistoryScansOut> {
    Json(tokio::task::spawn_blocking(move || history_scans_out(&st)).await.unwrap())
}

/// The saved scans of the folder the current results are of, oldest first.
async fn history_records(State(st): State<Shared>) -> Result<Json<Vec<history::Record>>, ApiError> {
    let root = st.history_root().ok_or_else(|| not_found("No scan results yet"))?;
    Ok(Json(tokio::task::spawn_blocking(move || st.history.records(&root)).await.unwrap()))
}

#[derive(Deserialize)]
struct DeleteRecordsIn {
    /// Unix times of the saved scans to delete.
    ats: Vec<i64>,
}

/// Delete saved scans of the folder the current results are of.
async fn delete_history_records(State(st): State<Shared>, Json(req): Json<DeleteRecordsIn>) -> Result<Json<HistoryScansOut>, ApiError> {
    let root = st.history_root().ok_or_else(|| not_found("No scan results yet"))?;
    tokio::task::spawn_blocking(move || {
        st.history.remove(&root, &req.ats).map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, format!("Could not delete: {e}")))?;
        // The comparison cached for Changes may be one of them.
        *st.baseline.lock().unwrap() = None;
        Ok(Json(history_scans_out(&st)))
    })
    .await
    .unwrap()
}

#[derive(Deserialize)]
struct HistorySettingsIn {
    folders: usize,
}

async fn put_history_settings(State(st): State<Shared>, Json(req): Json<HistorySettingsIn>) -> Result<Json<HistoryScansOut>, ApiError> {
    if req.folders != 0 && !(100..=history::MAX_FOLDERS).contains(&req.folders) {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            format!("Keep between 100 and {} folders per scan, or 0 to turn history off", history::MAX_FOLDERS),
        ));
    }
    st.update_settings(|s| s.history_folders = (req.folders != history::DEFAULT_FOLDERS).then_some(req.folders))
        .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    Ok(Json(tokio::task::spawn_blocking(move || history_scans_out(&st)).await.unwrap()))
}

#[derive(Deserialize)]
struct ChangesQuery {
    #[serde(default)]
    path: String,
    /// Unix time of the summary to compare with; left out: the latest before the current results
    /// (or before `of`).
    since: Option<i64>,
    limit: Option<usize>,
    /// Compare a saved scan instead of the current results: its unix time, or "latest". Its folder
    /// is the one the history is of (`AppState::history_root`). For use when there are no results
    /// for that folder, such as during a scan.
    of: Option<String>,
}

async fn changes(State(st): State<Shared>, Query(q): Query<ChangesQuery>) -> Result<Json<serde_json::Value>, ApiError> {
    if let Some(of) = q.of.clone() {
        return saved_changes(st, q, &of).await;
    }
    current_tree(&st)?;
    let limit = q.limit.unwrap_or(200).clamp(1, 2000);
    let opts = st.options_key();
    tokio::task::spawn_blocking(move || {
        let Some((tree, base)) = st.baseline(q.since) else {
            return Ok(Json(json!({ "since": null })));
        };
        let rel = q.path.trim_matches('/');
        let n = tree.find(rel).ok_or_else(|| not_found("Path not found in scan"))?;
        let out = history::changes(n, rel, &base, limit);
        Ok(Json(json!({
            "since": base.at,
            "cut": base.cut,
            "opts_changed": base.opts != opts,
            // None: this folder was too small to be recorded in that scan.
            "changes": out,
        })))
    })
    .await
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
}

/// Changes between two saved scans of the history's folder: the one at `of` ("latest" or a unix
/// time) and `q.since` (or the latest one before it).
async fn saved_changes(st: Shared, q: ChangesQuery, of: &str) -> Result<Json<serde_json::Value>, ApiError> {
    let root = st.history_root().ok_or_else(|| not_found("No saved scans"))?;
    let limit = q.limit.unwrap_or(200).clamp(1, 2000);
    let of = of.to_string();
    tokio::task::spawn_blocking(move || {
        let ats = st.history.list(&root);
        let at = if of == "latest" { ats.last().copied() } else { of.parse().ok().filter(|t| ats.contains(t)) };
        let Some(at) = at else {
            return Ok(Json(json!({ "of": null, "since": null })));
        };
        let since = q.since.filter(|t| *t < at && ats.contains(t)).or_else(|| ats.iter().rev().find(|t| **t < at).copied());
        let (Some(since), Some(now)) = (since, st.history.load(&root, at)) else {
            return Ok(Json(json!({ "of": at, "since": null })));
        };
        let then = st.history.load(&root, since).ok_or_else(|| not_found("Saved scan not found"))?;
        let base = Baseline::new(&then);
        let rel = q.path.trim_matches('/');
        let out = history::changes_between(&now, rel, &base, limit);
        Ok(Json(json!({
            "of": at,
            "since": since,
            "cut": base.cut,
            // Folders under this were not recorded in the later scan either.
            "now_cut": now.cut,
            "opts_changed": base.opts != now.opts,
            "changes": out,
        })))
    })
    .await
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
}

#[derive(Deserialize)]
struct HistoryQuery {
    #[serde(default)]
    path: String,
    /// Subfolders to show as their own band.
    parts: Option<usize>,
}

async fn history_series(State(st): State<Shared>, Query(q): Query<HistoryQuery>) -> Result<Json<history::Series>, ApiError> {
    let root = st.history_root().ok_or_else(|| not_found("No scan results yet"))?;
    let parts = q.parts.unwrap_or(6).clamp(0, 12);
    tokio::task::spawn_blocking(move || {
        let snaps = st.history.load_all(&root);
        Json(history::series(&snaps, q.path.trim_matches('/'), parts))
    })
    .await
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))
}

#[derive(Deserialize)]
struct ListQuery {
    #[serde(default)]
    path: String,
    limit: Option<usize>,
}

async fn top(State(st): State<Shared>, Query(q): Query<ListQuery>) -> Result<Json<Vec<scanner::FileHit>>, ApiError> {
    let tree = current_tree(&st)?;
    let limit = q.limit.unwrap_or(100).clamp(1, 1000);
    tokio::task::spawn_blocking(move || tree.find(&q.path).map(|n| scanner::top_files(n, limit)))
        .await
        .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map(Json)
        .ok_or_else(|| not_found("Path not found in scan"))
}

async fn extensions(State(st): State<Shared>, Query(q): Query<ListQuery>) -> Result<Json<Vec<scanner::ExtStat>>, ApiError> {
    let tree = current_tree(&st)?;
    let limit = q.limit.unwrap_or(100).clamp(1, 1000);
    tokio::task::spawn_blocking(move || {
        tree.find(&q.path).map(|n| {
            let mut v = scanner::extensions(n);
            v.truncate(limit);
            v
        })
    })
    .await
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map(Json)
    .ok_or_else(|| not_found("Path not found in scan"))
}

#[derive(Deserialize)]
struct LiveQuery {
    #[serde(default)]
    path: String,
    depth: Option<u32>,
    limit: Option<usize>,
}

/// Same shape as `NodeOut` (so the UI can draw it the same way), plus `done`.
#[derive(Serialize)]
struct LiveOut {
    name: String,
    dir: bool,
    size: u64,
    alloc: u64,
    files: u64,
    dirs: u64,
    done: bool,
    count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    children: Option<Vec<LiveOut>>,
    #[serde(skip_serializing_if = "is_zero")]
    more: usize,
    #[serde(skip_serializing_if = "is_zero")]
    more_size: u64,
}

fn live_out(n: &LiveDir, name: String, depth: u32, limit: usize) -> LiveOut {
    let kids: Vec<Arc<LiveDir>> = n.children.lock().unwrap().clone();
    let mut out = LiveOut {
        name,
        dir: true,
        size: n.size.load(Relaxed),
        alloc: n.allocated.load(Relaxed),
        files: n.files.load(Relaxed),
        dirs: n.dirs.load(Relaxed),
        done: n.done.load(Relaxed),
        count: kids.len(),
        children: None,
        more: 0,
        more_size: 0,
    };
    if depth > 0 {
        let mut sized: Vec<(u64, &Arc<LiveDir>)> = kids.iter().map(|c| (c.size.load(Relaxed), c)).collect();
        sized.sort_unstable_by_key(|s| std::cmp::Reverse(s.0));
        let shown = sized.len().min(limit);
        out.more = sized.len() - shown;
        out.more_size = sized[shown..].iter().map(|(sz, _)| sz).sum();
        out.children = Some(sized[..shown].iter().map(|(_, c)| live_out(c, c.name.to_string(), depth - 1, limit)).collect());
    }
    out
}

/// Partial folder totals of the running (or last) scan. Only folders are listed, and only
/// down to `scanner::LIVE_DEPTH` levels below the root.
async fn live(State(st): State<Shared>, Query(q): Query<LiveQuery>) -> Result<Json<serde_json::Value>, ApiError> {
    let (id, state, root, progress) = {
        let s = st.slot.read().unwrap();
        (s.id, s.state, s.root.clone().unwrap_or_default(), s.progress.clone())
    };
    let n = progress.live.find(&q.path).ok_or_else(|| not_found("Path not found in scan"))?;
    let name = if q.path.is_empty() { root } else { n.name.to_string() };
    let depth = q.depth.unwrap_or(2).min(scanner::LIVE_DEPTH as u32);
    let limit = q.limit.unwrap_or(200).clamp(1, 2000);
    Ok(Json(json!({ "id": id, "state": state.as_str(), "tree": live_out(&n, name, depth, limit) })))
}

/// The running (or last) scan's live folder at `path`, and the scan's folder and start time.
fn live_dir(st: &AppState, path: &str) -> Result<(Arc<LiveDir>, String, i64), ApiError> {
    let (root, progress) = {
        let s = st.slot.read().unwrap();
        (s.root.clone().unwrap_or_default(), s.progress.clone())
    };
    let n = progress.live.find(path).ok_or_else(|| not_found("Path not found in scan"))?;
    Ok((n, root, progress.started.load(Relaxed)))
}

/// The largest files found so far by the running scan in a live folder.
async fn live_top(State(st): State<Shared>, Query(q): Query<ListQuery>) -> Result<Json<Vec<scanner::FileHit>>, ApiError> {
    let (n, _, _) = live_dir(&st, &q.path)?;
    let mut v = n.top_files(&q.path);
    v.truncate(q.limit.unwrap_or(100).clamp(1, scanner::LIVE_TOP));
    Ok(Json(v))
}

/// Size and count per file extension found so far by the running scan in a live folder.
async fn live_extensions(State(st): State<Shared>, Query(q): Query<ListQuery>) -> Result<Json<Vec<scanner::ExtStat>>, ApiError> {
    let (n, _, _) = live_dir(&st, &q.path)?;
    let mut v = n.extensions();
    v.truncate(q.limit.unwrap_or(100).clamp(1, 1000));
    Ok(Json(v))
}

/// `a - b` per band, never below zero (live counters are read one at a time, so a folder can be
/// read a moment before one of its subfolders).
fn layers_minus(a: &scanner::Layers, b: &scanner::Layers) -> scanner::Layers {
    let mut out = *a;
    for i in 0..scanner::AGE_LAYERS {
        out.bytes[i] = a.bytes[i].saturating_sub(b.bytes[i]);
        out.files[i] = a.files[i].saturating_sub(b.files[i]);
    }
    out
}

/// Live subfolders of `n`, largest first, with their sizes as read now.
fn sorted_kids(n: &LiveDir) -> Vec<(u64, Arc<LiveDir>)> {
    let mut v: Vec<(u64, Arc<LiveDir>)> = n.children.lock().unwrap().iter().map(|c| (c.size.load(Relaxed), c.clone())).collect();
    v.sort_unstable_by_key(|k| std::cmp::Reverse(k.0));
    v
}

/// The Strata view of a live folder, from what the running scan has found so far. Its
/// subfolders must have live nodes too (it is above `scanner::LIVE_DEPTH`) to show as hills.
fn live_strata_out(n: &LiveDir, name: String, limit: usize, sub: usize, now: i64) -> StrataOut {
    let hill = |size: u64, c: &LiveDir| -> StrataHill {
        let layers = c.layers();
        let mut parts = Vec::new();
        let mut in_parts = scanner::Layers::default();
        let mut parts_size = 0;
        for (gsize, g) in sorted_kids(c).into_iter().take(sub) {
            let gl = g.layers();
            in_parts.add(&gl);
            parts_size += gsize;
            parts.push(StrataPart { name: g.name.to_string(), size: gsize, layers: gl });
        }
        let rest = StrataPart { name: "other".into(), size: size.saturating_sub(parts_size), layers: layers_minus(&layers, &in_parts) };
        StrataHill { name: c.name.to_string(), dir: true, size, files: c.files.load(Relaxed), layers, parts, rest }
    };
    let kids = sorted_kids(n);
    let shown = kids.len().min(limit);
    let hills: Vec<StrataHill> = kids[..shown].iter().map(|(size, c)| hill(*size, c)).collect();
    let mut more = StrataPart { name: format!("{} smaller folders", kids.len() - shown), size: 0, layers: Default::default() };
    for (size, c) in &kids[shown..] {
        more.size += size;
        more.layers.add(&c.layers());
    }
    let layers = n.layers();
    let mut in_dirs = more.layers;
    for h in &hills {
        in_dirs.add(&h.layers);
    }
    let loose_layers = layers_minus(&layers, &in_dirs);
    // Below scanner::LIVE_DEPTH, subfolders have no live nodes: all of the folder is one part.
    let loose_name = if kids.is_empty() && n.dirs.load(Relaxed) > 0 { "Everything in this folder" } else { "Files in this folder" };
    let loose = StrataPart { name: loose_name.into(), size: loose_layers.bytes.iter().sum(), layers: loose_layers };
    StrataOut {
        name,
        size: n.size.load(Relaxed),
        files: n.files.load(Relaxed),
        now,
        bands: scanner::AGE_BANDS_DAYS,
        layers,
        hills,
        loose,
        more,
        more_count: kids.len() - shown,
    }
}

/// The live folder's subfolders as Scatter bubbles, from what the running scan has found so far.
/// Ages are estimated from the age bands (`Layers::last_use`), and the folder's own files are not
/// shown one by one.
async fn live_scatter(State(st): State<Shared>, Query(q): Query<ScatterQuery>) -> Result<Json<ScatterOut>, ApiError> {
    let (n, _, _) = live_dir(&st, &q.path)?;
    let limit = q.limit.unwrap_or(150).clamp(1, 1000);
    let size = n.size.load(Relaxed);
    let min_size = (size as f64 * q.min_frac.unwrap_or(0.0005).clamp(0.0, 1.0)) as u64;
    let kids = sorted_kids(&n);
    let shown: Vec<&(u64, Arc<LiveDir>)> = kids.iter().filter(|k| k.0 > 0).take(limit).take_while(|k| k.0 >= min_size).collect();
    let items = shown
        .iter()
        .filter_map(|(size, c)| {
            let used = c.layers().last_use()?;
            Some(ScatterItem { name: c.name.to_string(), dir: true, size: *size, files: c.files.load(Relaxed), used })
        })
        .collect();
    let rest = &kids[shown.len().min(kids.len())..];
    Ok(Json(ScatterOut {
        size,
        old: n.layers().last_use().map_or(0, |u| u.old),
        items,
        more: rest.iter().filter(|k| k.0 > 0).count(),
        more_size: rest.iter().map(|k| k.0).sum(),
    }))
}

/// Folder sizes split by file age, from what the running scan has found so far.
async fn live_strata(State(st): State<Shared>, Query(q): Query<StrataQuery>) -> Result<Json<StrataOut>, ApiError> {
    let (n, root, now) = live_dir(&st, &q.path)?;
    let name = if q.path.trim_matches('/').is_empty() { root } else { n.name.to_string() };
    let limit = q.limit.unwrap_or(40).clamp(1, 200);
    let sub = q.sub.unwrap_or(12).clamp(0, 100);
    Ok(Json(live_strata_out(&n, name, limit, sub, now)))
}

#[derive(Deserialize)]
struct BrowseQuery {
    #[serde(default)]
    path: String,
}

#[derive(Serialize)]
struct BrowseDir {
    name: String,
    path: String,
}

/// Subfolders of `path` (absolute), for the folder picker. With no path, the starting points.
/// Symlinks and pseudo filesystems are left out; with `--roots`, only folders inside them are listed.
async fn browse(State(st): State<Shared>, Query(q): Query<BrowseQuery>) -> Result<Json<Vec<BrowseDir>>, ApiError> {
    if q.path.is_empty() {
        let tops: Vec<PathBuf> = if st.args.roots.is_empty() {
            let mut v = vec![PathBuf::from("/")];
            v.extend(std::env::var_os("HOME").map(PathBuf::from).filter(|h| h.is_dir() && h != Path::new("/")));
            v
        } else {
            st.args.roots.clone()
        };
        return Ok(Json(tops.into_iter().map(|p| BrowseDir { name: st.show(&p), path: st.show(&p) }).collect()));
    }
    let path = st.take(&q.path);
    if !path.is_absolute() {
        return Err(ApiError(StatusCode::BAD_REQUEST, "Path must be absolute".into()));
    }
    if !st.is_allowed(&path) {
        return Err(ApiError(StatusCode::FORBIDDEN, format!("Browsing {} is not allowed on this server", st.show(&path))));
    }
    tokio::task::spawn_blocking(move || {
        let rd = std::fs::read_dir(&path).map_err(|e| ApiError(StatusCode::FORBIDDEN, format!("Cannot read {}: {e}", st.show(&path))))?;
        let pseudo = scanner::pseudo_fs_mounts();
        let mut dirs: Vec<BrowseDir> = rd
            .filter_map(Result::ok)
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .map(|e| e.path())
            .filter(|p| !pseudo.contains(p))
            .filter_map(|p| {
                let name = p.file_name()?.to_str()?.to_string();
                p.to_str()?;
                Some(BrowseDir { name, path: st.show(&p) })
            })
            .collect();
        dirs.sort_by_cached_key(|d| (d.name.starts_with('.'), d.name.to_lowercase()));
        Ok(Json(dirs))
    })
    .await
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
}

#[derive(Serialize)]
struct ScheduleOut {
    /// As `schedule::parse` accepts it (`03:00`, `6h`), or null when off.
    rescan: Option<String>,
    /// Human form, e.g. "daily at 03:00".
    label: Option<String>,
    /// Saved folder to rescan; null means the last scanned folder.
    path: Option<String>,
    /// The folder the next rescan would scan.
    target: Option<String>,
    next_rescan: Option<u64>,
    /// Set by `--rescan`: read-only here.
    locked: bool,
    /// Where changes are saved, or null if they only last until restart.
    settings_path: Option<String>,
    /// Scan the schedule's folder when the server starts.
    scan_at_startup: bool,
}

fn schedule_out(st: &AppState) -> ScheduleOut {
    let cfg = st.rescan.read().unwrap().clone();
    ScheduleOut {
        rescan: cfg.schedule.map(|s| s.spec()),
        label: cfg.schedule.map(|s| s.to_string()),
        path: cfg.path.map(|p| st.show(p)),
        target: st.rescan_info().target.map(|p| st.show(p)),
        next_rescan: st.next_rescan.lock().unwrap().map(unix),
        locked: st.rescan_locked,
        settings_path: st.settings_path.as_ref().map(|p| p.display().to_string()),
        scan_at_startup: st.settings.lock().unwrap().scan_at_startup,
    }
}

async fn get_schedule(State(st): State<Shared>) -> Json<ScheduleOut> {
    Json(schedule_out(&st))
}

#[derive(Deserialize)]
struct ScheduleIn {
    /// `03:00`, `6h`, ... or null/empty for off.
    rescan: Option<String>,
    /// Folder to rescan, or null/empty for the last scanned folder.
    path: Option<String>,
    /// Left out: unchanged.
    scan_at_startup: Option<bool>,
}

async fn put_schedule(State(st): State<Shared>, Json(req): Json<ScheduleIn>) -> Result<Json<ScheduleOut>, ApiError> {
    let bad = |m: String| ApiError(StatusCode::BAD_REQUEST, m);
    if st.rescan_locked {
        return Err(ApiError(StatusCode::CONFLICT, "The schedule is set by --rescan on the command line".into()));
    }
    let spec = req.rescan.map(|r| r.trim().to_string()).filter(|r| !r.is_empty());
    let schedule = spec.as_deref().map(schedule::parse).transpose().map_err(bad)?;
    let path = req.path.map(|p| p.trim().to_string()).filter(|p| !p.is_empty()).map(|p| st.take(&p));
    if let Some(p) = &path {
        if !p.is_absolute() {
            return Err(bad("The folder must be an absolute path".into()));
        }
        if !p.is_dir() {
            return Err(bad(format!("Not a readable folder: {}", st.show(p))));
        }
        if !st.is_allowed(p) {
            return Err(ApiError(StatusCode::FORBIDDEN, format!("Scanning {} is not allowed on this server", st.show(p))));
        }
    }
    st.update_settings(|s| {
        s.rescan = schedule.map(|s| s.spec());
        s.rescan_path = path.clone();
        if let Some(on) = req.scan_at_startup {
            s.scan_at_startup = on;
        }
    })
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    *st.rescan.write().unwrap() = RescanCfg { schedule, path };
    match schedule {
        Some(s) => println!("Rescan schedule set to {s}"),
        None => println!("Rescan schedule turned off"),
    }
    st.wake.notify_one();
    // Give the scheduler a moment to work out the next rescan time.
    tokio::time::sleep(Duration::from_millis(50)).await;
    Ok(Json(schedule_out(&st)))
}

/// Rescan now, the way the schedule would: previous results stay until it finishes.
async fn rescan_now(State(st): State<Shared>) -> Result<Json<serde_json::Value>, ApiError> {
    let target = st.rescan_info().target.ok_or_else(|| ApiError(StatusCode::BAD_REQUEST, "Nothing to rescan yet: scan a folder first".into()))?;
    let id = begin_scan(&st, target, true)?;
    Ok(Json(json!({ "id": id })))
}

#[derive(Deserialize)]
struct StrataQuery {
    #[serde(default)]
    path: String,
    /// Subfolders shown as hills.
    limit: Option<usize>,
    /// Sub-subfolders shown inside each hill.
    sub: Option<usize>,
}

#[derive(Serialize)]
struct StrataPart {
    name: String,
    size: u64,
    layers: scanner::Layers,
}

#[derive(Serialize)]
struct StrataHill {
    name: String,
    dir: bool,
    size: u64,
    files: u64,
    layers: scanner::Layers,
    /// The largest subfolders, each a column of the hill.
    parts: Vec<StrataPart>,
    /// Everything else in the hill (its own files and smaller subfolders), as one column.
    rest: StrataPart,
}

#[derive(Serialize)]
struct StrataOut {
    name: String,
    size: u64,
    files: u64,
    /// Unix seconds the ages are measured from.
    now: i64,
    /// Upper ends of the age bands, in days.
    bands: [i64; 7],
    layers: scanner::Layers,
    hills: Vec<StrataHill>,
    /// Files directly in this folder.
    loose: StrataPart,
    /// Subfolders beyond `limit`, together.
    more: StrataPart,
    more_count: usize,
}

fn strata_out(n: &Node, limit: usize, sub: usize, now: i64) -> StrataOut {
    let hill = |c: &Node| -> StrataHill {
        if !c.is_dir {
            let layers = scanner::age_layers(c, now);
            return StrataHill { name: c.name.to_string(), dir: false, size: c.size, files: 1, layers, parts: vec![], rest: StrataPart { name: String::new(), size: 0, layers: Default::default() } };
        }
        let mut layers = scanner::Layers::default();
        let mut parts = Vec::new();
        let mut rest = StrataPart { name: "other".into(), size: 0, layers: scanner::own_age_layers(c, now) };
        let mut shown = 0;
        for g in &c.children {
            if !g.is_dir {
                rest.size += g.size;
                continue;
            }
            let gl = scanner::age_layers(g, now);
            layers.add(&gl);
            if shown < sub {
                parts.push(StrataPart { name: g.name.to_string(), size: g.size, layers: gl });
                shown += 1;
            } else {
                rest.size += g.size;
                rest.layers.add(&gl);
            }
        }
        layers.add(&scanner::own_age_layers(c, now));
        StrataHill { name: c.name.to_string(), dir: true, size: c.size, files: c.files, layers, parts, rest }
    };
    let dirs: Vec<&Node> = n.children.iter().filter(|c| c.is_dir).collect();
    let shown = dirs.len().min(limit);
    let hills: Vec<StrataHill> = dirs[..shown].iter().map(|c| hill(c)).collect();
    let mut more = StrataPart { name: format!("{} smaller folders", dirs.len() - shown), size: 0, layers: Default::default() };
    for c in &dirs[shown..] {
        more.size += c.size;
        more.layers.add(&scanner::age_layers(c, now));
    }
    let loose_layers = scanner::own_age_layers(n, now);
    let loose = StrataPart { name: "Files in this folder".into(), size: loose_layers.bytes.iter().sum(), layers: loose_layers };
    let mut layers = loose_layers;
    for h in &hills {
        layers.add(&h.layers);
    }
    layers.add(&more.layers);
    StrataOut {
        name: n.name.to_string(),
        size: n.size,
        files: n.files,
        now,
        bands: scanner::AGE_BANDS_DAYS,
        layers,
        hills,
        loose,
        more,
        more_count: dirs.len() - shown,
    }
}

/// Folder sizes split by how long ago their files were last used, for the Strata view.
async fn strata(State(st): State<Shared>, Query(q): Query<StrataQuery>) -> Result<Json<StrataOut>, ApiError> {
    let tree = current_tree(&st)?;
    let limit = q.limit.unwrap_or(40).clamp(1, 200);
    let sub = q.sub.unwrap_or(12).clamp(0, 100);
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
    tokio::task::spawn_blocking(move || tree.find(&q.path).filter(|n| n.is_dir).map(|n| strata_out(n, limit, sub, now)))
        .await
        .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map(Json)
        .ok_or_else(|| not_found("Folder not found in scan"))
}

#[derive(Deserialize)]
struct ScatterQuery {
    #[serde(default)]
    path: String,
    limit: Option<usize>,
    /// Leave out items smaller than this fraction of the folder.
    min_frac: Option<f64>,
}

#[derive(Serialize)]
struct ScatterItem {
    name: String,
    dir: bool,
    size: u64,
    files: u64,
    #[serde(flatten)]
    used: scanner::LastUse,
}

#[derive(Serialize)]
struct ScatterOut {
    size: u64,
    /// Bytes in the whole folder not used for a year or more.
    old: u64,
    items: Vec<ScatterItem>,
    /// Items left out by `limit` or `min_frac`.
    more: usize,
    more_size: u64,
}

/// The folder's subfolders and files with their size, file count and when they were last used,
/// for the Scatter view.
async fn scatter(State(st): State<Shared>, Query(q): Query<ScatterQuery>) -> Result<Json<ScatterOut>, ApiError> {
    let tree = current_tree(&st)?;
    let limit = q.limit.unwrap_or(150).clamp(1, 1000);
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
    tokio::task::spawn_blocking(move || {
        let n = tree.find(&q.path).filter(|n| n.is_dir)?;
        let min_size = (n.size as f64 * q.min_frac.unwrap_or(0.0005).clamp(0.0, 1.0)) as u64;
        let shown: Vec<&Node> = n.children.iter().filter(|c| c.size > 0).take(limit).take_while(|c| c.size >= min_size).collect();
        // Not on rayon's pool: a running scan keeps that busy, and this would wait for it to end.
        let items: Vec<ScatterItem> = shown
            .iter()
            .filter_map(|c| {
                let used = scanner::last_use(c, now)?;
                Some(ScatterItem { name: c.name.to_string(), dir: c.is_dir, size: c.size, files: if c.is_dir { c.files } else { 1 }, used })
            })
            .collect();
        let rest = &n.children[shown.len().min(n.children.len())..];
        Some(ScatterOut {
            size: n.size,
            old: scanner::last_use(n, now).map_or(0, |u| u.old),
            items,
            more: rest.iter().filter(|c| c.size > 0).count(),
            more_size: rest.iter().map(|c| c.size).sum(),
        })
    })
    .await
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map(Json)
    .ok_or_else(|| not_found("Folder not found in scan"))
}

#[cfg(test)]
mod tests {
    #[test]
    fn rel_in_root() {
        use super::rel_in;
        assert_eq!(rel_in("/srv", "/srv").as_deref(), Some(""));
        assert_eq!(rel_in("/srv/", "/srv/a/b").as_deref(), Some("a/b"));
        assert_eq!(rel_in("/", "/srv/a").as_deref(), Some("srv/a"));
        assert_eq!(rel_in("/", "/").as_deref(), Some(""));
        assert_eq!(rel_in("/srv", "/srvx/a"), None);
        assert_eq!(rel_in("/srv", "/other"), None);
    }

    use super::*;

    #[test]
    fn asset_etags() {
        let body = "console.log(1)";
        let first = asset(&HeaderMap::new(), JS, body);
        assert_eq!(first.status(), StatusCode::OK);
        let etag = first.headers()[header::ETAG].clone();
        assert_ne!(asset_etag("console.log(2)"), etag.to_str().unwrap());

        let mut req = HeaderMap::new();
        req.insert(header::IF_NONE_MATCH, etag.clone());
        assert_eq!(asset(&req, JS, body).status(), StatusCode::NOT_MODIFIED);
        req.insert(header::IF_NONE_MATCH, format!("\"other\", W/{}", etag.to_str().unwrap()).parse().unwrap());
        assert_eq!(asset(&req, JS, body).status(), StatusCode::NOT_MODIFIED);
        assert_eq!(asset(&req, JS, "changed").status(), StatusCode::OK);
    }

    #[test]
    fn host_paths() {
        let h = Some(Path::new("/host"));
        assert_eq!(show_on_host(h, Path::new("/host/media/photos")), "/media/photos");
        assert_eq!(show_on_host(h, Path::new("/host")), "/");
        // Outside the mount (and not a prefix match on the name): unchanged.
        assert_eq!(show_on_host(h, Path::new("/hostile/x")), "/hostile/x");
        assert_eq!(show_on_host(h, Path::new("/data")), "/data");
        assert_eq!(show_on_host(None, Path::new("/host/media")), "/host/media");

        assert_eq!(take_from_host(h, " /media/photos "), PathBuf::from("/host/media/photos"));
        assert_eq!(take_from_host(h, "/"), PathBuf::from("/host"));
        assert_eq!(take_from_host(h, "media"), PathBuf::from("media"));
        assert_eq!(take_from_host(None, "/media"), PathBuf::from("/media"));
        // Round trip.
        assert_eq!(show_on_host(h, &take_from_host(h, "/srv/a b")), "/srv/a b");
    }

    #[test]
    fn drives() {
        let m = |p: &str, t: &str, s: &str| scanner::Mount { path: p.into(), fs_type: t.into(), source: s.into() };
        // A server like this one, seen from a container with the host's / at /host.
        let mounts = vec![
            m("/", "overlay", "overlay"),
            m("/host", "ext4", "/dev/sda2"),
            m("/host/boot/efi", "vfat", "/dev/sda1"),
            m("/host/pool", "zfs", "pool"),
            m("/host/pool/media", "zfs", "pool/media"), // same pool: not a drive of its own
            m("/host/var/snap/x", "ext4", "/dev/sda2"), // bind mount of the same disk
            m("/host/snap/core/1", "squashfs", "/dev/loop0"),
            m("/host/run", "tmpfs", "tmpfs"),
            m("/host/mnt/usb", "ext4", "/dev/sdb1"),
            m("/host/mnt/empty", "ext4", "/dev/sdc1"), // not scanned
            m("/host/pool/media/usb2", "exfat", "/dev/sdd1"), // a drive inside a drive
        ];
        let alloc = |rel: &str| -> Option<u64> {
            Some(match rel {
                "" => 6000,
                "boot/efi" => 1,
                "pool" => 5000,
                "pool/media" => 4000,
                "pool/media/usb2" => 300,
                "var/snap/x" => 2,
                "snap/core/1" => 50,
                "mnt/usb" => 200,
                "mnt/empty" => 0,
                _ => return None,
            })
        };
        let space = |p: &Path| -> std::io::Result<(u64, u64, u64)> {
            let s = p.to_str().unwrap();
            Ok(if s.starts_with("/host/pool/media/usb2") { (1000, 600, 400) }
               else if s.starts_with("/host/pool") { (5200, 200, 5000) }
               else if s.starts_with("/host/mnt/usb") { (500, 300, 200) }
               else if s.starts_with("/host/boot/efi") { (511, 505, 6) }
               else { (117, 49, 62) })
        };
        let d = drives_in(&mounts, Path::new("/host"), alloc, space).unwrap();
        let got: Vec<(&str, &str, u64, usize, u64)> =
            d.iter().map(|d| (d.rel.as_str(), d.mount.as_str(), d.on_drive, d.inner, d.total)).collect();
        assert_eq!(
            got,
            vec![
                // The root: everything but the other drives directly inside it.
                ("", "/host", 6000 - 1 - 5000 - 200, 3, 117),
                ("pool", "/host/pool", 5000 - 300, 1, 5200),
                ("boot/efi", "/host/boot/efi", 1, 0, 511),
                ("mnt/usb", "/host/mnt/usb", 200, 0, 500),
                ("pool/media/usb2", "/host/pool/media/usb2", 300, 0, 1000),
            ]
        );
        // A folder inside a drive: that drive, with what is mounted below it.
        let d = drives_in(&mounts, Path::new("/host/pool/media"), |r: &str| match r { "" => Some(4000), "usb2" => Some(300), _ => None }, space).unwrap();
        assert_eq!((d[0].mount.as_str(), d[0].on_drive, d[0].total), ("/host/pool/media", 3700, 5200));
        assert_eq!((d[1].rel.as_str(), d[1].on_drive), ("usb2", 300));
    }
}
