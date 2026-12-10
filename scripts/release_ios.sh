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
# ASC 只是慢的时候（2026-12-11 实测 22 分钟，平时 3–4 分钟）上次钩子已经报过失败、last-built-sha 没记。
# 这个 checkout 只被钩子推进、git 只改写内容变了的文件：iOS 输入里没有比最新 ipa 更新的，
# 它就是当前这棵树打出来的，先替它补确认，不重新烧 build 号；ASC 还是列不出来再照常重打。
prev="$(ls -t t3code-*.ipa 2>/dev/null | head -n 1)"
if [[ -n "$prev" ]] && [[ -z "$(find "${IOS_INPUTS[@]}" -newer "$prev" 2>/dev/null | head -n 1)" ]] \
  && python3 scripts/asc-wait-build.py "$prev" 600; then
  mkdir -p "$(dirname "$STATE")"
  git rev-parse HEAD > "$STATE"
  exit 0
fi
NAME="t3code-$(date +%Y%m%d-%H%M)"
bash scripts/local-testflight.sh "$NAME" || exit $?
# altool 的输出和退出码都不算证据：没打 UPLOAD SUCCEEDED 时 ASC 可能已经收到包，重传撞 -19232 也 exit 0。
# 以 ASC 列出这个 build 为准；查不到就不记 last-built-sha，而不是把没传上的包当成已发。
python3 scripts/asc-wait-build.py "$NAME.ipa" 600 || exit $?
mkdir -p "$(dirname "$STATE")"
git rev-parse HEAD > "$STATE"
# ipa 留着给 altool 失败时手动重传，只留最近 5 个
ls -t t3code-*.ipa 2>/dev/null | tail -n +6 | while read -r old; do rm -f "$old"; done
