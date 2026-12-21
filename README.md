# gh-cred-broker

GitHub 凭证代理与选号路由器（MVP 骨架）。多 PAT / App / OAuth 凭证按 owner、repo、host 与读写权限前置校验选号，Agent 不接触凭证原文。设计细节见 `DESIGN.md`。

## 当前边界（MVP 骨架）

已实现：

- 配置加载与校验（`config/profiles.json`，只允许 `*_ref` 引用，不含明文 secret）
- SecretProvider 接口 + 环境变量实现（`env:VAR_NAME`）；`local://` secret store 预留未落地
- 路由选号骨架：显式指定 / 自动选号、优先级、歧义拒绝、Classic 不自动参与、默认拒绝不回退
- 两个只读 MCP 工具：`list_credential_profiles`、`check_access`
- JSONL 审计骨架

未实现（后续阶段）：官方子进程管理器与 MCP 转发通道、`create_repo` / `git_push` 写工具、GitHub App / OAuth 令牌解析与刷新、本地 secret store。

## 前置要求

- Node.js >= 22

## 运行

```bash
npm install
npm run build

# 准备配置（示例不含明文 secret）
cp config/profiles.example.json config/profiles.json
# 按 profile 填入 secret_ref（如 env:GITHUB_PAT_PERSONAL），并在环境变量中提供对应令牌

npm start
```

配置路径也可用环境变量覆盖：`GHBROKER_CONFIG=/path/to/profiles.json`。审计日志路径：`GHBROKER_AUDIT_FILE=/path/to/audit.jsonl`。

## 测试

```bash
npm run check      # 类型检查
npm run build      # 编译
node tests/smoke.mjs        # 路由逻辑冒烟（不启动 MCP 协议）
node tests/mcp-smoke.mjs    # stdio MCP 协议层冒烟（握手 + 工具列表 + 调用）
```

## 目录

```text
src/
  server.ts              MCP server 入口（stdio）
  config.ts              配置加载与校验
  types.ts               类型定义
  permissions.ts         operation → capability/scope 映射
  audit.ts               JSONL 审计
  routing/router.ts      选号路由
  secret/provider.ts     SecretProvider 接口与 env 实现
  tools/listProfiles.ts  只读：profile 摘要
  tools/checkAccess.ts   前置权限校验
config/profiles.example.json
tests/
```

## 安全约定

- MCP 工具不得返回 Token、私钥、client secret、Authorization 头。
- 权限校验失败不得转发到执行引擎或调用 GitHub API。
- 写操作超时/断连/取消后不得自动重发。
