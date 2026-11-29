#!/usr/bin/env bash
# Use a disposable simulator by default; never erase an existing device.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
artifacts="${WC_UI_ARTIFACT_DIR:-}"
if [ -z "$artifacts" ]; then
  artifacts="$(mktemp -d "${TMPDIR:-/tmp}/worldcredit-ui.XXXXXX")"
fi
mkdir -p "$artifacts"
artifacts="$(cd "$artifacts" && pwd)"
derived_data="${WC_UI_DERIVED_DATA_DIR:-$artifacts/DerivedData}"

device_id="${WC_UI_DEVICE_ID:-}"
owns_device=false
cleanup() {
  if [ "$owns_device" = true ] && [ -n "$device_id" ]; then
    if ! xcrun simctl shutdown "$device_id" >/dev/null 2>&1; then
      echo "Could not shut down test simulator: $device_id" >&2
    fi
    if ! xcrun simctl delete "$device_id" >/dev/null 2>&1; then
      echo "Could not delete test simulator: $device_id" >&2
    fi
  fi
}
trap cleanup EXIT

cd "$repo_root"
command -v xcodegen >/dev/null
# Xcode resolves the revision-pinned remote GRDB dependency via WorldCreditCore.
if [ -e "$artifacts/results.xcresult" ]; then
  echo "Refusing to overwrite an existing result bundle: $artifacts/results.xcresult" >&2
  exit 1
fi

default_timeout="${WC_UI_DEFAULT_TEST_TIMEOUT:-120}"
max_timeout="${WC_UI_MAX_TEST_TIMEOUT:-300}"
validate_timeout() {
  local name="$1" value="$2"
  case "$value" in
    ''|*[!0-9]*|0*)
      echo "$name must be a positive integer: $value" >&2
      exit 1
      ;;
  esac
  if [ "${#value}" -gt 9 ]; then
    echo "$name is too large: $value" >&2
    exit 1
  fi
  if [ "$value" -lt 60 ]; then
    echo "$name must be >= 60 (XCTest executionTimeAllowance floor): $value" >&2
    exit 1
  fi
}
validate_timeout WC_UI_DEFAULT_TEST_TIMEOUT "$default_timeout"
validate_timeout WC_UI_MAX_TEST_TIMEOUT "$max_timeout"
if [ "$max_timeout" -lt "$default_timeout" ]; then
  echo "WC_UI_MAX_TEST_TIMEOUT ($max_timeout) must be >= WC_UI_DEFAULT_TEST_TIMEOUT ($default_timeout)" >&2
  exit 1
fi

xcodegen generate --spec ios/project.yml
if [ -z "$device_id" ]; then
  device_type="${WC_UI_DEVICE_TYPE:-com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro}"
  sim_runtime="${WC_UI_SIM_RUNTIME:-com.apple.CoreSimulator.SimRuntime.iOS-27-0}"
  device_types="$(xcrun simctl list devicetypes)"
  if ! grep -Fq -- "($device_type)" <<<"$device_types"; then
    echo "Device type not available: $device_type" >&2
    printf '%s\n' "$device_types" >&2
    exit 1
  fi
  runtimes="$(xcrun simctl list runtimes available)"
  runtime_tokens="$(tr ' \t' '\n' <<<"$runtimes")"
  if ! grep -Fxq -- "$sim_runtime" <<<"$runtime_tokens"; then
    echo "Runtime not available: $sim_runtime" >&2
    printf '%s\n' "$runtimes" >&2
    exit 1
  fi
  device_id="$(xcrun simctl create 'WorldCredit UI Verification' "$device_type" "$sim_runtime")"
  owns_device=true
fi
printf '%s\n' "$device_id" > "$artifacts/device-id.txt"
echo "Simulator: $device_id"
echo "Artifacts: $artifacts"
xcrun simctl bootstatus "$device_id" -b

xcodebuild test -project ios/WorldCredit.xcodeproj -scheme WorldCredit \
  -destination "platform=iOS Simulator,id=$device_id" \
  -parallel-testing-enabled NO \
  -collect-test-diagnostics never \
  -test-timeouts-enabled YES \
  -default-test-execution-time-allowance "$default_timeout" \
  -maximum-test-execution-time-allowance "$max_timeout" \
  -derivedDataPath "$derived_data" \
  -resultBundlePath "$artifacts/results.xcresult" \
  "SYMROOT=$derived_data/Build/Products" \
  "OBJROOT=$derived_data/Build/Intermediates.noindex" \
  CODE_SIGN_IDENTITY=- \
  > "$artifacts/xcodebuild.log" 2>&1 || {
    tail -80 "$artifacts/xcodebuild.log" >&2
    exit 1
  }
tail -15 "$artifacts/xcodebuild.log"
