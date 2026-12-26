#!/usr/bin/env bash
# 上位机答辩演示一键工作流：建库 → 收流/清洗/打包/入库 → 调出文件 → 生成分析员交接包
#
# 用法（在 WSL 的 ~/eesix-vue 目录下）：
#   bash scripts/run_pipeline.sh            # 完整演示：重建干净库，再跑全流程
#   bash scripts/run_pipeline.sh --keep     # 保留已有会话，只追加一次收流并导出交接包
#   bash scripts/run_pipeline.sh --duration 8
#
# 依赖：python3（只用标准库，无需 pip）

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPTS="$ROOT/scripts"
KEEP=0
DURATION=5

while [ $# -gt 0 ]; do
  case "$1" in
    --keep) KEEP=1; shift ;;
    --duration) DURATION="${2:-5}"; shift 2 ;;
    *) printf '未知参数: %s\n' "$1" >&2; exit 1 ;;
  esac
done

info() { printf '\033[1;34m[pipeline]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[pipeline]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[pipeline]\033[0m %s\n' "$*" >&2; exit 1; }

command -v python3 >/dev/null || fail "未找到 python3，请先安装"

for f in build_local_db.py auto_clean_stream.py export_from_db.py share_for_analyst.py; do
  [ -f "$SCRIPTS/$f" ] || fail "缺少脚本 $SCRIPTS/$f"
done

cd "$ROOT"

if [ "$KEEP" -eq 0 ]; then
  info "1/4 建库（会清空已有会话）"
  python3 "$SCRIPTS/build_local_db.py"
else
  info "1/4 跳过建库，保留已有会话"
fi

info "2/4 自动数据流：边收边存原文 → 边收边清洗 → 定时自动入库（采集 ${DURATION}s）"
python3 "$SCRIPTS/auto_clean_stream.py" --sim --duration "$DURATION" --inject-dirty

info "3/4 列出库中会话（调出文件用 export_from_db.py --session <编号>）"
python3 "$SCRIPTS/export_from_db.py" --list

info "4/4 生成分析员交接包"
python3 "$SCRIPTS/share_for_analyst.py"

ok "全部完成。数据库：$ROOT/database/eesix.db"
ok "交接包：$ROOT/database/share/"
