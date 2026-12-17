#!/usr/bin/env bash
# Release KinSizeBaz: set the version, test, commit, tag and push.
# Pushing the tag makes GitHub Actions test again and publish the Docker image as
# X.Y.Z, X.Y and latest (see .github/workflows/docker.yml).
#
# Usage: scripts/release.sh [--dry-run] [--no-test] [-y] VERSION [SUMMARY]
#   VERSION    the new version, such as 0.4.0, or patch, minor or major to bump the current one
#   SUMMARY    one line for the tag message, such as "sortable tables, window title";
#              asked for when left out
#   --dry-run  do the checks, the version change and the tests, show what would be
#              committed, then put everything back
#   --no-test  skip cargo test (CI still runs it before publishing)
#   -y         don't ask before committing and pushing
set -euo pipefail

dry_run=false
run_tests=true
assume_yes=false
args=()
for a in "$@"; do
    case "$a" in
        --dry-run) dry_run=true ;;
        --no-test) run_tests=false ;;
        -y | --yes) assume_yes=true ;;
        -h | --help) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        -*) echo "Unknown option $a (see --help)" >&2; exit 2 ;;
        *) args+=("$a") ;;
    esac
done
if [ ${#args[@]} -lt 1 ] || [ ${#args[@]} -gt 2 ]; then
    echo "Usage: $0 [--dry-run] [--no-test] [-y] VERSION [SUMMARY]  (see --help)" >&2
    exit 2
fi
want=${args[0]}
summary=${args[1]:-}

die() { echo "release: $*" >&2; exit 1; }
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"

# ---- the version ----
current=$(sed -n 's/^version = "\(.*\)"$/\1/p' Cargo.toml | head -n1)
[[ $current =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || die "can't read the version in Cargo.toml"
major=${BASH_REMATCH[1]} minor=${BASH_REMATCH[2]} patch=${BASH_REMATCH[3]}
case "$want" in
    patch) version="$major.$minor.$((patch + 1))" ;;
    minor) version="$major.$((minor + 1)).0" ;;
    major) version="$((major + 1)).0.0" ;;
    *) version=${want#v} ;;
esac
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "version must look like 1.2.3 (or patch, minor, major), not '$want'"
tag="v$version"
# Releasing the version Cargo.toml already has is fine (it was bumped by hand); going back is not.
if [ "$version" != "$current" ] && [ "$(printf '%s\n%s\n' "$current" "$version" | sort -V | tail -n1)" != "$version" ]; then
    die "$version is older than the current version $current"
fi

# ---- the repository ----
branch=$(git rev-parse --abbrev-ref HEAD)
[ "$branch" = main ] || die "on branch '$branch': switch to main first"
git diff --quiet && git diff --cached --quiet || die "there are uncommitted changes: commit or stash them first"
untracked=$(git ls-files --others --exclude-standard)
[ -z "$untracked" ] || echo "Note: untracked files are left out of the release:"$'\n'"$untracked"$'\n'
git rev-parse -q --verify "refs/tags/$tag" >/dev/null && die "tag $tag already exists"
echo "Checking origin..."
git fetch -q origin main --tags
[ "$(git rev-list --count HEAD..origin/main)" = 0 ] || die "origin/main has commits that main doesn't: pull first"
git ls-remote --exit-code --tags origin "refs/tags/$tag" >/dev/null 2>&1 && die "tag $tag already exists on origin"

last=$(git describe --tags --abbrev=0 --match 'v*' 2>/dev/null || true)
echo
echo "Release $tag (Cargo.toml has $current)"
if [ -n "$last" ]; then
    echo "Commits since $last:"
    git log --oneline --no-decorate "$last..HEAD" | sed 's/^/  /'
fi
echo

if [ -z "$summary" ] && ! $dry_run; then
    read -r -p "One-line summary for the tag (such as 'sortable tables, window title'): " summary
fi
message="$tag"
[ -z "$summary" ] || message="$tag: $summary"

# ---- set the version, put it back if anything below fails ----
committed=false
restore() {
    if ! $committed; then
        git checkout -q -- Cargo.toml Cargo.lock
    fi
}
trap restore EXIT

if [ "$version" != "$current" ]; then
    # Only the [package] version: the first "version =" line.
    awk -v v="$version" '!done && /^version = "/ { print "version = \"" v "\""; done = 1; next } { print }' \
        Cargo.toml >Cargo.toml.tmp && mv Cargo.toml.tmp Cargo.toml
    # Updates kinsizebaz's own entry in Cargo.lock, nothing else.
    cargo update --workspace --offline -q 2>/dev/null || cargo update --workspace -q
    grep -A1 '^name = "kinsizebaz"$' Cargo.lock | grep -q "^version = \"$version\"$" ||
        die "Cargo.lock did not get version $version"
fi

if $run_tests; then
    echo "Running cargo test..."
    cargo test --quiet || die "tests failed: nothing was committed"
fi

echo
git --no-pager diff --stat
echo "Commit:  Release $version"
echo "Tag:     $message"
echo "Push:    main and $tag to origin"

if $dry_run; then
    echo
    echo "Dry run: putting Cargo.toml and Cargo.lock back; nothing was committed, tagged or pushed."
    exit 0
fi

if ! $assume_yes; then
    read -r -p "Commit, tag and push? [y/N] " ok
    [[ $ok =~ ^[Yy] ]] || { echo "Stopped: nothing was committed."; exit 1; }
fi

if [ "$version" != "$current" ]; then
    git commit -q -m "Release $version" -- Cargo.toml Cargo.lock
fi
committed=true
git tag -a "$tag" -m "$message"
# Both or neither: a tag without its commit on main (or the reverse) would be confusing.
git push --atomic origin main "$tag"

repo=$(git remote get-url origin | sed -E 's#^(git@|https://)github\.com[:/]##; s#\.git$##')
echo
echo "Released $tag. GitHub Actions is now testing and publishing the image:"
echo "  https://github.com/$repo/actions"
echo "  ghcr.io/$repo:$version, :${version%.*} and :latest"
