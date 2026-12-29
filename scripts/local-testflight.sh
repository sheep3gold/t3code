#!/bin/bash
# usage: local-testflight.sh <basename> [--eas]   (e.g. t3code-20261112)
# Builds the fork iOS app on this Mac and submits it to TestFlight. Log: /tmp/t3code-eas-<ts>.log
# Default is the direct pipeline (expo prebuild + xcodebuild with the cloud-managed certificate,
# same as y4/wenqu). --eas keeps the old eas build --local: it parks a local distribution
# certificate in a temporary keychain for ~30 minutes, which breaks concurrent y4/wenqu exports.
set -uo pipefail
NAME="${1:?usage: local-testflight.sh <basename> [--eas]}"
MODE=direct
[[ "${2:-}" == "--eas" ]] && MODE=eas
# REPO/LOG come from the runner when the LaunchAgent re-execs this script in the GUI session.
REPO="${REPO:-${T3CODE_IOS_REPO:-$HOME/t3code-ios-local}}"
[[ "$REPO" == /* ]] || REPO="$PWD/$REPO"
LOG="${LOG:-/tmp/t3code-eas-$(date +%Y%m%d-%H%M).log}"
export PATH="$HOME/portable-ruby/3.4.5/bin:$HOME/gem-ruby34/bin:$HOME/.nvm/versions/node/v26.13.0/bin:$PATH"
export GEM_HOME="$HOME/gem-ruby34"
export EXPO_NO_CAPABILITY_SYNC=1
# react-native-enriched-markdown's postinstall downloads RaTeX.xcframework from
# GitHub, reachable only through the hy2 proxy. pnpm caches the build result in
# the store, so one offline run replays an empty ios/vendor until someone runs
# `pnpm rebuild react-native-enriched-markdown` with the proxy set.
export https_proxy="${T3_BUILD_PROXY:-http://127.0.0.1:17890}" HTTPS_PROXY="${T3_BUILD_PROXY:-http://127.0.0.1:17890}"
export no_proxy=localhost,127.0.0.1 NO_PROXY=localhost,127.0.0.1
# The same postinstall vendors tree-sitter + grammars via Node fetch (undici),
# which ignores the proxy env unless NODE_USE_ENV_PROXY=1 (Node >= 24).
export NODE_USE_ENV_PROXY=1
EAS="$HOME/.npm/_npx/49551ffe00939648/node_modules/.bin/eas"
[ -x "$EAS" ] || EAS="$(command -v eas)"
TEAM_ID=Q6768H569J
ASC_KEY_PATH="$HOME/.appstoreconnect/private_keys/AuthKey_L5B22BWV65.p8"
ASC_KEY_ID=L5B22BWV65
ASC_ISSUER_ID=9530561c-e298-4fd3-8996-83ac712300bb
# Pin the cloud-managed Apple Distribution certificate: automatic signing otherwise
# prefers whatever local distribution key is in the keychain search list.
CLOUD_CERT=C742144371D2E18B583D669007576C085BA6B3ED
WORK="/tmp/t3code-ios-direct"
GUI_DIR="$HOME/Library/Application Support/t3code-ios"
# xcodebuild derived data stays out of the checkout: apps/mobile's tsconfig includes **/*.ts, so
# the SourcePackages checkouts it leaves behind (clerk-ios ships e2e-tests) fail the typecheck gate.
DERIVED="$HOME/Library/Caches/t3code-ios-local/DerivedData"

# SSH 会话拿不到登录钥匙串里的私钥：codesign 连开发证书都报 errSecInternalComponent，
# 云托管的 Distribution 证书更是只活在钥匙串里。和 y4/wenqu 一样放进一次性 LaunchAgent
# 在 GUI 会话里跑；launchd 起的进程不继承 ssh 的 env，参数和覆盖值要显式写进 runner。
if [[ "${T3CODE_IOS_GUI:-0}" != 1 ]]; then
  LABEL="cn.zxytech.t3code-ios-ipa"
  AGENT="$HOME/Library/LaunchAgents/$LABEL.plist"
  RUNNER="$GUI_DIR/build-runner.sh"
  RESULT="$GUI_DIR/build.exit"
  agent_pid() { /bin/launchctl list | awk -v l="$LABEL" '$3 == l && $1 != "-" { print $1 }'; }
  SCRIPT="${BASH_SOURCE[0]}"; [[ "$SCRIPT" == /* ]] || SCRIPT="$PWD/$SCRIPT"
  args=("$NAME"); [[ "$MODE" == eas ]] && args+=(--eas)
  mkdir -p "$GUI_DIR" "$HOME/Library/LaunchAgents"
  rm -f "$RESULT"; : > "$LOG"
  {
    printf '#!/bin/bash\nexport T3CODE_IOS_GUI=1 REPO=%q LOG=%q\n' "$REPO" "$LOG"
    printf 'export T3_BUILD_PROXY=%q T3_IOS_SIGNING_WAIT_SEC=%q\n' "${T3_BUILD_PROXY:-}" "${T3_IOS_SIGNING_WAIT_SEC:-}"
    printf '/bin/bash %q' "$SCRIPT"; printf ' %q' "${args[@]}"
    printf ' >> %q 2>&1\nprintf "%%s\\n" "$?" > %q\n' "$LOG" "$RESULT"
  } > "$RUNNER"
  chmod 700 "$RUNNER"
  /bin/launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
  /bin/cat > "$AGENT" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$LABEL</string>
<key>ProgramArguments</key><array><string>/bin/bash</string><string>$RUNNER</string></array>
<key>RunAtLoad</key><true/>
</dict></plist>
EOF
  /bin/launchctl bootstrap "gui/$(id -u)" "$AGENT"
  # RunAtLoad 在合盖锁屏的 GUI 会话里有时不触发（y4 2026-12-01 两次实踩）：稍等后补一次
  # kickstart（不带 -k，已跑起的实例不会被重启），再确认进程真的在，不在就立刻报错。
  sleep 2
  [[ -f "$RESULT" ]] || /bin/launchctl kickstart "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
  started=
  for _ in $(seq 1 15); do
    [[ -f "$RESULT" ]] && break
    started=$(agent_pid || true)
    [[ -n "$started" ]] && break
    sleep 2
  done
  if [[ ! -f "$RESULT" && -z "$started" ]]; then
    /bin/launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
    rm -f "$AGENT" "$RUNNER"
    echo "BUILD FAILED: LaunchAgent $LABEL did not start (bootstrap and kickstart both failed); see launchctl print gui/$(id -u)/$LABEL" >&2
    exit 1
  fi
  # 要盖住 prebuild + pod install + archive + 签名锁等待 + 导出上传。release-hub 的
  # post_publish 钩子 3600s 硬超时在更外面，这里先到点才能让外层拿到明确的失败。
  for _ in $(seq 1 1650); do
    [[ -f "$RESULT" ]] && break
    sleep 2
  done
  /bin/launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
  rm -f "$AGENT" "$RUNNER"
  [[ -f "$RESULT" ]] || { echo "BUILD FAILED: timed out building the ipa; see $LOG" >&2; exit 1; }
  /bin/cat "$LOG"
  exit "$(< "$RESULT")"
fi

# The whole Mac shares one signing lane (y4/wenqu export scripts hold it too) so a
# build never exports while another script's EAS keychain is mounted.
LANE="$HOME/Library/Application Support/ios-codesign.lock"
lane_wait="${T3_IOS_SIGNING_WAIT_SEC:-900}"
lane_got=0
release_signing_lane() { (( lane_got )) && rm -rf "$LANE"; lane_got=0; }
acquire_signing_lane() {
  local holder announced=0 deadline=$((SECONDS + lane_wait))
  until mkdir "$LANE" 2>/dev/null; do
    holder=$(cat "$LANE/pid" 2>/dev/null || true)
    if [[ -z "$holder" ]] || ! kill -0 "$holder" 2>/dev/null; then rm -rf "$LANE"; continue; fi
    (( announced )) || { echo "Waiting for the iOS signing lane (pid ${holder}, $(cat "$LANE/holder" 2>/dev/null))" >>"$LOG"; announced=1; }
    (( SECONDS < deadline )) || { echo "WARN: 签名锁 ${lane_wait}s 内没放开，照常继续（云念/问渠的导出可能要等这次构建跑完）" >>"$LOG"; return 1; }
    sleep 10
  done
  echo $$ > "$LANE/pid"; echo t3code > "$LANE/holder"; lane_got=1
}
# An EAS build started by the old script (or killed mid-run) leaves its keychain in the
# search list; exporting while it is there signs with the wrong certificate.
wait_for_eas_keychain() {
  local list announced=0 deadline=$((SECONDS + lane_wait))
  while list=$(security list-keychains -d user) && [[ "$list" == *eas-build-*.keychain* ]]; do
    (( announced )) || { echo "Waiting for the EAS build keychain to leave the search list before export." >>"$LOG"; announced=1; }
    (( SECONDS < deadline )) || { echo "EAS 构建钥匙串 ${lane_wait}s 后仍在搜索列表里，放弃导出；EAS 跑完后重跑。" >>"$LOG"; return 1; }
    sleep 10
  done
}
trap 'release_signing_lane' EXIT

cd "$REPO" || exit 9
rm -rf node_modules
# pnpm's resolver keeps thousands of registry metadata cache files open (4,000+ after a big
# upstream merge); launchd's 2,048 soft limit fails it with EMFILE.
ulimit -n 61440
pnpm install --prefer-offline >>"$LOG" 2>&1 || { echo "EXIT:1 (pnpm install)" >>"$LOG"; tail -5 "$LOG"; exit 1; }

# The relay chain (EAS Workflows) shares this ASC app and consumes build
# numbers too, so a static number in eas.json collides sooner or later. Query
# ASC for max+1 every build; a failed query aborts rather than risking the
# altool silent-rejection (-19232 prints "No errors").
NEXT_BUILD="$(python3 "$REPO/scripts/asc-next-build-number.py" 2>/dev/null || true)"
if [[ ! "$NEXT_BUILD" =~ ^[0-9]+$ ]]; then
  echo "BUILD FAILED: ASC build-number query failed (network or credentials), log: $LOG"
  exit 1
fi
export T3CODE_IOS_BUILD_NUMBER="$NEXT_BUILD"
echo "build number: $NEXT_BUILD (ASC max+1)" >>"$LOG"

cd "$REPO/apps/mobile" || exit 9
IPA="$REPO/$NAME.ipa"

build_ipa_direct() {
  # Mirrors eas.json fork-testflight (extends production). EAS has no variables in its
  # production environment and nothing in the repo reads EAS_BUILD*, so this is the lot.
  export APP_VARIANT=production NODE_ENV=production NODE_OPTIONS=--max-old-space-size=4096
  export SOURCEMAP_FILE=/tmp/t3code-ios-main.jsbundle.map
  export T3CODE_IOS_PERSONAL_TEAM=0 T3CODE_IOS_BUNDLE_ID=com.yangxin.t3code.fork
  export T3CODE_APPLE_TEAM_ID="$TEAM_ID" APPLE_TEAM_ID="$TEAM_ID"
  export EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY=pk_live_Y2xlcmsubGlzdG15YmxvZy5jbiQ
  export EXPO_PUBLIC_CLERK_JWT_TEMPLATE=t3-relay T3CODE_RELAY_URL=https://relay.listmyblog.cn
  export CI=1 EXPO_NO_GIT_STATUS=1 LANG=en_US.UTF-8

  echo "Running prebuild" >>"$LOG"
  pnpm exec expo prebuild --clean --no-install --platform ios >>"$LOG" 2>&1 || { echo "EXIT:1 (prebuild)" >>"$LOG"; return 1; }
  # RN's prebuilt check (rncore.rb / rndependencies.rb) is a single untimed `curl -I` per URL with no
  # retry; on any hiccup it quietly builds RN from source instead. That app has no React.framework while
  # the precompiled Expo frameworks still load it, so it dies in dyld before main() (TestFlight 130).
  mkdir -p "$WORK"
  local podlog="$WORK/pod-install.log" attempt
  for attempt in 1 2 3; do
    (( attempt == 1 )) || { rm -rf ios/Pods; echo "Retrying pod install ($attempt/3) for prebuilt React Native" >>"$LOG"; }
    echo "Running pod install" >>"$LOG"
    (cd ios && pod install) 2>&1 | tee "$podlog" >>"$LOG" || { echo "EXIT:1 (pod install)" >>"$LOG"; return 1; }
    grep -q "Building from source: true" "$podlog" || break
    echo "React Native prebuilt probe failed (pod install attempt $attempt/3); not archiving a source build" >>"$LOG"
  done
  if grep -q "Building from source: true" "$podlog"; then
    echo "EXIT:1 (React Native fell back to building from source; prebuilt artifact probe failed, check the build proxy)" >>"$LOG"
    return 1
  fi
  # EAS writes the OTA channel into Expo.plist after prebuild (build-tools ios/expoUpdates.js);
  # prebuild itself never does, so without this the app would read the upstream default channel.
  python3 - <<'PY' || { echo "EXIT:1 (Expo.plist channel)" >>"$LOG"; return 1; }
import plistlib, pathlib
p = pathlib.Path("ios/T3Code/Supporting/Expo.plist")
d = plistlib.loads(p.read_bytes())
d.setdefault("EXUpdatesRequestHeaders", {})["expo-channel-name"] = "fork-testflight"
p.write_bytes(plistlib.dumps(d))
PY

  rm -rf "$WORK"; mkdir -p "$WORK"
  cat >"$WORK/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>export</string>
  <key>teamID</key><string>$TEAM_ID</string>
  <key>signingStyle</key><string>automatic</string>
  <key>signingCertificate</key><string>$CLOUD_CERT</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
</dict>
</plist>
PLIST
  echo "Archiving T3Code (build $NEXT_BUILD)" >>"$LOG"
  mkdir -p "$DERIVED"
  xcodebuild -quiet -workspace ios/T3Code.xcworkspace -scheme T3Code -configuration Release \
    -destination 'generic/platform=iOS' -derivedDataPath "$DERIVED" -archivePath "$WORK/T3Code.xcarchive" \
    -authenticationKeyPath "$ASC_KEY_PATH" -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID" \
    DEVELOPMENT_TEAM="$TEAM_ID" -allowProvisioningUpdates archive >>"$LOG" 2>&1 || { echo "EXIT:1 (archive)" >>"$LOG"; return 1; }

  acquire_signing_lane
  wait_for_eas_keychain || return 1
  echo "Exporting T3Code" >>"$LOG"
  xcodebuild -exportArchive -archivePath "$WORK/T3Code.xcarchive" -exportPath "$WORK/export" \
    -exportOptionsPlist "$WORK/ExportOptions.plist" \
    -authenticationKeyPath "$ASC_KEY_PATH" -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID" \
    -allowProvisioningUpdates >>"$LOG" 2>&1 || { echo "EXIT:1 (export)" >>"$LOG"; return 1; }
  release_signing_lane
  mv "$WORK"/export/*.ipa "$IPA"
}

if [[ "$MODE" == eas ]]; then
  export EXPO_TOKEN="$(cat "$HOME/.expo/expo_token")"
  acquire_signing_lane
  "$EAS" build --platform ios --profile fork-testflight --local --non-interactive --output "$IPA" >>"$LOG" 2>&1
  RC=$?
  echo "EXIT:$RC" >>"$LOG"
  # While the lane was held no other EAS ran, so any eas-build-* keychain still listed is
  # this build's own and was left behind by a kill; remove it so y4/wenqu can export.
  while read -r kc; do
    echo "Removing leftover keychain: $kc" >>"$LOG"
    security delete-keychain "$kc" >>"$LOG" 2>&1 || true
  done < <(security list-keychains -d user | tr -d ' "' | grep 'eas-build-.*keychain$' || true)
  (( RC == 0 )) || { echo "BUILD FAILED, log: $LOG"; grep -m3 -E "error:|Error:|Unable to resolve" "$LOG" | tail -3; exit 1; }
else
  build_ipa_direct || { echo "BUILD FAILED, log: $LOG"; grep -m3 -E "error:|Error:|Unable to resolve|EXIT:" "$LOG" | tail -3; exit 1; }
fi
echo "BUILD OK: $IPA (log $LOG)"
# Without Clerk + relay config the app hides T3 Account and Notifications, so push and
# Live Activities silently stop working. Refuse to upload such a build.
if ! unzip -p "$IPA" "Payload/*.app/EXConstants.bundle/app.config" | python3 -c '
import json, sys
extra = json.load(sys.stdin).get("extra", {})
values = [extra.get("clerk", {}).get("publishableKey"), extra.get("clerk", {}).get("jwtTemplate"), extra.get("relay", {}).get("url")]
sys.exit(0 if all(isinstance(v, str) and v.strip() for v in values) else 1)
'; then
  echo "BUILD REJECTED: $IPA lacks Clerk/relay config (check the fork-testflight env in this script or eas.json); not uploading"
  exit 1
fi
# Last gate before upload: every @rpath library a Mach-O in the bundle loads must ship in the bundle.
# Catches any prebuilt/source mismatch that slips past pod install, whatever the cause.
if ! python3 - "$IPA" <<'PY'
import os, subprocess, sys, tempfile, zipfile
MAGICS = {bytes.fromhex(h) for h in ("cffaedfe", "cefaedfe", "feedfacf", "feedface", "cafebabe", "bebafeca", "cafebabf", "bfbafeca")}
missing, count = [], 0
with tempfile.TemporaryDirectory(prefix="ipa-link-check-") as tmp:
    with zipfile.ZipFile(sys.argv[1]) as z:
        z.extractall(tmp)
    payload = os.path.join(tmp, "Payload")
    apps = [os.path.join(payload, d) for d in os.listdir(payload) if d.endswith(".app")]
    if len(apps) != 1:
        print(f"expected one Payload/*.app, found {apps}")
        sys.exit(1)
    app = apps[0]
    for root, _, files in os.walk(app):
        for name in files:
            path = os.path.join(root, name)
            if os.path.islink(path):
                continue
            with open(path, "rb") as f:
                if f.read(4) not in MAGICS:
                    continue
            out = subprocess.run(["otool", "-L", path], capture_output=True, text=True).stdout
            count += 1
            for line in out.splitlines()[1:]:
                dep = line.strip().split(" ")[0]
                if not dep.startswith("@rpath/"):
                    continue
                rel = dep[len("@rpath/"):]
                if not (os.path.exists(os.path.join(app, "Frameworks", rel)) or os.path.exists(os.path.join(root, "Frameworks", rel))):
                    missing.append(f"{os.path.relpath(path, app)} -> {dep}")
print(f"ipa link check: {count} binaries, {len(missing)} unresolved @rpath references")
for m in missing:
    print("  MISSING", m)
sys.exit(1 if missing else 0)
PY
then
  echo "BUILD REJECTED: $IPA has unresolved @rpath references (missing frameworks); not uploading"
  exit 1
fi
# EAS Submit's archive upload stalls at 0% from this network; upload straight to
# ASC with the local key when ~/.t3code-asc.env defines ASC_KEY_ID/ASC_ISSUER_ID.
if [ -f "$HOME/.t3code-asc.env" ]; then
  . "$HOME/.t3code-asc.env"
  xcrun altool --upload-package -f "$IPA" --apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID" 2>&1 | tail -6
else
  "$EAS" submit -p ios --profile fork-testflight --path "$IPA" --non-interactive 2>&1 | tail -4
  sleep 5
  T3CODE_IOS_BUNDLE_ID=com.yangxin.t3code.fork "$EAS" submit:status -p ios --non-interactive 2>&1 | tr "\r" "\n" | grep -v "^$" | tail -6
fi
