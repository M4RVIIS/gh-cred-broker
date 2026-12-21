# gh-cred-broker

GitHub 凭证代理与选号路由器（MVP）。多个 Fine-grained PAT / Classic PAT / GitHub App / OAuth 用户令牌按 `owner`、`repo`、`host` 与读写权限做前置校验选号，Agent 不接触凭证原文。代理层为每个 profile 拉起一个官方 `github-mcp-server` 子进程，凭证只在代理层与子进程之间流转。设计细节见 `DESIGN.md`。

## 版本基线

| 组件 | 基线 | 说明 |
| :--- | :--- | :--- |
| Node.js | `>= 22.0.0` | ESM / strict 模式 |
| MCP SDK | `@modelcontextprotocol/sdk` `^1.0.0` | 实际锁定版本见 `package-lock.json` |
| 官方 server | `github-mcp-server` `>= 1.1.2` | 转发执行引擎，由 `GHBROKER_SERVER_CMD` 指向；旧版（0.22.0–1.1.1）HTTP lockdown 模式存在进程级缓存串首个身份的问题，需使用修复版本 |

## 工作原理

1. 路由层按显式指定 / 自动选号过滤候选 profile（host、owner、repo、capability/scope），任一失败即拒绝，**不回退到其他凭证**。
2. 选中后由子进程管理器懒启动官方 server 子进程，注入本 profile 解析后的令牌（静态 PAT 为令牌原文；App/OAuth 为短期访问令牌）。
3. 代理工具只做入参校验、权限前置、出参映射与审计；权限校验失败绝不转发到子进程或调用 API。

## 快速开始

```bash
npm install
npm run build

# 准备配置（示例不含明文 secret）
cp config/profiles.example.json config/profiles.json
# 按 profile 填入 *_ref 引用，并在环境变量中提供对应令牌

npm start
```

### 作为 MCP server 接入

在 Agent / 客户端的 MCP 配置中把本代理配为 stdio server（路径按仓库实际位置调整）：

```json
{
  "mcpServers": {
    "gh-cred-broker": {
      "command": "node",
      "args": ["dist/server.js"],
      "env": {
        "GHBROKER_CONFIG": "config/profiles.json",
        "GITHUB_PAT_PERSONAL": "<由环境注入，不写入配置文件>"
      }
    }
  }
}
```

## 环境变量

| 变量 | 作用 | 默认 |
| :--- | :--- | :--- |
| `GHBROKER_CONFIG` | 配置文件路径 | `config/profiles.json` |
| `GHBROKER_AUDIT_FILE` | JSONL 审计日志路径 | 缺省不写审计文件 |
| `GHBROKER_SERVER_CMD` | 官方 server 可执行命令 | `github-mcp-server` |
| `GHBROKER_SERVER_ARGS` | 官方 server 启动参数，逗号分隔 | `stdio` |

## Profile 类型

| 类型 | 关键字段 | 选号策略 | 权限模型 |
| :--- | :--- | :--- | :--- |
| `pat`（Fine-grained） | `secret_ref`、`capabilities` | 可自动选号 | capability 白名单 |
| `pat_classic` | `secret_ref`、`scopes` | 强制显式，不参与自动 | scope 双轨（配置 ∩ 实际探测） |
| `github_app` | `app_id`、`private_key_ref`、`installations`、`capabilities` | 可自动选号 | 安装令牌 + capability 白名单 |
| `oauth` | `client_id`、`client_secret_ref`、`access_token_ref`、`refresh_token_ref`、`capabilities` | 强制显式，不参与自动 | capability 白名单 + refresh 轮换 |

配置只允许出现 `*_ref` 引用，不允许明文 secret；`local://` secret store 预留未落地，当前读取走 `env:VAR_NAME`。

## 暴露的工具

| 工具 | 入参 | 出参 | 说明 |
| :--- | :--- | :--- | :--- |
| `list_credential_profiles` | — | profile 摘要列表 | 不含任何 ref / secret 字段 |
| `check_access` | `operation`、`owner`、`repo`、`host`、`credential_profile` | 路由结果 + 错误码 | 前置校验，不转发执行引擎 |
| `create_repo` | `name`、`owner`、`visibility`、`description`、`credential_profile`、`host` | `full_name`、`html_url`、`default_branch`、`profile` | 转发官方 `create_repository` |
| `git_push` | `owner`、`repo`、`branch`、`message`、`files[{path,content}]`、`credential_profile`、`host` | `commit_sha`、`branch`、`pushed`、`profile` | 转发官方 `push_files` |

## 错误码

| 错误码 | 含义 |
| :--- | :--- |
| `profile_not_found` | 显式指定的 profile 不存在 |
| `credential_unavailable` | 令牌 / 引用不可用 |
| `profile_expired` | profile 已过期 |
| `owner_not_allowed` | owner 不在允许列表 |
| `host_mismatch` | 目标实例与 profile 绑定 host 不一致 |
| `capability_missing` | 缺少所需 capability |
| `scope_missing` | Classic PAT 缺少所需 scope |
| `ambiguous_profile` | 自动选号出现并列优先级歧义 |
| `no_matching_profile` | 无满足条件的候选 |
| `admin_operation_disabled` | 高风险操作未显式放行 |
| `subprocess_unavailable` | 子进程崩溃 / 重启中 / 握手失败 |
| `github_401 / 403 / 404 / 422` | 上游 GitHub 对应 HTTP 状态 |
| `non_fast_forward` | 推送非快进，未 force |
| `rate_limited` | 429 限流，不跨 profile 换号 |
| `invalid_path` | 文件路径非法（穿越 / 绝对 / 反斜杠 / 控制字符） |
| `oauth_refresh_failed` | OAuth 刷新失败，不沿用旧令牌 |

## 测试

```bash
npm run check      # 类型检查
npm run build      # 编译
npm test           # 编译并跑全部冒烟测试
```

- `node tests/smoke.mjs`：路由逻辑（显式 / 自动、歧义、host 匹配与归一化）
- `node tests/mcp-smoke.mjs`：stdio MCP 协议层（握手 + 工具列表 + 调用）
- `node tests/subprocess-smoke.mjs`：子进程握手 / 转发 / 环境白名单隔离 / 崩溃退避自愈
- `node tests/write-tools-smoke.mjs`：写工具拒绝不转发、入参/出参映射、路径与 workflows 权限错误码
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

## 安全边界

- MCP 工具不得返回 Token、私钥、client secret、Authorization 头；审计日志不记录令牌、私钥、文件全文或子进程环境变量。
- 权限校验失败不得转发到子进程或调用 GitHub API；不存在默认回退的「默认 Token」。
- 写操作超时 / 断连 / 取消后不自动重发；不默认 force push，非快进返回 `non_fast_forward`。
- 子进程只接收本 profile 令牌与最小运行时 / 网络 / TLS 白名单变量，不继承代理进程的其他 secret；白名单之外另有 secret 变量名兜底拦截。
- 不通过 MCP 工具修改凭证配置或 secret；不接受 Agent 传入任意本地路径读取文件。

## 当前未实现

`X-OAuth-Scopes` 响应头真实捕获接入；401 端到端自动重试链路对真实 server 的验证；本地可写 secret store（0600 文件 / KMS）；TCP+TLS 远程传输；进程数 / 内存上限与心跳 ping；在途写调用的唯一标识与幂等状态记录；read/write 双令牌拆分；读类工具（search / 文件读取）映射放开。
