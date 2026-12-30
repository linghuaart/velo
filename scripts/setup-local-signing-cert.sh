#!/usr/bin/env bash
set -euo pipefail

CERT_NAME="Velo Local Sign"
LOGIN_KEYCHAIN="${HOME}/Library/Keychains/login.keychain-db"

usage() {
  cat <<'EOF'
Usage: ./scripts/setup-local-signing-cert.sh [options]

Opt-in helper to create a persistent self-signed "Velo Local Sign" code-signing
certificate in your macOS login Keychain. When Velo is signed with a stable
identity across local builds, macOS keeps your Full Disk Access permission intact
instead of resetting TCC on every rebuild.

Options:
  --check     Read-only check for "Velo Local Sign" or other valid signing identities.
  -h, --help  Show this help message.

To remove the certificate later:
  Open "Keychain Access", search for "Velo Local Sign" in "login", and delete it.
EOF
}

list_identities() {
  if ! command -v security >/dev/null 2>&1; then
    echo "macOS 'security' CLI not found." >&2
    return 1
  fi
  security find-identity -v -p codesigning 2>/dev/null || true
}

check_identities() {
  local identities
  identities="$(list_identities)"

  local has_velo=0
  local has_other=0

  if printf '%s\n' "$identities" | grep -Fq "\"${CERT_NAME}\""; then
    has_velo=1
  fi

  if printf '%s\n' "$identities" | grep -Eq '"(Developer ID Application:|Apple Development:)'; then
    has_other=1
  fi

  if [[ "$has_velo" -eq 1 ]]; then
    echo "OK: Found \"${CERT_NAME}\" in Keychain."
  else
    echo "INFO: \"${CERT_NAME}\" is not currently present in Keychain."
  fi

  if [[ "$has_other" -eq 1 ]]; then
    echo "OK: Found an existing Apple signing identity:"
    printf '%s\n' "$identities" | grep -E '"(Developer ID Application:|Apple Development:)' || true
  fi

  if [[ "$has_velo" -eq 0 && "$has_other" -eq 0 ]]; then
    echo "No valid code-signing identities found. Run ./scripts/setup-local-signing-cert.sh (without --check) to create \"${CERT_NAME}\"."
  fi
}

if [[ $# -gt 1 ]]; then
  echo "Too many arguments." >&2
  usage >&2
  exit 1
fi

case "${1:-}" in
  -h|--help)
    usage
    exit 0
    ;;
  --check)
    check_identities
    exit 0
    ;;
  "")
    ;;
  *)
    echo "Unknown option: $1" >&2
    usage >&2
    exit 1
    ;;
esac

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This script only supports macOS." >&2
  exit 1
fi

if [[ -x /usr/bin/openssl ]]; then
  OPENSSL_BIN="/usr/bin/openssl"
else
  OPENSSL_BIN="$(command -v openssl || true)"
fi

if [[ -z "$OPENSSL_BIN" ]]; then
  echo "Required command not found: openssl" >&2
  exit 1
fi

if ! command -v security >/dev/null 2>&1; then
  echo "Required command not found: security" >&2
  exit 1
fi

existing="$(list_identities)"
if printf '%s\n' "$existing" | grep -Fq "\"${CERT_NAME}\""; then
  echo "\"${CERT_NAME}\" already exists and is valid in your Keychain. Nothing to do."
  exit 0
fi

cat <<EOF
This will create a persistent self-signed code-signing certificate:
  Common Name : ${CERT_NAME}
  Keychain    : ${LOGIN_KEYCHAIN}
  Validity    : 3650 days (RSA 2048, Code Signing EKU)

It is used only so local builds of Velo keep a stable TCC identity across updates.
EOF

read -r -p "Proceed? [y/N] " reply
case "${reply}" in
  [yY]|[yY][eE][sS])
    ;;
  *)
    echo "Aborted. Keychain was not modified."
    exit 0
    ;;
esac

TMPDIR_CERT="$(mktemp -d "${TMPDIR:-/tmp}/velo-local-sign.XXXXXX")"
trap 'rm -rf "$TMPDIR_CERT"' EXIT

CFG_FILE="${TMPDIR_CERT}/openssl.cnf"
KEY_FILE="${TMPDIR_CERT}/key.pem"
CRT_FILE="${TMPDIR_CERT}/cert.pem"
P12_FILE="${TMPDIR_CERT}/cert.p12"

cat >"$CFG_FILE" <<EOF
[ req ]
distinguished_name = req_distinguished_name
x509_extensions = codesign_ext
prompt = no

[ req_distinguished_name ]
CN = ${CERT_NAME}

[ codesign_ext ]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = codeSigning
subjectKeyIdentifier = hash
EOF

P12_PASS="$("$OPENSSL_BIN" rand -hex 24)"

"$OPENSSL_BIN" req -x509 -newkey rsa:2048 -nodes \
  -keyout "$KEY_FILE" \
  -out "$CRT_FILE" \
  -days 3650 \
  -config "$CFG_FILE" >/dev/null 2>&1

PKCS12_ARGS=(-export -inkey "$KEY_FILE" -in "$CRT_FILE" -out "$P12_FILE" -name "$CERT_NAME" -passout "pass:${P12_PASS}")
if "$OPENSSL_BIN" version 2>/dev/null | grep -Eq '^OpenSSL [3-9]'; then
  PKCS12_ARGS+=(-legacy)
fi

"$OPENSSL_BIN" pkcs12 "${PKCS12_ARGS[@]}" >/dev/null 2>&1

security import "$P12_FILE" \
  -k "$LOGIN_KEYCHAIN" \
  -P "$P12_PASS" \
  -T /usr/bin/codesign >/dev/null

security add-trusted-cert -d -r trustRoot -k "$LOGIN_KEYCHAIN" "$CRT_FILE"

echo "Created and trusted \"${CERT_NAME}\" in ${LOGIN_KEYCHAIN}."
echo "Verify anytime with: ./scripts/setup-local-signing-cert.sh --check"
