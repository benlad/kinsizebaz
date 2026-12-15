//! HTTP API and embedded web UI.

use crate::scanner::{self, Node, Progress};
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
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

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
}

pub struct AppState {
    args: Args,
    slot: RwLock<ScanSlot>,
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
            }),
        }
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
    })
}

#[derive(Deserialize)]
struct ScanReq {
    path: String,
}

async fn start_scan(State(st): State<Shared>, Json(req): Json<ScanReq>) -> Result<Json<serde_json::Value>, ApiError> {
    let id = begin_scan(&st, PathBuf::from(req.path.trim()))?;
    Ok(Json(json!({ "id": id })))
}

/// Validate `path` and start scanning it in the background, replacing any previous scan.
pub fn begin_scan(st: &Shared, path: PathBuf) -> Result<u64, ApiError> {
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
        s.tree = None;
        s.id
    };

    let st = st.clone();
    let opts = st.args.scan_options();
    tokio::task::spawn_blocking(move || {
        let result = scanner::scan(&path, &opts, &progress);
        let mut s = st.slot.write().unwrap();
        if s.id != id {
            return; // superseded by a newer scan
        }
        s.elapsed = s.started.elapsed();
        match result {
            Ok(tree) => {
                s.tree = Some(Arc::new(tree));
                s.state = if progress.cancel.load(Relaxed) { ScanState::Cancelled } else { ScanState::Done };
            }
            Err(e) => {
                s.state = ScanState::Failed;
                s.error = Some(e.to_string());
            }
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
