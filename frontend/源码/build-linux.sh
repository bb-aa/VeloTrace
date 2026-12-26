#!/usr/bin/env bash
# Ubuntu 一键打包：AppImage + deb
# 用法：bash build-linux.sh
set -euo pipefail

cd "$(dirname "$0")"

info() { printf '\033[1;34m[eesix]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[eesix]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[eesix]\033[0m %s\n' "$*" >&2; exit 1; }

# 1. 环境检查
command -v node >/dev/null 2>&1 || fail "未找到 node，请先安装 Node.js 18+（推荐 20 LTS）"
NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]")
[ "$NODE_MAJOR" -ge 18 ] || fail "Node.js 版本过低（当前 $(node -v)），需要 18 及以上"

info "Node $(node -v) / npm $(npm -v)"

# 2. 依赖
if [ ! -d node_modules ]; then
  info "安装依赖（国内可用 npm config set registry https://registry.npmmirror.com）"
  npm install
fi

# 3. 图标
if [ ! -f build/icon.png ]; then
  info "生成应用图标"
  node scripts/make-icon.cjs
fi

# 4. 打包
info "构建前端产物"
npm run build

info "打包 AppImage 与 deb（首次会下载 Linux 版 Electron，约 100 MB）"
npx electron-builder --linux

# 5. 收尾
echo
info "产物："
ls -lh release/*.AppImage release/*.deb 2>/dev/null || warn "没有找到产物，请检查上面的日志"

cat <<'EOF'

后续步骤：
  1) 串口权限（必须，否则打开串口会失败）
       sudo usermod -aG dialout "$USER"
       注销并重新登录后生效，用 groups | grep dialout 确认

  2) 运行 AppImage
       chmod +x release/*.AppImage
       ./release/*.AppImage
     若提示 sandbox 错误，改用：
       ./release/*.AppImage --no-sandbox

  3) 安装 deb
       sudo dpkg -i release/*.deb
       sudo apt -f install     # 有依赖缺失时补装
EOF
