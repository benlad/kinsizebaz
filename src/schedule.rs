//! Scheduled rescans: at a time of day, or a fixed interval after the last scan finished.

use crate::web::AppState;
use chrono::{DateTime, Duration as ChronoDuration, Local, NaiveDateTime, NaiveTime, TimeZone};
use std::fmt;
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

/// Run forever, starting a rescan of the last scanned folder whenever one is due.
pub async fn run(state: Arc<AppState>, schedule: Schedule) {
    let mut daily_next = match schedule {
        Schedule::Daily(at) => Some(next_daily(Local::now(), at)),
        Schedule::Every(_) => None,
    };
    // After a failed interval rescan, don't retry before this.
    let mut not_before: Option<SystemTime> = None;
    loop {
        let now = SystemTime::now();
        let info = state.rescan_info();
        let due = match schedule {
            Schedule::Daily(_) => daily_next,
            // Measured from the end of the last scan, so a manual scan resets the clock.
            // While a scan runs, the next one is not known yet.
            Schedule::Every(d) if !info.running => info.last_finished.map(|t| (t + d).max(not_before.unwrap_or(t))),
            Schedule::Every(_) => None,
        };
        state.set_next_rescan(due);

        if due.is_some_and(|d| d <= now) {
            if let Schedule::Daily(at) = schedule {
                daily_next = Some(next_daily(Local::now(), at));
            }
            match (&info.root, info.running) {
                (Some(root), false) => {
                    println!("Scheduled rescan of {}", root.display());
                    if let Err(e) = crate::web::begin_scan(&state, root.clone(), true) {
                        eprintln!("Scheduled rescan of {} failed: {}", root.display(), e.1);
                        if let Schedule::Every(d) = schedule {
                            not_before = Some(now + d);
                        }
                    }
                }
                (Some(_), true) => println!("Scheduled rescan skipped: a scan is already running"),
                (None, _) => {} // nothing scanned yet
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
            _ = state.scan_changed.notified() => {}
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
    }

    #[test]
    fn next_daily_time() {
        let at = NaiveTime::from_hms_opt(3, 0, 0).unwrap();
        assert_eq!(next_daily_naive(dt("2026-12-15 01:00"), at), dt("2026-12-15 03:00"));
        assert_eq!(next_daily_naive(dt("2026-12-15 03:00"), at), dt("2026-12-16 03:00"));
        assert_eq!(next_daily_naive(dt("2026-12-31 22:00"), at), dt("2027-01-01 03:00"));
    }
}
