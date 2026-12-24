#!/usr/bin/env bash
# Build the latest signed WorldCredit iOS IPA and publish it to the local OTA server
# exposed publicly via Tailscale Funnel (https://<tailscale-domain>:10000).
#
# Usage:
#   bash ios/scripts/publish-ota.sh [--skip-build --ipa /path/to/WorldCredit.ipa]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${IOS_DIR}/.." && pwd)"

OTA_DIR="${OTA_DIR:-$HOME/Library/Application Support/worldcredit-ota}"
OTA_PORT="${OTA_PORT:-8899}"
OTA_FUNNEL_PORT="${OTA_FUNNEL_PORT:-10000}"
TEAM_ID="${TEAM_ID:-27LU47J28S}"
EXPORT_METHOD="${EXPORT_METHOD:-development}"
LAUNCH_AGENT_LABEL="com.chunfenshijie.worldcredit-ota"
LAUNCH_AGENT_PLIST="$HOME/Library/LaunchAgents/${LAUNCH_AGENT_LABEL}.plist"
SKIP_BUILD=0
PROVIDED_IPA=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    --ipa)
      PROVIDED_IPA="$2"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

mkdir -p "${OTA_DIR}"

# Resolve Tailscale DNS name dynamically (fall back to known domain if CLI unavailable)
TS_DNS=""
if command -v tailscale >/dev/null 2>&1; then
  TS_DNS="$(tailscale status --json 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin).get("Self",{}).get("DNSName","").rstrip("."))' 2>/dev/null || true)"
fi
TS_DNS="${TS_DNS:-m4-pro.tailc81e73.ts.net}"
PUBLIC_BASE_URL="https://${TS_DNS}:${OTA_FUNNEL_PORT}"

# Compute build version (YYYYMMDD.<seq>), incrementing if built multiple times today
TODAY="$(date +%Y%m%d)"
SEQ=1
if [[ -f "${OTA_DIR}/metadata.json" ]]; then
  PREV_VER="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("build_version",""))' "${OTA_DIR}/metadata.json" 2>/dev/null || true)"
  if [[ "${PREV_VER}" == "${TODAY}."* ]]; then
    PREV_SEQ="${PREV_VER#${TODAY}.}"
    if [[ "${PREV_SEQ}" =~ ^[0-9]+$ ]]; then
      SEQ=$((PREV_SEQ + 1))
    fi
  fi
fi
BUILD_VERSION="${BUILD_VERSION:-${TODAY}.${SEQ}}"

WORK_TMP="$(mktemp -d "${TMPDIR:-/tmp}/worldcredit-ota-build.XXXXXX")"
cleanup() {
  rm -rf "${WORK_TMP}"
}
trap cleanup EXIT

IPA_SOURCE=""
if [[ "${SKIP_BUILD}" -eq 1 ]]; then
  IPA_SOURCE="${PROVIDED_IPA:-${OTA_DIR}/WorldCredit.ipa}"
  if [[ ! -f "${IPA_SOURCE}" ]]; then
    echo "ERROR: --skip-build specified but IPA not found: ${IPA_SOURCE}" >&2
    exit 1
  fi
  echo "==> Skipping build, reusing IPA: ${IPA_SOURCE}"
else
  echo "==> Generating Xcode project via xcodegen..."
  (cd "${IOS_DIR}" && xcodegen generate)

  ARCHIVE_PATH="${WORK_TMP}/WorldCredit.xcarchive"
  EXPORT_DIR="${WORK_TMP}/export"
  EXPORT_OPTIONS="${WORK_TMP}/ExportOptions.plist"

  cat > "${EXPORT_OPTIONS}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>${EXPORT_METHOD}</string>
  <key>teamID</key>
  <string>${TEAM_ID}</string>
  <key>signingStyle</key>
  <string>automatic</string>
  <key>compileBitcode</key>
  <false/>
  <key>stripSwiftSymbols</key>
  <true/>
</dict>
</plist>
EOF

  echo "==> Archiving WorldCredit (CURRENT_PROJECT_VERSION=${BUILD_VERSION})..."
  xcodebuild archive \
    -project "${IOS_DIR}/WorldCredit.xcodeproj" \
    -scheme WorldCredit \
    -configuration Release \
    -destination "generic/platform=iOS" \
    -archivePath "${ARCHIVE_PATH}" \
    CURRENT_PROJECT_VERSION="${BUILD_VERSION}" \
    -allowProvisioningUpdates

  echo "==> Exporting signed IPA (${EXPORT_METHOD})..."
  xcodebuild -exportArchive \
    -archivePath "${ARCHIVE_PATH}" \
    -exportPath "${EXPORT_DIR}" \
    -exportOptionsPlist "${EXPORT_OPTIONS}" \
    -allowProvisioningUpdates

  IPA_SOURCE="${EXPORT_DIR}/WorldCredit.ipa"
  if [[ ! -f "${IPA_SOURCE}" ]]; then
    IPA_SOURCE="$(find "${EXPORT_DIR}" -maxdepth 1 -name '*.ipa' | head -n 1)"
  fi
  if [[ -z "${IPA_SOURCE}" || ! -f "${IPA_SOURCE}" ]]; then
    echo "ERROR: Failed to locate exported .ipa in ${EXPORT_DIR}" >&2
    exit 1
  fi
fi

# Atomically stage IPA and server script into OTA_DIR
if [[ "$(cd "$(dirname "${IPA_SOURCE}")" && pwd)/$(basename "${IPA_SOURCE}")" != "$(cd "${OTA_DIR}" && pwd)/WorldCredit.ipa" ]]; then
  cp "${IPA_SOURCE}" "${OTA_DIR}/WorldCredit.ipa.tmp"
  mv -f "${OTA_DIR}/WorldCredit.ipa.tmp" "${OTA_DIR}/WorldCredit.ipa"
fi

cp "${SCRIPT_DIR}/ota-server.py" "${OTA_DIR}/ota-server.py.tmp"
chmod 755 "${OTA_DIR}/ota-server.py.tmp"
mv -f "${OTA_DIR}/ota-server.py.tmp" "${OTA_DIR}/ota-server.py"

# Extract IPA & Git metadata into metadata.json
echo "==> Updating metadata.json..."
python3 - "${OTA_DIR}/WorldCredit.ipa" "${OTA_DIR}/metadata.json" "${REPO_ROOT}" "${EXPORT_METHOD}" <<'PYEOF'
import datetime
import json
import os
import plistlib
import subprocess
import sys
import zipfile

ipa_path, meta_path, repo_root, export_method = sys.argv[1:5]

def git_cmd(*args):
    try:
        return subprocess.check_output(
            ["git", "-C", repo_root, *args],
            stderr=subprocess.DEVNULL,
            text=True,
        ).strip()
    except Exception:
        return ""

bundle_id = "com.chunfenshijie.worldcredit"
short_version = "1.0.0"
build_version = "1"
app_name = "WorldCredit"
team_name = "Chengdu Chunfenshijie Technology Co.,Ltd."
team_id = "27LU47J28S"
devices = 0
expires_at = ""

with zipfile.ZipFile(ipa_path, "r") as z:
    info_entries = [n for n in z.namelist() if n.endswith(".app/Info.plist") and n.count("/") == 2]
    if info_entries:
        info = plistlib.loads(z.read(info_entries[0]))
        bundle_id = info.get("CFBundleIdentifier", bundle_id)
        short_version = info.get("CFBundleShortVersionString", short_version)
        build_version = info.get("CFBundleVersion", build_version)
        app_name = info.get("CFBundleDisplayName") or info.get("CFBundleName") or app_name

    mp_entries = [n for n in z.namelist() if n.endswith(".app/embedded.mobileprovision") and n.count("/") == 2]
    if mp_entries:
        raw = z.read(mp_entries[0])
        s = raw.find(b"<?xml")
        e = raw.find(b"</plist>") + 8
        if s >= 0 and e > s:
            mp = plistlib.loads(raw[s:e])
            team_name = mp.get("TeamName", team_name)
            tids = mp.get("TeamIdentifier") or []
            if tids:
                team_id = tids[0]
            devices = len(mp.get("ProvisionedDevices") or [])
            exp = mp.get("ExpirationDate")
            if isinstance(exp, datetime.datetime):
                expires_at = exp.strftime("%Y-%m-%d")

recent_raw = git_cmd("log", "-n", "5", "--pretty=format:%h %s")
recent_commits = [line for line in recent_raw.splitlines() if line.strip()]

meta = {
    "app_name": app_name,
    "bundle_id": bundle_id,
    "short_version": short_version,
    "build_version": build_version,
    "built_at": datetime.datetime.now().strftime("%Y-%m-%d %H:%M"),
    "git_branch": git_cmd("rev-parse", "--abbrev-ref", "HEAD") or "main",
    "git_sha": git_cmd("rev-parse", "--short", "HEAD"),
    "git_subject": git_cmd("log", "-1", "--pretty=format:%s"),
    "recent_commits": recent_commits,
    "ipa_size_bytes": os.path.getsize(ipa_path),
    "signing_team": f"{team_name} ({team_id})",
    "signing_method": export_method,
    "provisioned_devices": devices,
    "profile_expires_at": expires_at,
}

tmp_path = meta_path + ".tmp"
with open(tmp_path, "w", encoding="utf-8") as fh:
    json.dump(meta, fh, ensure_ascii=False, indent=2)
os.replace(tmp_path, meta_path)
print(json.dumps(meta, ensure_ascii=False, indent=2))
PYEOF

# Install/update LaunchAgent so ota-server.py runs persistently across reboots
PYTHON_BIN="$(command -v python3)"
mkdir -p "$HOME/Library/LaunchAgents"
cat > "${LAUNCH_AGENT_PLIST}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${LAUNCH_AGENT_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${PYTHON_BIN}</string>
        <string>${OTA_DIR}/ota-server.py</string>
        <string>--bind</string>
        <string>127.0.0.1</string>
        <string>--port</string>
        <string>${OTA_PORT}</string>
        <string>--directory</string>
        <string>${OTA_DIR}</string>
        <string>--public-base-url</string>
        <string>${PUBLIC_BASE_URL}</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/tmp/worldcredit-ota.log</string>
    <key>StandardErrorPath</key>
    <string>/tmp/worldcredit-ota.log</string>
</dict>
</plist>
EOF

echo "==> Reloading LaunchAgent ${LAUNCH_AGENT_LABEL}..."
UID_NUM="$(id -u)"
launchctl bootout "gui/${UID_NUM}/${LAUNCH_AGENT_LABEL}" 2>/dev/null || true
launchctl bootstrap "gui/${UID_NUM}" "${LAUNCH_AGENT_PLIST}"
launchctl kickstart -k "gui/${UID_NUM}/${LAUNCH_AGENT_LABEL}"

# Expose OTA service publicly on Tailscale Funnel dedicated port (without exposing port 443 services)
if command -v tailscale >/dev/null 2>&1; then
  echo "==> Configuring Tailscale Funnel on ${PUBLIC_BASE_URL} -> http://127.0.0.1:${OTA_PORT}..."
  tailscale funnel --bg --https="${OTA_FUNNEL_PORT}" "http://127.0.0.1:${OTA_PORT}"
fi

echo "==> Verifying local health..."
sleep 1
curl -fsS "http://127.0.0.1:${OTA_PORT}/health"
echo ""
echo "==> Done! Public OTA install page: ${PUBLIC_BASE_URL}/"
