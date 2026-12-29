//! Scheduled rescans: at a time of day, on a day of the week, or a fixed interval after the last
//! scan finished.

use crate::web::AppState;
use chrono::{DateTime, Datelike, Duration as ChronoDuration, Local, NaiveDateTime, NaiveTime, TimeZone, Weekday};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Schedule {
    /// Every day at this local time.
    Daily(NaiveTime),
    /// Every week on this day at this local time.
    Weekly(Weekday, NaiveTime),
    /// This long after the last scan finished.
    Every(Duration),
}

impl fmt::Display for Schedule {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Schedule::Daily(t) => write!(f, "daily at {}", t.format("%H:%M")),
            Schedule::Weekly(d, t) => write!(f, "weekly on {} at {}", day_name(*d), t.format("%H:%M")),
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
    /// The form `parse` accepts: `03:00`, `mon 03:00`, `90m`, `6h`, `1d`.
    pub fn spec(&self) -> String {
        match self {
            Schedule::Daily(t) => t.format("%H:%M").to_string(),
            Schedule::Weekly(d, t) => format!("{} {}", day_name(*d)[..3].to_lowercase(), t.format("%H:%M")),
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

    /// When a daily or weekly schedule runs next, strictly after `now`; none for intervals.
    fn next_fixed(&self, now: DateTime<Local>) -> Option<SystemTime> {
        let naive = match *self {
            Schedule::Daily(at) => next_daily_naive(now.naive_local(), at),
            Schedule::Weekly(day, at) => next_weekly_naive(now.naive_local(), day, at),
            Schedule::Every(_) => return None,
        };
        Some(to_local(naive, now))
    }
}

fn day_name(d: Weekday) -> &'static str {
    match d {
        Weekday::Mon => "Monday",
        Weekday::Tue => "Tuesday",
        Weekday::Wed => "Wednesday",
        Weekday::Thu => "Thursday",
        Weekday::Fri => "Friday",
        Weekday::Sat => "Saturday",
        Weekday::Sun => "Sunday",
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
    /// How many folders (the largest) each scan's history summary keeps; 0 turns history off.
    /// None means the default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_folders: Option<usize>,
    /// Browser window title; none means the default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// Scan threads, as `scanner::Threads` writes them (16, 4x); none means the default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scan_threads: Option<String>,
    /// Files and folders marked in the UI, collected for a cleanup.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub marked: Vec<Marked>,
}

/// A file or folder marked in the UI, with its size when it was marked.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Marked {
    /// The full path, as the user knows it (on the host).
    pub path: String,
    pub dir: bool,
    pub size: u64,
    /// Files inside (a folder), or 1.
    pub files: u64,
    /// When it was marked (unix seconds).
    pub added: i64,
}

fn yes() -> bool {
    true
}

impl Default for Settings {
    fn default() -> Self {
        Settings { rescan: None, rescan_path: None, scan_at_startup: true, last_scanned: None, history_folders: None, title: None, scan_threads: None, marked: Vec::new() }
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

/// Parse `HH:MM` (daily, local time), `DAY HH:MM` (weekly, e.g. `mon 03:00` or `monday 03:00`)
/// or an interval such as `90m`, `6h` or `1d`.
pub fn parse(s: &str) -> Result<Schedule, String> {
    let s = s.trim();
    if let Some((day, time)) = s.split_once(char::is_whitespace) {
        let day: Weekday = day.parse().map_err(|_| format!("invalid day {day:?}: use mon, tue, wed, thu, fri, sat or sun"))?;
        return NaiveTime::parse_from_str(time.trim(), "%H:%M")
            .map(|t| Schedule::Weekly(day, t))
            .map_err(|_| format!("invalid time {:?}: use DAY HH:MM, e.g. sun 03:00", time.trim()));
    }
    if s.contains(':') {
        return NaiveTime::parse_from_str(s, "%H:%M")
            .map(Schedule::Daily)
            .map_err(|_| format!("invalid time {s:?}: use HH:MM, e.g. 03:00"));
    }
    let err = || format!("invalid rescan schedule {s:?}: use a time like 03:00, a day and time like sun 03:00, or an interval like 30m, 6h, 1d");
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

/// The first `day` at `at` strictly after `now` (naive local times).
fn next_weekly_naive(now: NaiveDateTime, day: Weekday, at: NaiveTime) -> NaiveDateTime {
    let ahead = (day.num_days_from_monday() + 7 - now.weekday().num_days_from_monday()) % 7;
    let t = (now.date() + ChronoDuration::days(ahead.into())).and_time(at);
    if t > now {
        t
    } else {
        t + ChronoDuration::days(7)
    }
}

fn to_local(mut naive: NaiveDateTime, now: DateTime<Local>) -> SystemTime {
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
    // The next run of a daily or weekly schedule.
    let mut fixed_next: Option<SystemTime> = None;
    // After a failed interval rescan, don't retry before this.
    let mut not_before: Option<SystemTime> = None;
    loop {
        let schedule = state.schedule();
        if schedule != current {
            current = schedule;
            fixed_next = schedule.and_then(|s| s.next_fixed(Local::now()));
            not_before = None;
        }
        let now = SystemTime::now();
        let info = state.rescan_info();
        let due = match schedule {
            None => None,
            Some(Schedule::Daily(_) | Schedule::Weekly(..)) => fixed_next,
            // Measured from the end of the last scan, so a manual scan resets the clock.
            // While a scan runs, the next one is not known yet.
            Some(Schedule::Every(d)) if !info.running => {
                info.last_finished.map(|t| (t + d).max(not_before.unwrap_or(t)))
            }
            Some(Schedule::Every(_)) => None,
        };
        state.set_next_rescan(due);

        if due.is_some_and(|d| d <= now) {
            if let Some(s) = schedule {
                fixed_next = s.next_fixed(Local::now());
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
        assert_eq!(parse("sun 03:00"), Ok(Schedule::Weekly(Weekday::Sun, NaiveTime::from_hms_opt(3, 0, 0).unwrap())));
        assert_eq!(parse("Monday  22:15"), Ok(Schedule::Weekly(Weekday::Mon, NaiveTime::from_hms_opt(22, 15, 0).unwrap())));
        for bad in ["", "25:00", "6", "h", "0h", "6x", "-1h", "sun", "sun 25:00", "xyz 03:00", "sun 6h"] {
            assert!(parse(bad).is_err(), "{bad}");
        }
        assert_eq!(parse("1d").unwrap().to_string(), "every 1d");
        assert_eq!(parse("90m").unwrap().to_string(), "every 90m");
        assert_eq!(parse("03:30").unwrap().to_string(), "daily at 03:30");
        assert_eq!(parse("wed 04:05").unwrap().to_string(), "weekly on Wednesday at 04:05");
        assert_eq!(parse("Friday 04:05").unwrap().spec(), "fri 04:05");
        for spec in ["03:30", "sat 03:30", "90m", "6h", "2d"] {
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
            history_folders: Some(2500),
            title: Some("MyServer01".into()),
            scan_threads: Some("4x".into()),
            marked: vec![Marked { path: "/srv/old.iso".into(), dir: false, size: 4_000_000_000, files: 1, added: 1_767_000_000 }],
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

    #[test]
    fn next_weekly_time() {
        // 2026-12-15 is a Tuesday.
        let at = NaiveTime::from_hms_opt(3, 0, 0).unwrap();
        assert_eq!(next_weekly_naive(dt("2026-12-15 01:00"), Weekday::Tue, at), dt("2026-12-15 03:00"));
        assert_eq!(next_weekly_naive(dt("2026-12-15 03:00"), Weekday::Tue, at), dt("2026-12-22 03:00"));
        assert_eq!(next_weekly_naive(dt("2026-12-15 12:00"), Weekday::Wed, at), dt("2026-12-16 03:00"));
        assert_eq!(next_weekly_naive(dt("2026-12-15 12:00"), Weekday::Mon, at), dt("2026-12-21 03:00"));
        assert_eq!(next_weekly_naive(dt("2026-12-31 12:00"), Weekday::Sun, at), dt("2027-01-03 03:00"));
    }
}
