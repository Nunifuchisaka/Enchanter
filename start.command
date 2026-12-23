#!/bin/sh
cd "$(dirname "$0")"
# 起動前に最新版を取り込む(gitで取得したフォルダーのmainブランチのときだけ。早送りできるときだけなので
# 手元の変更を上書きしない)。ENCHANTER_NO_UPDATE=1 で無効
if [ "$ENCHANTER_NO_UPDATE" != "1" ] && [ -d .git ] && command -v git >/dev/null 2>&1 \
  && [ "$(git rev-parse --abbrev-ref HEAD 2>/dev/null)" = "main" ]; then
  echo "最新版を確認しています..."
  git pull --ff-only --quiet || echo "最新版を取り込めませんでした。今のまま起動します。"
fi
open http://localhost:8787 2>/dev/null || xdg-open http://localhost:8787 2>/dev/null
node server.js
