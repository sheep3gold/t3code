#!/usr/bin/env bash
# 把 deploy/host/ 下的主机级配置装到 124 上。可重复执行，内容没变就什么都不写。
#
#   install-host.sh launcher   保证 t3 拦截层在位、PATH 上的 t3 不悬空（t3code-portwatch 每 10 秒调一次）
#   install-host.sh all        另装 systemd 用户单元（t3code-deploy 每次发布调一次）
#
# 业务配置在 etcd 的 t3code/ 前缀，由 render-etcd-env.py 在服务启动前渲染；
# 本机只有读 etcd 的引导凭证 ~/.t3/t3code-etcd-bootstrap.env，本脚本不碰它。
set -Eeuo pipefail

HOST_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
RUNTIME_ROOT=${T3_RUNTIME_ROOT:-/home/ubuntu/.t3/runtime/versions}
USER_UNIT_DIR=${T3_USER_UNIT_DIR:-/home/ubuntu/.config/systemd/user}
USER_BIN_DIR=${T3_USER_BIN_DIR:-/home/ubuntu/.local/bin}
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
LAUNCHER_MARKER="# t3 launcher 拦截层"

is_interceptor() {
  head -c 64 "$1" 2>/dev/null | grep -qF "$LAUNCHER_MARKER"
}

# 装到 dest，内容相同时不动；返回 0 表示有变化。
install_file() {
  local src=$1 dest=$2 mode=$3
  if [ -f "$dest" ] && cmp -s "$src" "$dest"; then
    return 1
  fi
  install -D -m "$mode" "$src" "$dest.tmp.$$"
  mv -f "$dest.tmp.$$" "$dest"
  echo "install-host: updated $dest"
}

# PATH 上的 t3 是指向某个版本目录的软链。版本目录被清掉（清盘脚本、上游的版本清理）
# 而软链没人跟着改时，命令就悬空，shell 出去调 t3 的脚本一起失败。悬空时改指最新
# 版本；能用的软链，以及不是软链的文件（包装脚本、官方安装器写的启动脚本），都不动。
repoint_path_launcher() {
  local link=$USER_BIN_DIR/t3
  [ -n "$1" ] && [ -L "$link" ] && [ ! -x "$link" ] || return 0
  ln -sfn "${1}t3" "$link" &&
    echo "install-host: re-pointed $link to ${1}t3" ||
    echo "install-host: could not re-point $link to ${1}t3" >&2
}

# 桌面端每个版本目录里的 t3 都要换成拦截层。`t3 update` 或桌面端升级会
# 整目录替换，届时 t3 又是官方二进制，先改名为 t3-official 再装拦截层。
install_launcher() {
  local dir newest=
  while IFS= read -r dir; do
    [ -x "$dir/t3" ] || continue
    if ! is_interceptor "$dir/t3"; then
      mv -f "$dir/t3" "$dir/t3-official"
      echo "install-host: moved official binary to $dir/t3-official"
    fi
    [ -x "$dir/t3-official" ] || continue
    install_file "$HOST_DIR/t3-launcher.sh" "$dir/t3" 0755 || true
    if [ -x "$dir/t3" ]; then newest=$dir; fi
  done < <(printf '%s\n' "$RUNTIME_ROOT"/*/ | sort -V)
  repoint_path_launcher "$newest"
}

install_units() {
  local changed=0 f rel
  while IFS= read -r f; do
    rel=${f#"$HOST_DIR/systemd/"}
    install_file "$f" "$USER_UNIT_DIR/$rel" 0644 && changed=1
  done < <(find "$HOST_DIR/systemd" -type f | sort)
  # 仓库里删掉的单元文件，线上也要删（只处理本仓库拥有的文件名）。
  for f in "$USER_UNIT_DIR"/t3code.service.d/*.conf; do
    [ -e "$f" ] || continue
    rel=${f#"$USER_UNIT_DIR/"}
    if [ ! -e "$HOST_DIR/systemd/$rel" ]; then
      rm -f "$f"
      echo "install-host: removed $f"
      changed=1
    fi
  done
  if [ "$changed" = 1 ]; then
    systemctl --user daemon-reload
  fi
  systemctl --user enable --now t3code-portwatch.timer >/dev/null 2>&1
  # 迁移前的旧位置，单元已改指向 /opt/t3code/deploy/host。
  rm -f /home/ubuntu/.t3/t3code-portwatch.sh /home/ubuntu/.t3/t3-port-forward.mjs
}

# provider 实例按命令名启动的包装脚本（如 t3-factory-droid-acp），装到
# t3code.service 的 PATH 里；缺了它，对应 provider 在设置页显示 Not found。
install_bins() {
  local f
  [ -d "$HOST_DIR/bin" ] || return 0
  while IFS= read -r f; do
    install_file "$f" "$USER_BIN_DIR/$(basename "$f")" 0755 || true
  done < <(find "$HOST_DIR/bin" -maxdepth 1 -type f | sort)
}

case "${1:-}" in
launcher) install_launcher ;;
all)
  install_launcher
  install_bins
  install_units
  ;;
*)
  echo "usage: $0 launcher|all" >&2
  exit 2
  ;;
esac
