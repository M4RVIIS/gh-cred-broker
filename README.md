# gh-cred-broker

GitHub 凭证代理与选号路由器（MVP 骨架）。多 PAT / App / OAuth 凭证按 owner、repo、host 与读写权限前置校验选号，Agent 不接触凭证原文。设计细节见 `DESIGN.md`。

## 当前边界（阶段 7）

已实现：

- 配置加载与校验（`config/profiles.json`，只允许 `*_ref` 引用，不含明文 secret）
- SecretProvider 接口 + 环境变量实现（`env:VAR_NAME`）；`local://` secret store 预留未落地
- 路由选号骨架：显式指定 / 自动选号、优先级、歧义拒绝、Classic/OAuth 不自动参与、host 维度匹配、默认拒绝不回退
- 只读 MCP 工具：`list_credential_profiles`、`check_access`
- JSONL 审计：落盘 `selection` / `host` / `subprocess_pid` / `subprocess_restarted`，不记录 Token / 私钥 / 文件全文 / 子进程环境变量
- 子进程管理器：按 profile 懒启动官方 server 子进程、MCP client 握手（initialize / tools/list 缓存 / tools/call）、请求超时与并发上限、最小环境白名单、崩溃退避自愈、关闭时全量清理
- 写工具转发：`create_repo` → 官方 `create_repository`；`git_push` → 官方 `push_files`；路径校验、workflows 权限前置校验、拒绝不转发、出参映射
- Classic PAT：scope 双轨校验（配置声明 ∩ 实际探测，取更严格一方）、`scope_missing`、高风险操作 `admin_operation_disabled` 拦截、显式选号且不参与自动选号
- GitHub App：RS256 JWT（`iat` 提前 60s、`exp` ≤10min）、installation token 两级缓存、到期前 5min 刷新、401 清缓存重试一次；私钥只留代理层，子进程只注入短期安装令牌
- OAuth App：access/refresh 令牌解析、refresh_token 轮换写回、刷新失败 `oauth_refresh_failed` 不沿用旧令牌、刷新后重启子进程注入新访问令牌；OAuth profile 强制显式指定、不参与自动选号
- 错误码细分：子进程错误结果映射 `github_401/403/404/422`、`rate_limited`、`non_fast_forward`；401 仅对 App/OAuth 做一次清/刷新 → 重启 → 重试，静态/Classic 不重试；403/429 不跨 profile 换号
- 路径校验补强：拒绝 `..` 穿越、反斜杠、空路径、NUL/控制字符

未实现（后续阶段）：`X-OAuth-Scopes` 响应头真实捕获接入、401 端到端自动重试链路对真实 server 的验证、本地可写 secret store（0600 文件 / KMS）、TCP+TLS 远程传输、进程数/内存上限与心跳 ping。

## 前置要求

- Node.js >= 22
- 转发通道已用测试替身验证；对接真实执行引擎需提供官方 `github-mcp-server` 二进制（版本基线 ≥ 1.1.2，见 DESIGN 5.5）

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

子进程执行引擎通过环境变量配置：

- `GHBROKER_SERVER_CMD`：官方 server 可执行命令（默认 `github-mcp-server`）
- `GHBROKER_SERVER_ARGS`：启动参数，逗号分隔（默认 `stdio`）

## 测试

```bash
npm run check      # 类型检查
npm run build      # 编译
npm test           # 编译并跑全部冒烟测试
```

- `node tests/smoke.mjs`：路由逻辑冒烟（不启动 MCP 协议）
- `node tests/mcp-smoke.mjs`：stdio MCP 协议层冒烟（握手 + 工具列表 + 调用）
- `node tests/subprocess-smoke.mjs`：子进程握手 / 转发 / 环境白名单隔离 / 崩溃退避自愈
- `node tests/write-tools-smoke.mjs`：写工具路由拒绝不转发、入参/出参映射、路径与 workflows 权限错误码
- `node tests/classic-scope-smoke.mjs`：Classic scope 双轨交集、`scope_missing`、`admin_operation_disabled`、不参与自动选号
- `node tests/github-app-smoke.mjs`：App JWT claims、安装令牌缓存/401 重试/临近到期刷新、私钥隔离
- `node tests/oauth-smoke.mjs`：OAuth access/refresh 换新与轮换写回、刷新失败不写旧值、显式选号、刷新后重启子进程
- `node tests/errors-smoke.mjs`：GitHub 错误码分类、路径控制字符/穿越拒绝、审计落盘字段与不落 secret

## 目录

```text
src/
  server.ts              MCP server 入口（stdio）
  config.ts              配置加载与校验
  types.ts               类型定义
  permissions.ts         operation → capability/scope 映射
  audit.ts               JSONL 审计（selection/host/pid/restarted，不落 secret）
  errors.ts              子进程错误结果 → 统一错误码分类
  routing/router.ts      选号路由（含 host 维度匹配）
  secret/provider.ts     SecretProvider 接口与 env 实现
  subprocess/
    envAllowlist.ts      子进程最小环境白名单 + secret 兜底拦截
    client.ts            单子进程 MCP client 通道（握手/缓存/超时/并发）
    manager.ts           生命周期、令牌注入、退避自愈、全量清理
  validation/paths.ts    仓库内文件路径校验 + workflows 识别
  credentials/scopeProbe.ts  Classic scope 探测抽象与双轨交集合并
  credentials/githubApp.ts   App JWT 签发、installation token 缓存/刷新/401 重试
  credentials/oauth.ts       OAuth access/refresh 解析、刷新轮换写回、刷新失败隔离
  tools/listProfiles.ts  只读：profile 摘要
  tools/checkAccess.ts   前置权限校验
  tools/createRepo.ts    create_repo → 官方 create_repository
  tools/gitPush.ts       git_push → 官方 push_files
config/profiles.example.json
tests/
  fixtures/fake-github-mcp.mjs   测试用替身 MCP server
```

## 安全约定

- MCP 工具不得返回 Token、私钥、client secret、Authorization 头。
- 权限校验失败不得转发到执行引擎或调用 GitHub API。
- 写操作超时/断连/取消后不得自动重发。
- 子进程只接收本 profile 令牌与最小运行时/网络/TLS 白名单变量，不继承代理进程的其他 secret。
