#!/bin/sh
set -eu
case "$0" in
  */*) dir=${0%/*} ;;
  *) dir=. ;;
esac
command -v node >/dev/null 2>&1 || { echo '未找到 Node.js，请先安装 Node.js 20 或更高版本。' >&2; exit 1; }
exec node -- "$dir/install.mjs" "$@"
