# KinSizeBaz

A disk space analyzer for Linux in the spirit of TreeSize, written in Rust with a web UI.

- Parallel scanner (rayon). Symlinks are not followed and hard links are counted once.
- Pseudo filesystems (proc, sysfs, cgroup, ...) are found in `/proc/self/mountinfo` and skipped.
- Expandable folder tree with size, % of parent, change since an earlier scan, size on disk, file
  and folder counts, newest modification. Click a column header to sort by it (largest first by default).
  Where a drive starts (the top folder, and any other drive mounted inside it, such as `/pool`), the
  % column shows how much of that drive the folder takes, with a drive icon; hover for the drive's
  size and free space.
- Browse for the folder to scan in a lazily loaded folder tree.
- Live view while scanning: every tab shows what there is, with a banner saying where it comes
  from. Folder totals, treemap (2D and 3D), rings, file types, largest files, strata and scatter grow as the
  scan runs (scatter's ages are estimates); History and Changes show the saved scans; where the
  previous results of the same folder have more detail (scatter, the deepest strata level), they
  are shown until the scan finishes.
- Strata view: folders as hills (width = size), file age as layers, from recently used at the
  surface to untouched for years deep down. Hover to drill a core sample, click to dig in, and use
  "Hide files not used in…" and "Hide files used in the last…" to see how much space old (or
  recent) files take. Switch it to 3D to turn the hills into a landscape cut open at the front,
  the layers on the cut face and the youngest layer left on top: hiding old or recent files
  erodes it, bringing the layers below to the surface. Age is the later of access and change
  time, so it is only as fresh as the mount's `atime` setting allows.
- Scatter view: a folder's subfolders and files as bubbles, placed by when they were last used
  (across) and how many files they hold or their average file size (up), sized by disk space.
  Big bubbles on the right, in the "not used for over a year" area, are the cleanup candidates.
- Squarified treemap (click to drill down, Backspace to go up), file-type breakdown, largest files.
- Ring chart (sunburst): the folder in the centre and four levels around it, each segment's angle
  its share of its parent. Click a segment to centre it, click the centre to go up. Switch it
  to 3D to raise the rings into blocks you can turn and zoom, their height showing size, level
  or number of files.
- 3D treemap: switch the treemap to 3D and it rises into a city (and sinks back flat on the way to
  2D). Each subfolder is a platform with its contents standing on it, four levels deep; footprint
  is size, and height is size, number of files, or flat. Drag to turn, right-drag to move, scroll
  to zoom, and click a block to fly into it (Backspace goes up). Uses Three.js and WebGL, loaded
  only when 3D is first shown.
- Scan history: after each scan, a summary of its largest folders is kept (see
  [Scan history](#scan-history)). The **Changes** tab lists the folders that grew or shrank most
  since an earlier scan, and the **History** tab charts a folder's size over time, stacked by its
  largest subfolders.
- Marked: right-click a file or folder in any view (the folder tree, Treemap, Rings, Strata,
  Scatter, Largest files, Changes) and choose **Add to Marked** to collect what you might delete.
  The **Marked** tab lists them with their total size (a file inside a marked folder counts once),
  and gives the list as CSV or as a bash script that deletes them. The script lists everything
  first, has a `--dry-run`, will only run from a terminal, and deletes nothing until you type
  `DELETE`. KinSizeBaz itself never deletes anything: the list is kept with the settings.
- A single self-contained binary: the UI is compiled in.

![The treemap rising from 2D into 3D, folders as platforms with what they hold standing on them, and back](docs/screenshots/treemap-3d.gif)

![The ring chart turning from 2D into 3D and back](docs/screenshots/rings-3d.gif)

![Strata view: file age as layers](docs/screenshots/strata.png)

![Scatter: each subfolder placed by when its files were last used, sized by its size](docs/screenshots/scatter.png)

![Changes since an earlier scan, and the Change column in the folder tree](docs/screenshots/changes.png)

![History: a folder's size over time, stacked by its largest subfolders](docs/screenshots/history.png)

<details>
<summary>More screenshots</summary>

![Largest files](docs/screenshots/largest-files.png)

![File types](docs/screenshots/file-types.png)

![Saved scans: the list above the History chart, for comparing and deleting scans](docs/screenshots/saved-scans.png)

![Folder tree and treemap](docs/screenshots/treemap.png)

![Ring chart: the folder in the centre, each ring one level deeper](docs/screenshots/rings.png)

</details>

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
  -v /:/host:ro -v "$PWD/data:/data" -e TZ=Europe/London \
  --restart unless-stopped ghcr.io/benlad/kinsizebaz:latest
```

- The host's `/` is mounted read-only at `/host`; only `/host` may be scanned. The image sets
  `KSB_HOST_ROOT=/host`, so the UI shows and copies paths as they are on the host (`/media`, not
  `/host/media`), and you enter them that way too. Options such as `KSB_EXCLUDE` and `KSB_SCAN`
  still take the container's paths (`/host/var/lib/docker`).
- Settings from the UI (rescan schedule, last folder) and the scan history are saved in
  `/data`, which both examples mount from `./data` on the host (`settings.json` and `history/`).
  Without a mount there, they are lost when the container is removed.
- Set `TZ` so a daily or weekly rescan time means your local time (the default is UTC).
- Any [option](#options) can be set by its environment variable, for example `KSB_RESCAN=03:00`.

Tags: `latest`, and `1.2.3` / `1.2` for each release (git tags `v*`).

To build the image from source instead:

```sh
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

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
| `--host-root` | `KSB_HOST_ROOT` | (none; `/host` in the image) | Where the host's `/` is mounted in a container. Paths in the UI and the API are then the host's (`/media`, not `/host/media`) |
| `--exclude` | `KSB_EXCLUDE` | | Extra folders to skip |
| `--one-file-system` | `KSB_ONE_FILE_SYSTEM` | off | Don't cross mount points |
| `--scan-threads` | `KSB_SCAN_THREADS` | 4 per core (16–64) | Folders and files read at once: a number (`16`) or so many per core (`4x`). Disks answer faster with many requests queued. Overrides, and locks, the setting in the UI |
| `--scan` | `KSB_SCAN` | | Folder to scan at startup |
| `--rescan` | `KSB_RESCAN` | | Rescan the last scanned folder daily at a local time (`03:00`), weekly on a day at a local time (`sun 03:00`), or at an interval after the last scan ended (`30m`, `6h`, `1d`). Overrides, and locks, the schedule set in the UI |
| `--title` | `KSB_TITLE` | `KinSizeBaz` | Browser window title, such as the server's name (`MyServer01`), to tell servers apart. Overrides, and locks, the title set in the UI |
| `--config` | `KSB_CONFIG` | `~/.config/kinsizebaz/settings.json` | Where settings changed in the UI are saved |

Rescans can also be scheduled from the UI (**Settings** button, the footer, or right-click a
folder). That schedule is saved in the settings file. With **Scan at startup** (on by default), the
server scans the schedule's folder, or the last scanned one, when it starts, so results are
ready after a restart.

To tell servers apart, set a window title such as `MyServer01` under **Window title** in
**Settings**, or with `KSB_TITLE`. It shows in the browser's title bar and tab, and next to
KinSizeBaz at the top of the page.

During a scheduled rescan the previous results stay on screen until the new scan
finishes, and are kept if it is cancelled or fails. Results are held in memory only,
so a restart needs a new scan (combine `--scan` and `--rescan` for an always-current view).

## Scan history

After each complete scan, the server saves a summary of it: the sizes of its 10,000 largest
folders (every folder's parent is always included). That is enough to show what changed, and
how a folder grew, without keeping whole scans. Change the number under **Scan history** in
**Settings**, from 100 to 100,000; 0 turns history off. More folders show changes in smaller
folders, at about 40 bytes per folder per scan.

- Summaries are saved in a `history` folder next to the settings file
  (`~/.config/kinsizebaz/history`, or `/data/history` in Docker), one folder per scanned root.
  Without a settings folder they are kept in memory until the server restarts.
- Every scan from the last 2 days is kept, then one a day for a month, one a week for a year,
  and one a month after that.
- **Saved scans** on the History tab lists the summaries kept for the folder: when, its size,
  files, folders kept and space on disk. Tick scans to delete them, hover one to mark it on the
  chart, or **Compare** to see what changed since it on the Changes tab.
- While a scan runs, the History and Changes tabs, **Saved scans** and the history settings show
  the saved history of the folder being scanned, even before it has results; Changes compares
  its newest saved scan with an earlier one. The scan is added when it finishes. With no results
  at all (after a restart without a startup scan), they show the last scanned folder's history.
- Changes are shown for the deepest folders that explain them: if `/home/ben/Downloads` grew,
  that is listed, not also `/home` and `/home/ben`. The rows add up to the folder's total change.
- Folders too small to be in an earlier summary show as "new" when they are now big enough
  to be recorded.
- If the scan options (`--exclude`, `--one-file-system`) change, the Changes tab says so and the
  History chart marks the scan, since totals can jump for that reason alone.

The UI can list every file name the server can read, so keep it on localhost
or set `--roots` when exposing it.

## API

| Method | Path | Description |
|---|---|---|
| GET | `/api/config` | Suggested roots, platform capabilities, window title |
| PUT | `/api/title` `{"title": "MyServer01"}` | Window title; empty for the default (409 when set with `--title`) |
| POST | `/api/scan` `{"path": "..."}` | Start a scan (replaces the current one) |
| POST | `/api/scan/cancel` | Cancel; partial results are kept |
| GET | `/api/status` | Progress counters and state |
| GET | `/api/browse?path=/abs/dir` | Subfolders of a folder, for the folder picker (no path: starting points) |
| GET | `/api/live?path=&depth=2&limit=200` | Folder totals so far while a scan runs (top 3 levels, folders only) |
| GET | `/api/schedule` | Rescan schedule, next rescan time, where settings are saved |
| PUT | `/api/schedule` `{"rescan": "03:00", "path": "/srv"}` | Change the schedule (`rescan` as for `--rescan`; `rescan: null` turns it off, `path: null` means last scanned folder) |
| POST | `/api/rescan` | Rescan now, keeping current results until it finishes |
| GET | `/api/node?path=a/b&depth=1&limit=1000&min_frac=0&since=&sort=size&order=desc` | Subtree. Children are sorted by `sort` (`size`, `name`, `alloc`, `files`, `dirs`, `mtime`, or `change` with `since`) before `limit` applies; `order` defaults to `asc` for names and `desc` otherwise. With `since` (a summary's unix time, or `last` for the one before the current results), folders get `change` (bytes) or `new` |
| GET | `/api/history/scans` | Stored summaries of the current results' folder, the folders-per-scan setting, where they are saved |
| PUT | `/api/history/settings` `{"folders": 10000}` | Folders kept per summary (100–100000; 0 turns history off) |
| GET | `/api/disk?live=false` | `drives`: the drive the results' folder is on, then each other drive mounted inside it, with `rel` (where it starts), `mount`, `fs_type`, `total`, `free`, `used`, `on_drive` (the folder's bytes on it) and `inner`/`inner_bytes` (drives inside it, not counted). `live=true`: of the running scan so far |
| GET | `/api/history/records` | The stored summaries of the current results' folder: time, size, files, folders kept, bytes on disk |
| DELETE | `/api/history/records` `{"ats": [1797465740]}` | Delete stored summaries of the current results' folder, by time |
| GET | `/api/changes?path=&since=&limit=200` | What changed in a folder since a summary (default: the one before the current results), as the deepest folders that explain it |
| GET | `/api/history?path=&parts=6` | A folder's size in every stored summary, with its largest subfolders' sizes |
| GET | `/api/top?path=&limit=100` | Largest files |
| GET | `/api/strata?path=&limit=40&sub=12` | Subfolders with bytes and files per age band (last used), for the Strata view |
| GET | `/api/scatter?path=&limit=150&min_frac=0.0005` | Subfolders and files with size, file count, the age by which half their bytes were last used, and bytes unused for a year, for the Scatter view |
| GET | `/api/extensions?path=&limit=100` | Size per file extension |

`path` is relative to the scanned root, `/`-separated.

## License

MIT, see [LICENSE](LICENSE).

The 3D views include [Three.js](https://threejs.org) (MIT licence), bundled in
`web/vendor/three.min.js` by `scripts/build-three.sh` with its licence notice kept.
