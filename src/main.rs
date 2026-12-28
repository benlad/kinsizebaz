#[cfg(not(target_os = "linux"))]
compile_error!("KinSizeBaz is a Linux application (it relies on st_blocks, inodes and /proc/self/mountinfo).");

mod history;
mod schedule;
mod scanner;
mod web;

use clap::Parser;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

/// KinSizeBaz: a disk space analyzer with a web UI.
#[derive(Parser, Clone, Debug)]
#[command(version, about)]
pub struct Args {
    /// Address to listen on.
    #[arg(long, env = "KSB_BIND", default_value = "127.0.0.1:8080")]
    pub bind: SocketAddr,

    /// Comma-separated directories that may be scanned. Empty means any directory.
    #[arg(long, env = "KSB_ROOTS", value_delimiter = ',')]
    pub roots: Vec<PathBuf>,

    /// Where the host's root folder is mounted when running in a container (the Docker image
    /// sets /host). Paths are then shown, copied and entered as they are on the host:
    /// /media, not /host/media. Options on the command line still use the container's paths.
    #[arg(long, env = "KSB_HOST_ROOT")]
    pub host_root: Option<PathBuf>,

    /// Comma-separated directories to skip. Pseudo filesystems (/proc, /sys, ...) are always skipped.
    #[arg(long, env = "KSB_EXCLUDE", value_delimiter = ',')]
    pub exclude: Vec<PathBuf>,

    /// Do not cross into other filesystems.
    #[arg(long, env = "KSB_ONE_FILE_SYSTEM")]
    pub one_file_system: bool,

    /// How many folders and files to read at once while scanning: a number such as 16, or so
    /// many per core, such as 4x. Disks answer faster with many requests queued, so more threads
    /// than cores helps. Overrides (and locks) the setting in the UI. [default: 4 per core, 16 to 64]
    #[arg(long, env = "KSB_SCAN_THREADS", value_parser = scanner::Threads::parse)]
    pub scan_threads: Option<scanner::Threads>,

    /// Start scanning this directory at startup.
    #[arg(long, env = "KSB_SCAN")]
    pub scan: Option<PathBuf>,

    /// Rescan the last scanned folder on a schedule: a daily local time such as 03:00,
    /// a weekly day and time such as "sun 03:00", or an interval after the previous scan
    /// finished, such as 30m, 6h or 1d.
    /// Overrides (and locks) the schedule set in the UI.
    #[arg(long, env = "KSB_RESCAN", value_parser = schedule::parse)]
    pub rescan: Option<schedule::Schedule>,

    /// Browser window title, such as the server's name.
    /// Overrides (and locks) the title set in the UI.
    #[arg(long, env = "KSB_TITLE")]
    pub title: Option<String>,

    /// Settings file for options changed in the UI.
    /// [default: $XDG_CONFIG_HOME/kinsizebaz/settings.json or ~/.config/kinsizebaz/settings.json]
    #[arg(long, env = "KSB_CONFIG")]
    pub config: Option<PathBuf>,
}

impl Args {
    pub fn scan_options(&self) -> scanner::ScanOptions {
        scanner::ScanOptions {
            one_file_system: self.one_file_system,
            exclude: self.exclude.iter().filter(|p| !p.as_os_str().is_empty()).cloned().collect(),
            threads: self.scan_threads.map_or(0, scanner::Threads::count),
        }
    }
}

#[tokio::main]
async fn main() {
    let args = Args::parse();
    let settings_path = args.config.clone().or_else(schedule::default_settings_path);
    let settings = settings_path.as_deref().map(schedule::Settings::load).unwrap_or_default();
    let state = Arc::new(web::AppState::new(args.clone(), settings_path, &settings));

    // With a saved schedule and "scan at startup", scan now so results are there after a restart.
    if let Some(path) = args.scan.clone().or_else(|| state.startup_scan_path()) {
        if let Err(e) = web::begin_scan(&state, path.clone(), false) {
            eprintln!("Could not start scan of {}: {}", path.display(), e.1);
        }
    }

    let listener = match tokio::net::TcpListener::bind(args.bind).await {
        Ok(l) => l,
        Err(e) => {
            eprintln!("Could not listen on {}: {e}", args.bind);
            std::process::exit(1);
        }
    };
    println!("KinSizeBaz listening on http://{}", args.bind);
    if let Some(schedule) = state.schedule() {
        println!("Rescanning {schedule}");
    }
    tokio::spawn(schedule::run(state.clone()));

    axum::serve(listener, web::router(state.clone()))
        .with_graceful_shutdown(shutdown_signal())
        .await
        .expect("server error");

    state.cancel_scan();
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    // `docker stop` sends SIGTERM.
    let term = async {
        if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            s.recv().await;
        }
    };
    tokio::select! {
        _ = ctrl_c => {},
        _ = term => {},
    }
}
