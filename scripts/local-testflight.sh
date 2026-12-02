#!/bin/bash
# usage: local-testflight.sh <basename>   (e.g. t3code-20261112)
# Builds the fork iOS app locally and submits to TestFlight. Log: /tmp/t3code-eas-<ts>.log
set -uo pipefail
NAME="${1:?usage: local-testflight.sh <basename>}"
REPO="$HOME/t3code-ios-local"
LOG="/tmp/t3code-eas-$(date +%Y%m%d-%H%M).log"
export PATH="$HOME/portable-ruby/3.4.5/bin:$HOME/gem-ruby34/bin:$HOME/.nvm/versions/node/v26.13.0/bin:$PATH"
export GEM_HOME="$HOME/gem-ruby34"
export EXPO_TOKEN="$(cat "$HOME/.expo/expo_token")"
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

# Local node_modules must byte-match what the sandbox installs from the lockfile,
# otherwise the fingerprint pre-check fails the build. Clean install is ~20s.
cd "$REPO" || exit 9
rm -rf node_modules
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

# eas build --local 会把装着本地分发证书私钥的 eas-build-*.keychain 挂进用户搜索列表 25–35 分钟，
# 同机云念/问渠的 xcodebuild -exportArchive 看见它就改用这把证书而炸掉（errSecInternalComponent）。
# 它们的出包脚本导出时持这把全机签名锁：等它们导出完再起 EAS，EAS 跑完前一直持着。
LANE="$HOME/Library/Application Support/ios-codesign.lock"
lane_wait="${T3_IOS_SIGNING_WAIT_SEC:-900}"
lane_got=0
lane_announced=0
for _ in $(seq 1 $((lane_wait / 10))); do
  if mkdir "$LANE" 2>/dev/null; then lane_got=1; break; fi
  holder=$(cat "$LANE/pid" 2>/dev/null || true)
  if [[ -n "$holder" ]] && ! kill -0 "$holder" 2>/dev/null; then rm -rf "$LANE"; continue; fi
  (( lane_announced )) || { echo "Waiting for the iOS signing lane (pid ${holder:-?}, $(cat "$LANE/holder" 2>/dev/null))" >>"$LOG"; lane_announced=1; }
  sleep 10
done
if [[ "$lane_got" == 1 ]]; then
  echo $$ > "$LANE/pid"; echo t3code > "$LANE/holder"
  trap 'rm -rf "$LANE"' EXIT
else
  echo "WARN: 签名锁 ${lane_wait}s 内没放开，照常起 EAS（云念/问渠的导出可能要等这次构建跑完）" >>"$LOG"
fi

"$EAS" build --platform ios --profile fork-testflight --local --non-interactive --output "$IPA" >>"$LOG" 2>&1
RC=$?
echo "EXIT:$RC" >>"$LOG"
# 持锁期间没有别的 EAS 在跑，搜索列表里还剩 eas-build-* 就是这次构建被杀留下的，清掉免得挡住云念/问渠的导出。
while read -r kc; do
  echo "Removing leftover keychain: $kc" >>"$LOG"
  security delete-keychain "$kc" >>"$LOG" 2>&1 || true
done < <(security list-keychains -d user | tr -d ' "' | grep 'eas-build-.*keychain$' || true)
if [ "$RC" != 0 ]; then
  echo "BUILD FAILED, log: $LOG"
  grep -m3 -E "error:|Error:|Unable to resolve" "$LOG" | tail -3
  exit 1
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
  echo "BUILD REJECTED: $IPA lacks Clerk/relay config (check eas.json fork-testflight env); not uploading"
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
