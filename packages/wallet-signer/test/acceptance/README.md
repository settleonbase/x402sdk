# 验收探针（仅测试用）

本目录存放 wallet-signer 的验收探针，只用于测试和内部 QA，不进入正式构建。`tsconfig.release.json` 只编译 `src/**/*.ts`，正式件不包含本目录。

| 文件 | 用途 |
| --- | --- |
| `wsctlLocalVaultAcceptance.mjs` | 本地假保险库验收（QA 变体，使用 `--unsafe-test-init` 与 `--password-stdin`） |
| `noWebSocketProbe.mjs`、`noWebSocketEsmProbe.mjs`、`noWebSocketCjsProbe.mjs` | WebSocket 禁用探针，离线检查，不监听、不拨号 |
| `httpRpcReconnectAcceptance.js`、`httpRpcDisconnectAcceptance.js` | HTTP RPC 断线与重连验收 |

`scripts/checkNoWebSocket.mjs` 只按路径豁免上述探针。同名文件出现在其他位置仍按业务代码扫描。
