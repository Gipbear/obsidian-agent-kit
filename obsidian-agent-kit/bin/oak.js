#!/usr/bin/env node
import("../dist/cli/index.js").catch((err) => {
  console.error("[oak] CLI 启动失败，请确认已执行 npm run build：", err instanceof Error ? err.message : err);
  process.exit(1);
});
