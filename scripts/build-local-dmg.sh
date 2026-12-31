#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
APP_DIR="${REPO_ROOT}/cardinal"
BUNDLES="app,dmg"
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: ./scripts/build-local-dmg.sh [options]

Build a local macOS Velo.app (and DMG) with automatic stable code-signing resolution.

Options:
  --dry-run     Print resolved signing identity, bundle target, and config JSON without building.
  --app-only    Build only Velo.app (--bundles app) instead of app,dmg.
  -h, --help    Show this help message.

Environment variables:
  VELO_SIGNING_IDENTITY   Override signing identity explicitly (e.g. "Velo Local Sign" or "-").
  CARGO_BUILD_JOBS        Cargo parallel build jobs (default: 2).

Signing identity priority:
  1. $VELO_SIGNING_IDENTITY (if set and non-empty)
  2. First valid "Developer ID Application:" in Keychain
  3. First valid "Apple Development:" in Keychain
  4. "Velo Local Sign" in Keychain
  5. "-" (ad-hoc fallback)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --app-only)
      BUNDLES="app"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-2}"

detect_keychain_identity() {
  local prefix="$1"
  local identities="$2"
  printf '%s\n' "$identities" \
    | sed -nE 's/.*"(.*)"/\1/p' \
    | grep -F "$prefix" \
    | head -n 1 || true
}

IDENTITY=""
IDENTITY_SOURCE=""

if [[ -n "${VELO_SIGNING_IDENTITY:-}" ]]; then
  IDENTITY="$VELO_SIGNING_IDENTITY"
  IDENTITY_SOURCE="env:VELO_SIGNING_IDENTITY"
else
  KEYCHAIN_OUTPUT=""
  if command -v security >/dev/null 2>&1; then
    KEYCHAIN_OUTPUT="$(security find-identity -v -p codesigning 2>/dev/null || true)"
  fi

  for candidate in "Developer ID Application:" "Apple Development:" "Velo Local Sign"; do
    match="$(detect_keychain_identity "$candidate" "$KEYCHAIN_OUTPUT")"
    if [[ -n "$match" ]]; then
      IDENTITY="$match"
      IDENTITY_SOURCE="keychain:${candidate}"
      break
    fi
  done
fi

if [[ -z "$IDENTITY" ]]; then
  IDENTITY="-"
  IDENTITY_SOURCE="fallback:adhoc"
  echo "Note: No signing identity found (using ad-hoc '-'). Run ./scripts/setup-local-signing-cert.sh once for permanent local signing so macOS never resets Full Disk Access across builds."
fi

CONFIG_JSON="$(python3 -c '
import json, sys
print(json.dumps({
    "bundle": {
        "createUpdaterArtifacts": False,
        "macOS": {
            "signingIdentity": sys.argv[1],
        },
    }
}, ensure_ascii=False))
' "$IDENTITY")"

BUNDLE_ROOT="${CARGO_TARGET_DIR:-${APP_DIR}/src-tauri/target}/release/bundle"
if [[ ! -d "${BUNDLE_ROOT}/macos/Velo.app" && -d "${REPO_ROOT}/target/release/bundle/macos/Velo.app" ]]; then
  BUNDLE_ROOT="${REPO_ROOT}/target/release/bundle"
fi
APP_BUNDLE="${BUNDLE_ROOT}/macos/Velo.app"
DMG_DIR="${BUNDLE_ROOT}/dmg"

echo "Signing identity : ${IDENTITY} (${IDENTITY_SOURCE})"
echo "Bundle targets   : ${BUNDLES}"
echo "CARGO_BUILD_JOBS : ${CARGO_BUILD_JOBS}"
echo "Bundle root      : ${BUNDLE_ROOT}"
echo "Config override  : ${CONFIG_JSON}"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "Dry run complete — no build executed."
  exit 0
fi

cd "$APP_DIR"
CARGO_BUILD_JOBS="$CARGO_BUILD_JOBS" npm run tauri build -- \
  --bundles "$BUNDLES" \
  --config "$CONFIG_JSON"

BUNDLE_ROOT="${CARGO_TARGET_DIR:-${APP_DIR}/src-tauri/target}/release/bundle"
if [[ ! -d "${BUNDLE_ROOT}/macos/Velo.app" && -d "${REPO_ROOT}/target/release/bundle/macos/Velo.app" ]]; then
  BUNDLE_ROOT="${REPO_ROOT}/target/release/bundle"
fi
APP_BUNDLE="${BUNDLE_ROOT}/macos/Velo.app"
DMG_DIR="${BUNDLE_ROOT}/dmg"

if [[ ! -d "$APP_BUNDLE" ]]; then
  echo "Expected app bundle not found: ${APP_BUNDLE}" >&2
  exit 1
fi

echo "Verifying code signature on ${APP_BUNDLE}..."
codesign --verify --deep --strict "$APP_BUNDLE"
echo "App artifact : ${APP_BUNDLE}"
echo "Code signature summary:"
codesign -dv --verbose=2 "$APP_BUNDLE" 2>&1 | grep -E '^(Identifier|Signature|Authority|TeamIdentifier)=' || true

if [[ "$BUNDLES" == *"dmg"* ]]; then
  shopt -s nullglob
  dmg_files=("${DMG_DIR}"/*.dmg)
  shopt -u nullglob
  if [[ ${#dmg_files[@]} -eq 0 ]]; then
    echo "Warning: No DMG files found in ${DMG_DIR}" >&2
  else
    for dmg in "${dmg_files[@]}"; do
      dmg_size="$(du -h "$dmg" | awk '{print $1}')"
      dmg_sha="$(shasum -a 256 "$dmg" | awk '{print $1}')"
      echo "DMG artifact : ${dmg}"
      echo "DMG size     : ${dmg_size}"
      echo "SHA-256      : ${dmg_sha}"
    done
  fi
fi
