#!/bin/bash
# release-hub 的 post_publish 钩子，经 SSH 在 mac-home 的 ~/t3code-ios-local 里跑：
# iOS 输入有变化才出 TestFlight 包，否则跳过——不烧 build 号，也不占 mac-home 的签名锁。
# 上次打过的 SHA 记在 last-built-sha，只比较会进 iOS 包的路径；只改服务端/网页的发布直接 SKIP。
set -uo pipefail
STATE="$HOME/Library/Application Support/t3code-ios/last-built-sha"
IOS_INPUTS=(apps/mobile packages package.json pnpm-lock.yaml pnpm-workspace.yaml
  scripts/local-testflight.sh scripts/asc-next-build-number.py)
cd "$(dirname "$0")/.." || exit 9
last="$(cat "$STATE" 2>/dev/null || true)"
if [[ -n "$last" ]] && git merge-base --is-ancestor "$last" HEAD 2>/dev/null \
  && git diff --quiet "$last" HEAD -- "${IOS_INPUTS[@]}"; then
  echo "SKIP: iOS inputs unchanged since ${last:0:10} (HEAD $(git rev-parse --short HEAD))"
  exit 0
fi
bash scripts/local-testflight.sh "t3code-$(date +%Y%m%d-%H%M)" || exit $?
mkdir -p "$(dirname "$STATE")"
git rev-parse HEAD > "$STATE"
# ipa 留着给 altool 失败时手动重传，只留最近 5 个
ls -t t3code-*.ipa 2>/dev/null | tail -n +6 | while read -r old; do rm -f "$old"; done
