//! HTTP API and embedded web UI.

use crate::scanner::{self, LiveDir, Node, Progress};
use crate::Args;
use axum::{
    extract::{Query, State},
    http::{header, StatusCode},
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
    /// When the last scan ended, however it ended.
    last_finished: Option<SystemTime>,
    /// The current (or last) scan was started by the schedule and keeps the previous results meanwhile.
    scheduled: bool,
}

pub struct AppState {
    args: Args,
    slot: RwLock<ScanSlot>,
    next_rescan: Mutex<Option<SystemTime>>,
    /// Woken when a scan starts or ends, so the scheduler can recompute at once.
    pub scan_changed: tokio::sync::Notify,
}

/// What the scheduler needs to know.
pub struct RescanInfo {
    pub root: Option<PathBuf>,
    pub running: bool,
    pub last_finished: Option<SystemTime>,
}

impl AppState {
    pub fn new(args: Args) -> Self {
        Self {
            args,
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
                last_finished: None,
                scheduled: false,
            }),
            next_rescan: Mutex::new(None),
            scan_changed: tokio::sync::Notify::new(),
        }
    }

    pub fn rescan_info(&self) -> RescanInfo {
        let s = self.slot.read().unwrap();
        RescanInfo { root: s.root.as_ref().map(PathBuf::from), running: s.state == ScanState::Running, last_finished: s.last_finished }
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

    fn suggested_roots(&self) -> Vec<String> {
        if !self.args.roots.is_empty() {
            return self.args.roots.iter().map(|p| p.display().to_string()).collect();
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
        .route("/", get(|| async { asset("text/html; charset=utf-8", include_str!("../web/index.html")) }))
        .route("/app.js", get(|| async { asset("text/javascript; charset=utf-8", include_str!("../web/app.js")) }))
        .route("/style.css", get(|| async { asset("text/css; charset=utf-8", include_str!("../web/style.css")) }))
        .route("/api/config", get(config))
        .route("/api/status", get(status))
        .route("/api/scan", post(start_scan))
        .route("/api/scan/cancel", post(cancel_scan))
        .route("/api/live", get(live))
        .route("/api/browse", get(browse))
        .route("/api/node", get(node))
        .route("/api/top", get(top))
        .route("/api/extensions", get(extensions))
        .with_state(state)
}

fn asset(content_type: &'static str, body: &'static str) -> Response {
    ([(header::CONTENT_TYPE, content_type), (header::CACHE_CONTROL, "no-cache")], body).into_response()
}

async fn config(State(st): State<Shared>) -> Json<serde_json::Value> {
    Json(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "roots": st.suggested_roots(),
        "restricted": !st.args.roots.is_empty(),
    }))
}

#[derive(Serialize)]
struct StatusOut {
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
    /// Results can be browsed (during a scheduled rescan these are the previous ones).
    has_results: bool,
    /// Unix time the results were produced.
    results_at: Option<u64>,
    /// The current (or last) scan was a scheduled rescan.
    scheduled: bool,
    /// The rescan schedule, e.g. "daily at 03:00".
    rescan: Option<String>,
    /// Unix time of the next scheduled rescan.
    next_rescan: Option<u64>,
}

fn unix(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

async fn status(State(st): State<Shared>) -> Json<StatusOut> {
    let s = st.slot.read().unwrap();
    let p = &s.progress;
    let running = s.state == ScanState::Running;
    Json(StatusOut {
        id: s.id,
        state: s.state.as_str(),
        root: s.root.clone(),
        error: s.error.clone(),
        files: p.files.load(Relaxed),
        dirs: p.dirs.load(Relaxed),
        bytes: p.bytes.load(Relaxed),
        errors: p.errors.load(Relaxed),
        elapsed_ms: if running { s.started.elapsed() } else { s.elapsed }.as_millis() as u64,
        current: if running { p.current.lock().map(|c| c.clone()).unwrap_or_default() } else { String::new() },
        has_results: s.tree.is_some(),
        results_at: s.tree_at.map(unix),
        scheduled: s.scheduled,
        rescan: st.args.rescan.map(|r| r.to_string()),
        next_rescan: st.next_rescan.lock().unwrap().map(unix),
    })
}

#[derive(Deserialize)]
struct ScanReq {
    path: String,
}

async fn start_scan(State(st): State<Shared>, Json(req): Json<ScanReq>) -> Result<Json<serde_json::Value>, ApiError> {
    let id = begin_scan(&st, PathBuf::from(req.path.trim()), false)?;
    Ok(Json(json!({ "id": id })))
}

/// Validate `path` and start scanning it in the background, replacing any previous scan.
/// With `keep_previous` (scheduled rescans), the previous results stay available until the new
/// scan has finished, and are kept if it is cancelled or fails.
pub fn begin_scan(st: &Shared, path: PathBuf, keep_previous: bool) -> Result<u64, ApiError> {
    if path.as_os_str().is_empty() {
        return Err(ApiError(StatusCode::BAD_REQUEST, "Enter a folder to scan".into()));
    }
    if !path.is_dir() {
        return Err(ApiError(StatusCode::BAD_REQUEST, format!("Not a readable folder: {}", path.display())));
    }
    if !st.is_allowed(&path) {
        return Err(ApiError(StatusCode::FORBIDDEN, format!("Scanning {} is not allowed on this server", path.display())));
    }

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
        s.scheduled = keep_previous;
        if !keep_previous {
            s.tree = None;
            s.tree_at = None;
        }
        s.id
    };
    st.scan_changed.notify_one();

    let st = st.clone();
    let opts = st.args.scan_options();
    tokio::task::spawn_blocking(move || {
        let result = scanner::scan(&path, &opts, &progress);
        let mut s = st.slot.write().unwrap();
        if s.id != id {
            return; // superseded by a newer scan
        }
        s.elapsed = s.started.elapsed();
        s.last_finished = Some(SystemTime::now());
        match result {
            Ok(tree) => {
                let cancelled = progress.cancel.load(Relaxed);
                // A cancelled rescan keeps the complete previous results rather than partial ones.
                if !(cancelled && keep_previous && s.tree.is_some()) {
                    s.tree = Some(Arc::new(tree));
                    s.tree_at = s.last_finished;
                }
                s.state = if cancelled { ScanState::Cancelled } else { ScanState::Done };
            }
            Err(e) => {
                s.state = ScanState::Failed;
                s.error = Some(e.to_string());
            }
        }
        drop(s);
        st.scan_changed.notify_one();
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
}

fn is_zero<T: Default + PartialEq>(v: &T) -> bool {
    *v == T::default()
}

fn node_out(n: &Node, depth: u32, limit: usize, min_size: u64) -> NodeOut<'_> {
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
    };
    if depth > 0 && n.is_dir {
        let shown: Vec<_> = n
            .children
            .iter()
            .take(limit)
            .take_while(|c| c.size >= min_size)
            .map(|c| node_out(c, depth - 1, limit, min_size))
            .collect();
        out.more = n.children.len() - shown.len();
        out.more_size = n.children[shown.len()..].iter().map(|c| c.size).sum();
        out.children = Some(shown);
    }
    out
}

async fn node(State(st): State<Shared>, Query(q): Query<NodeQuery>) -> Result<Response, ApiError> {
    let tree = current_tree(&st)?;
    let n = tree.find(&q.path).ok_or_else(|| not_found("Path not found in scan"))?;
    let depth = q.depth.unwrap_or(1).min(4);
    let limit = q.limit.unwrap_or(1000).clamp(1, 5000);
    let min_size = (n.size as f64 * q.min_frac.unwrap_or(0.0).clamp(0.0, 1.0)) as u64;
    Ok(Json(node_out(n, depth, limit, min_size)).into_response())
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
        return Ok(Json(tops.into_iter().map(|p| BrowseDir { name: p.display().to_string(), path: p.display().to_string() }).collect()));
    }
    let path = PathBuf::from(&q.path);
    if !path.is_absolute() {
        return Err(ApiError(StatusCode::BAD_REQUEST, "Path must be absolute".into()));
    }
    if !st.is_allowed(&path) {
        return Err(ApiError(StatusCode::FORBIDDEN, format!("Browsing {} is not allowed on this server", path.display())));
    }
    tokio::task::spawn_blocking(move || {
        let rd = std::fs::read_dir(&path).map_err(|e| ApiError(StatusCode::FORBIDDEN, format!("Cannot read {}: {e}", path.display())))?;
        let pseudo = scanner::pseudo_fs_mounts();
        let mut dirs: Vec<BrowseDir> = rd
            .filter_map(Result::ok)
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .map(|e| e.path())
            .filter(|p| !pseudo.contains(p))
            .filter_map(|p| {
                let name = p.file_name()?.to_str()?.to_string();
                Some(BrowseDir { name, path: p.to_str()?.to_string() })
            })
            .collect();
        dirs.sort_by_cached_key(|d| (d.name.starts_with('.'), d.name.to_lowercase()));
        Ok(Json(dirs))
    })
    .await
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
}
