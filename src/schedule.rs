//! Scheduled rescans: at a time of day, or a fixed interval after the last scan finished.

use crate::web::AppState;
use chrono::{DateTime, Duration as ChronoDuration, Local, NaiveDateTime, NaiveTime, TimeZone};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Schedule {
    /// Every day at this local time.
    Daily(NaiveTime),
    /// This long after the last scan finished.
    Every(Duration),
}

impl fmt::Display for Schedule {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Schedule::Daily(t) => write!(f, "daily at {}", t.format("%H:%M")),
            Schedule::Every(d) => {
                let m = d.as_secs() / 60;
                if m % 1440 == 0 {
                    write!(f, "every {}d", m / 1440)
                } else if m % 60 == 0 {
                    write!(f, "every {}h", m / 60)
                } else {
                    write!(f, "every {m}m")
                }
            }
        }
    }
}

impl Schedule {
    /// The form `parse` accepts: `03:00`, `90m`, `6h`, `1d`.
    pub fn spec(&self) -> String {
        match self {
            Schedule::Daily(t) => t.format("%H:%M").to_string(),
            Schedule::Every(d) => {
                let m = d.as_secs() / 60;
                if m % 1440 == 0 {
                    format!("{}d", m / 1440)
                } else if m % 60 == 0 {
                    format!("{}h", m / 60)
                } else {
                    format!("{m}m")
                }
            }
        }
    }
}

/// Settings changed from the UI, saved as JSON.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Settings {
    /// Rescan schedule as `parse` accepts it; none means off.
    #[serde(default)]
    pub rescan: Option<String>,
    /// Folder to rescan; none means the last scanned folder.
    #[serde(default)]
    pub rescan_path: Option<PathBuf>,
    /// While a schedule is on, scan its folder when the server starts.
    #[serde(default = "yes")]
    pub scan_at_startup: bool,
    /// The folder scanned most recently, so "last scanned folder" survives a restart.
    #[serde(default)]
    pub last_scanned: Option<PathBuf>,
}

fn yes() -> bool {
    true
}

impl Default for Settings {
    fn default() -> Self {
        Settings { rescan: None, rescan_path: None, scan_at_startup: true, last_scanned: None }
    }
}

/// `$XDG_CONFIG_HOME/kinsizebaz/settings.json`, else `~/.config/kinsizebaz/settings.json`.
pub fn default_settings_path() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").filter(|v| !v.is_empty()).map(|h| PathBuf::from(h).join(".config")))?;
    Some(base.join("kinsizebaz").join("settings.json"))
}

impl Settings {
    /// A missing file gives the defaults; an unreadable or invalid one is reported and ignored.
    pub fn load(path: &Path) -> Settings {
        match std::fs::read_to_string(path) {
            Ok(text) => serde_json::from_str(&text).unwrap_or_else(|e| {
                eprintln!("Ignoring invalid settings file {}: {e}", path.display());
                Settings::default()
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Settings::default(),
            Err(e) => {
                eprintln!("Cannot read settings file {}: {e}", path.display());
                Settings::default()
            }
        }
    }

    /// Write atomically (temporary file, then rename).
    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_string_pretty(self).map_err(std::io::Error::other)? + "\n")?;
        std::fs::rename(&tmp, path)
    }

    pub fn schedule(&self) -> Option<Schedule> {
        let spec = self.rescan.as_deref()?;
        parse(spec)
            .map_err(|e| eprintln!("Ignoring saved rescan schedule: {e}"))
            .ok()
    }
}

/// Parse `HH:MM` (daily, local time) or an interval such as `90m`, `6h` or `1d`.
pub fn parse(s: &str) -> Result<Schedule, String> {
    let s = s.trim();
    if s.contains(':') {
        return NaiveTime::parse_from_str(s, "%H:%M")
            .map(Schedule::Daily)
            .map_err(|_| format!("invalid time {s:?}: use HH:MM, e.g. 03:00"));
    }
    let err = || format!("invalid rescan schedule {s:?}: use a time like 03:00 or an interval like 30m, 6h, 1d");
    let unit = s.chars().last().ok_or_else(err)?;
    let mult = match unit {
        'm' => 60,
        'h' => 3600,
        'd' => 86400,
        _ => return Err(err()),
    };
    let n: u64 = s[..s.len() - 1].trim().parse().map_err(|_| err())?;
    if n == 0 {
        return Err("the rescan interval must be at least 1m".into());
    }
    Ok(Schedule::Every(Duration::from_secs(n * mult)))
}

/// The first `at` strictly after `now` (naive local times).
fn next_daily_naive(now: NaiveDateTime, at: NaiveTime) -> NaiveDateTime {
    let today = now.date().and_time(at);
    if today > now {
        today
    } else {
        today + ChronoDuration::days(1)
    }
}

fn next_daily(now: DateTime<Local>, at: NaiveTime) -> SystemTime {
    let mut naive = next_daily_naive(now.naive_local(), at);
    // A time that is skipped by a DST change happens an hour later that day.
    for _ in 0..3 {
        if let Some(t) = Local.from_local_datetime(&naive).earliest() {
            return t.into();
        }
        naive += ChronoDuration::hours(1);
    }
    SystemTime::from(now) + Duration::from_secs(86400)
}

/// Run forever, starting a rescan whenever one is due. The schedule is read from `state` on
/// every round, so it can be changed (or turned off) while this runs.
pub async fn run(state: Arc<AppState>) {
    let mut current: Option<Schedule> = None;
    let mut daily_next: Option<SystemTime> = None;
    // After a failed interval rescan, don't retry before this.
    let mut not_before: Option<SystemTime> = None;
    loop {
        let schedule = state.schedule();
        if schedule != current {
            current = schedule;
            daily_next = match schedule {
                Some(Schedule::Daily(at)) => Some(next_daily(Local::now(), at)),
                _ => None,
            };
            not_before = None;
        }
        let now = SystemTime::now();
        let info = state.rescan_info();
        let due = match schedule {
            None => None,
            Some(Schedule::Daily(_)) => daily_next,
            // Measured from the end of the last scan, so a manual scan resets the clock.
            // While a scan runs, the next one is not known yet.
            Some(Schedule::Every(d)) if !info.running => {
                info.last_finished.map(|t| (t + d).max(not_before.unwrap_or(t)))
            }
            Some(Schedule::Every(_)) => None,
        };
        state.set_next_rescan(due);

        if due.is_some_and(|d| d <= now) {
            if let Some(Schedule::Daily(at)) = schedule {
                daily_next = Some(next_daily(Local::now(), at));
            }
            match (info.target, info.running) {
                (Some(target), false) => {
                    println!("Scheduled rescan of {}", target.display());
                    if let Err(e) = crate::web::begin_scan(&state, target.clone(), true) {
                        eprintln!("Scheduled rescan of {} failed: {}", target.display(), e.1);
                        if let Some(Schedule::Every(d)) = schedule {
                            not_before = Some(now + d);
                        }
                    }
                }
                (Some(_), true) => println!("Scheduled rescan skipped: a scan is already running"),
                (None, _) => {} // nothing to rescan yet
            }
            continue;
        }
        // Short ticks keep the wall clock honest across suspend and clock changes.
        let wait = due
            .and_then(|d| d.duration_since(now).ok())
            .unwrap_or(Duration::from_secs(30))
            .min(Duration::from_secs(30));
        tokio::select! {
            _ = tokio::time::sleep(wait.max(Duration::from_millis(200))) => {}
            _ = state.wake.notified() => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dt(s: &str) -> NaiveDateTime {
        NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M").unwrap()
    }

    #[test]
    fn parses() {
        assert_eq!(parse("03:00"), Ok(Schedule::Daily(NaiveTime::from_hms_opt(3, 0, 0).unwrap())));
        assert_eq!(parse(" 6h "), Ok(Schedule::Every(Duration::from_secs(6 * 3600))));
        assert_eq!(parse("90m"), Ok(Schedule::Every(Duration::from_secs(5400))));
        assert_eq!(parse("1d"), Ok(Schedule::Every(Duration::from_secs(86400))));
        for bad in ["", "25:00", "6", "h", "0h", "6x", "-1h"] {
            assert!(parse(bad).is_err(), "{bad}");
        }
        assert_eq!(parse("1d").unwrap().to_string(), "every 1d");
        assert_eq!(parse("90m").unwrap().to_string(), "every 90m");
        assert_eq!(parse("03:30").unwrap().to_string(), "daily at 03:30");
        for spec in ["03:30", "90m", "6h", "2d"] {
            assert_eq!(parse(spec).unwrap().spec(), spec);
        }
        assert_eq!(parse("120m").unwrap().spec(), "2h");
    }

    #[test]
    fn settings_round_trip() {
        let dir = std::env::temp_dir().join(format!("ksb-settings-{}", std::process::id()));
        let path = dir.join("sub/settings.json");
        assert_eq!(Settings::load(&path), Settings::default());
        let s = Settings {
            rescan: Some("6h".into()),
            rescan_path: Some("/srv".into()),
            scan_at_startup: false,
            last_scanned: Some("/home".into()),
        };
        s.save(&path).unwrap();
        assert_eq!(Settings::load(&path), s);
        assert_eq!(s.schedule(), Some(Schedule::Every(Duration::from_secs(6 * 3600))));
        // Files from before scan_at_startup existed get it switched on.
        std::fs::write(&path, r#"{"rescan": "03:00"}"#).unwrap();
        assert!(Settings::load(&path).scan_at_startup);
        std::fs::write(&path, "not json").unwrap();
        assert_eq!(Settings::load(&path), Settings::default());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn next_daily_time() {
        let at = NaiveTime::from_hms_opt(3, 0, 0).unwrap();
        assert_eq!(next_daily_naive(dt("2026-12-15 01:00"), at), dt("2026-12-15 03:00"));
        assert_eq!(next_daily_naive(dt("2026-12-15 03:00"), at), dt("2026-12-16 03:00"));
        assert_eq!(next_daily_naive(dt("2026-12-31 22:00"), at), dt("2027-01-01 03:00"));
    }
}
