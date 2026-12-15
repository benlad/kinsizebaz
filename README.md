# KinSizeBaz

A disk space analyzer for Linux in the spirit of TreeSize, written in Rust with a web UI.

- Parallel scanner (rayon). Symlinks are not followed and hard links are counted once.
- Pseudo filesystems (proc, sysfs, cgroup, ...) are found in `/proc/self/mountinfo` and skipped.
- Expandable folder tree with size, % of parent, size on disk, file and folder counts, newest modification.
- Browse for the folder to scan in a lazily loaded folder tree.
- Live view while scanning: folder totals and treemap grow as the scan runs.
- Strata view: folders as hills (width = size), file age as layers, from recently used at the
  surface to untouched for years deep down. Hover to drill a core sample, click to dig in, and use
  "Hide files not used in…" and "Hide files used in the last…" to see how much space old (or
  recent) files take. Age is the later of
  access and change time, so it is only as fresh as the mount's `atime` setting allows.
- Squarified treemap (click to drill down, Backspace to go up), file-type breakdown, largest files.
- Ring chart (sunburst): the folder in the centre and four levels around it, each segment's angle
  its share of its parent. Click a segment to centre it, click the centre to go up.
- A single self-contained binary: the UI is compiled in.

![Folder tree and treemap](docs/screenshots/treemap.png)

![Ring chart: the folder in the centre, each ring one level deeper](docs/screenshots/rings.png)

![Strata view: file age as layers](docs/screenshots/strata.png)

<details>
<summary>More screenshots</summary>

![File types](docs/screenshots/file-types.png)

![Largest files](docs/screenshots/largest-files.png)

</details>

## Run locally

```sh
cargo run --release
# open http://127.0.0.1:8080
```

Linux only: the build fails on other platforms by design.

## Options

| Flag | Env | Default | Meaning |
|---|---|---|---|
| `--bind` | `KSB_BIND` | `127.0.0.1:8080` | Listen address |
| `--roots` | `KSB_ROOTS` | (any) | Comma-separated folders that may be scanned |
| `--exclude` | `KSB_EXCLUDE` | | Extra folders to skip |
| `--one-file-system` | `KSB_ONE_FILE_SYSTEM` | off | Don't cross mount points |
| `--scan` | `KSB_SCAN` | | Folder to scan at startup |
| `--rescan` | `KSB_RESCAN` | | Rescan the last scanned folder daily at a local time (`03:00`), weekly on a day at a local time (`sun 03:00`), or at an interval after the last scan ended (`30m`, `6h`, `1d`). Overrides, and locks, the schedule set in the UI |
| `--config` | `KSB_CONFIG` | `~/.config/kinsizebaz/settings.json` | Where settings changed in the UI are saved |

Rescans can also be scheduled from the UI (**Schedule** button, the footer, or right-click a
folder). That schedule is saved in the settings file. With **Scan at startup** (on by default), the
server scans the schedule's folder, or the last scanned one, when it starts, so results are
ready after a restart.

During a scheduled rescan the previous results stay on screen until the new scan
finishes, and are kept if it is cancelled or fails. Results are held in memory only,
so a restart needs a new scan (combine `--scan` and `--rescan` for an always-current view).

The UI can list every file name the server can read, so keep it on localhost
or set `--roots` when exposing it.

## Docker

Images for amd64 and arm64 are published at `ghcr.io/benlad/kinsizebaz`.
Get [docker-compose.yml](docker-compose.yml), then:

```sh
TZ=Europe/London docker compose up -d
# open http://127.0.0.1:8080 and scan /host
```

or without compose:

```sh
docker run -d --name kinsizebaz -p 127.0.0.1:8080:8080 \
  -v /:/host:ro -v kinsizebaz-data:/data -e TZ=Europe/London \
  --restart unless-stopped ghcr.io/benlad/kinsizebaz:latest
```

- The host's `/` is mounted read-only at `/host`; only `/host` may be scanned.
- Settings from the UI (rescan schedule, last folder) are saved in the `/data` volume.
- Set `TZ` so a daily or weekly rescan time means your local time (the default is UTC).
- Any option can be set by its environment variable, for example `KSB_RESCAN=03:00`.

Tags: `latest` and `1.2.3` / `1.2` for releases (git tags `v*`), `edge` for the
latest commit on `main`.

To build the image from source instead:

```sh
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

## API

| Method | Path | Description |
|---|---|---|
| GET | `/api/config` | Suggested roots, platform capabilities |
| POST | `/api/scan` `{"path": "..."}` | Start a scan (replaces the current one) |
| POST | `/api/scan/cancel` | Cancel; partial results are kept |
| GET | `/api/status` | Progress counters and state |
| GET | `/api/browse?path=/abs/dir` | Subfolders of a folder, for the folder picker (no path: starting points) |
| GET | `/api/live?path=&depth=2&limit=200` | Folder totals so far while a scan runs (top 3 levels, folders only) |
| GET | `/api/schedule` | Rescan schedule, next rescan time, where settings are saved |
| PUT | `/api/schedule` `{"rescan": "03:00", "path": "/srv"}` | Change the schedule (`rescan` as for `--rescan`; `rescan: null` turns it off, `path: null` means last scanned folder) |
| POST | `/api/rescan` | Rescan now, keeping current results until it finishes |
| GET | `/api/node?path=a/b&depth=1&limit=1000&min_frac=0` | Subtree, children sorted by size |
| GET | `/api/top?path=&limit=100` | Largest files |
| GET | `/api/strata?path=&limit=40&sub=12` | Subfolders with bytes and files per age band (last used), for the Strata view |
| GET | `/api/extensions?path=&limit=100` | Size per file extension |

`path` is relative to the scanned root, `/`-separated.

## License

MIT, see [LICENSE](LICENSE).
