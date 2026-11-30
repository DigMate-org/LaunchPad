#!/bin/sh
set -eu

# Cross-compiles the zero-dependency static bot-ssh-relay binaries for all 5 supported platforms
# and writes checksums.txt + manifest.json into the output directory.

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
OUT_DIR="${1:-${OUT_DIR:-$REPO_ROOT/relay-bin}}"
RELAY_VERSION="${BOT_RELAY_VERSION:-${BOT_IMAGE_TAG:-dev}}"
BUILT_AT="${BOT_RELAY_BUILT_AT:-$(date -u '+%Y-%m-%dT%H:%M:%SZ')}"

if ! command -v go >/dev/null 2>&1; then
  echo "error: go compiler not found in PATH" >&2
  exit 1
fi

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    echo "error: neither sha256sum nor shasum found" >&2
    exit 1
  fi
}

file_size() {
  wc -c < "$1" | tr -d '[:space:]'
}

json_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

mkdir -p "$OUT_DIR"
OUT_DIR="$(CDPATH= cd -- "$OUT_DIR" && pwd)"
chmod 755 "$OUT_DIR"

TMP_CHECKSUMS="$OUT_DIR/.checksums.txt.tmp"
TMP_MANIFEST="$OUT_DIR/.manifest.json.tmp"
: > "$TMP_CHECKSUMS"

printf '{\n  "version": "%s",\n  "built_at": "%s",\n  "binaries": [\n' \
  "$(json_escape "$RELAY_VERSION")" "$(json_escape "$BUILT_AT")" > "$TMP_MANIFEST"

FIRST=1
TARGETS="linux:amd64: linux:arm64: darwin:amd64: darwin:arm64: windows:amd64:.exe"

for SPEC in $TARGETS; do
  GOOS_VAL="$(printf '%s' "$SPEC" | cut -d: -f1)"
  GOARCH_VAL="$(printf '%s' "$SPEC" | cut -d: -f2)"
  EXT_VAL="$(printf '%s' "$SPEC" | cut -d: -f3)"
  PLATFORM="${GOOS_VAL}-${GOARCH_VAL}"
  FILENAME="bot-ssh-relay-${PLATFORM}${EXT_VAL}"
  DEST="$OUT_DIR/$FILENAME"

  (
    cd "$REPO_ROOT/relay"
    CGO_ENABLED=0 GOOS="$GOOS_VAL" GOARCH="$GOARCH_VAL" \
      go build -trimpath -ldflags="-s -w -X main.version=${RELAY_VERSION}" -o "$DEST" .
  )
  chmod 755 "$DEST"

  SHA="$(sha256_file "$DEST")"
  SIZE="$(file_size "$DEST")"
  printf '%s  %s\n' "$SHA" "$FILENAME" >> "$TMP_CHECKSUMS"

  if [ "$FIRST" -eq 0 ]; then
    printf ',\n' >> "$TMP_MANIFEST"
  fi
  FIRST=0
  printf '    {"platform": "%s", "os": "%s", "arch": "%s", "filename": "%s", "size": %s, "sha256": "%s"}' \
    "$PLATFORM" "$GOOS_VAL" "$GOARCH_VAL" "$FILENAME" "$SIZE" "$SHA" >> "$TMP_MANIFEST"
done

printf '\n  ]\n}\n' >> "$TMP_MANIFEST"

mv "$TMP_CHECKSUMS" "$OUT_DIR/checksums.txt"
mv "$TMP_MANIFEST" "$OUT_DIR/manifest.json"
chmod 644 "$OUT_DIR/checksums.txt" "$OUT_DIR/manifest.json"
echo "Built bot-ssh-relay binaries in $OUT_DIR (version=$RELAY_VERSION)"
