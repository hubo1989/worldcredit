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

default_timeout="${WC_UI_DEFAULT_TEST_TIMEOUT:-240}"
max_timeout="${WC_UI_MAX_TEST_TIMEOUT:-600}"
destination_timeout="${WC_UI_DESTINATION_TIMEOUT:-120}"
test_iterations="${WC_UI_TEST_ITERATIONS:-1}"
disable_animations="${WC_UI_DISABLE_ANIMATIONS:-1}"
preboot_settle_seconds="${WC_UI_PREBOOT_SETTLE_SECONDS:-5}"
collect_diagnostics="${WC_UI_COLLECT_DIAGNOSTICS:-never}"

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

validate_int_range() {
  local name="$1" value="$2" min="$3" max="$4"
  case "$value" in
    ''|*[!0-9]*|0[0-9]*)
      echo "$name must be an integer between $min and $max: $value" >&2
      exit 1
      ;;
  esac
  if [ "${#value}" -gt 9 ] || [ "$value" -lt "$min" ] || [ "$value" -gt "$max" ]; then
    echo "$name must be between $min and $max: $value" >&2
    exit 1
  fi
}

validate_timeout WC_UI_DEFAULT_TEST_TIMEOUT "$default_timeout"
validate_timeout WC_UI_MAX_TEST_TIMEOUT "$max_timeout"
if [ "$max_timeout" -lt "$default_timeout" ]; then
  echo "WC_UI_MAX_TEST_TIMEOUT ($max_timeout) must be >= WC_UI_DEFAULT_TEST_TIMEOUT ($default_timeout)" >&2
  exit 1
fi
validate_int_range WC_UI_DESTINATION_TIMEOUT "$destination_timeout" 10 600
validate_int_range WC_UI_TEST_ITERATIONS "$test_iterations" 1 5
validate_int_range WC_UI_PREBOOT_SETTLE_SECONDS "$preboot_settle_seconds" 0 60

case "$disable_animations" in
  0|1) ;;
  *)
    echo "WC_UI_DISABLE_ANIMATIONS must be 0 or 1: $disable_animations" >&2
    exit 1
    ;;
esac

case "$collect_diagnostics" in
  never|on-failure) ;;
  *)
    echo "WC_UI_COLLECT_DIAGNOSTICS must be 'never' or 'on-failure': $collect_diagnostics" >&2
    exit 1
    ;;
esac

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
echo "Test config: default_timeout=${default_timeout}s max_timeout=${max_timeout}s destination_timeout=${destination_timeout}s iterations=${test_iterations} disable_animations=${disable_animations}"

# Pre-boot simulator and wait for core services + SpringBoard readiness before testing.
xcrun simctl bootstatus "$device_id" -b

prep_log="$artifacts/simulator-prep.log"
: > "$prep_log"

wait_for_springboard() {
  local attempts=0
  while [ "$attempts" -lt 30 ]; do
    if xcrun simctl spawn "$device_id" launchctl list com.apple.SpringBoard >>"$prep_log" 2>&1; then
      echo "SpringBoard ready after ${attempts}s" >>"$prep_log"
      return 0
    fi
    attempts=$((attempts + 1))
    sleep 1
  done
  echo "Warning: SpringBoard did not report ready within 30s; continuing." | tee -a "$prep_log" >&2
  return 0
}

configure_disposable_simulator() {
  # Only mutate simulator defaults on disposable devices created by this script.
  if [ "$owns_device" != true ] || [ "$disable_animations" != "1" ]; then
    return 0
  fi
  {
    echo "Configuring disposable simulator preferences (reduce motion + disable keyboard popups)..."
    xcrun simctl spawn "$device_id" defaults write com.apple.Accessibility ReduceMotionEnabled -int 1 || true
    xcrun simctl spawn "$device_id" defaults write com.apple.Preferences KeyboardAutocorrection -bool NO || true
    xcrun simctl spawn "$device_id" defaults write com.apple.Preferences KeyboardPrediction -bool NO || true
    xcrun simctl spawn "$device_id" defaults write com.apple.Preferences KeyboardShowPredictionBar -bool NO || true
    xcrun simctl spawn "$device_id" defaults write com.apple.Preferences KeyboardCheckSpelling -bool NO || true
    xcrun simctl spawn "$device_id" defaults write com.apple.Preferences KeyboardCapsLock -bool NO || true
    xcrun simctl spawn "$device_id" defaults write com.apple.Preferences KeyboardPeriodShortcut -bool NO || true
    xcrun simctl spawn "$device_id" defaults write com.apple.Preferences KeyboardAllowPaddle -bool NO || true
    xcrun simctl spawn "$device_id" defaults write com.apple.Preferences DidShowContinuousPathIntroduction -bool YES || true
    xcrun simctl spawn "$device_id" defaults write com.apple.Preferences UIKeyboardDidShowInternationalInfoIntroduction -bool YES || true
  } >>"$prep_log" 2>&1
}

wait_for_springboard
configure_disposable_simulator
if [ "$owns_device" = true ] && [ "$preboot_settle_seconds" -gt 0 ]; then
  sleep "$preboot_settle_seconds"
fi

xcodebuild_args=(
  test
  -project ios/WorldCredit.xcodeproj
  -scheme WorldCredit
  -destination "platform=iOS Simulator,id=$device_id"
  -destination-timeout "$destination_timeout"
  -parallel-testing-enabled NO
  -collect-test-diagnostics "$collect_diagnostics"
  -test-timeouts-enabled YES
  -default-test-execution-time-allowance "$default_timeout"
  -maximum-test-execution-time-allowance "$max_timeout"
  -derivedDataPath "$derived_data"
  -resultBundlePath "$artifacts/results.xcresult"
  "SYMROOT=$derived_data/Build/Products"
  "OBJROOT=$derived_data/Build/Intermediates.noindex"
  CODE_SIGN_IDENTITY=-
)

if [ "$test_iterations" -gt 1 ]; then
  xcodebuild_args+=(
    -retry-tests-on-failure
    -test-iterations "$test_iterations"
    -test-repetition-relaunch-enabled YES
  )
fi

set +e
xcodebuild "${xcodebuild_args[@]}" > "$artifacts/xcodebuild.log" 2>&1
test_status=$?
set -e

if [ -d "$artifacts/results.xcresult" ]; then
  xcrun xcresulttool get test-results summary --path "$artifacts/results.xcresult" \
    > "$artifacts/xcresult-summary.json" 2>/dev/null || true
fi

if [ -f "$artifacts/xcodebuild.log" ]; then
  grep -E "Test Case '.*' (passed|failed)|Test Suite '.*' (passed|failed)|\*\* TEST (SUCCEEDED|FAILED) \*\*" \
    "$artifacts/xcodebuild.log" > "$artifacts/test-summary.txt" || true
fi

if [ "$test_status" -ne 0 ]; then
  {
    echo "=== WorldCredit iOS Test Failure Summary (exit=${test_status}) ==="
    echo "Result bundle: $artifacts/results.xcresult"
    echo "Full log:      $artifacts/xcodebuild.log"
    echo ""
    echo "--- Failed cases / errors ---"
    grep -nE "Test Case '.*' failed|failed \(|error:|Assertion Failure|Exceeded|timed out|TEST FAILED|Testing failed:" \
      "$artifacts/xcodebuild.log" | tail -n 120 || true
  } > "$artifacts/failure-summary.txt"

  cat "$artifacts/failure-summary.txt" >&2
  echo "" >&2
  echo "--- Last 80 lines of xcodebuild.log ---" >&2
  tail -80 "$artifacts/xcodebuild.log" >&2
  exit "$test_status"
fi

tail -15 "$artifacts/xcodebuild.log"
