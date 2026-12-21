# gh-cred-broker

GitHub 凭证代理与选号路由器（MVP）。多个 Fine-grained PAT / Classic PAT / GitHub App / OAuth 用户令牌按 `owner`、`repo`、`host` 与读写权限做前置校验选号，Agent 不接触凭证原文。代理层为每个 profile（双令牌 profile 按读/写隔离句柄）拉起官方 `github-mcp-server` 子进程，凭证只在代理层与子进程之间流转。支持本地 stdio 与可选 TLS 的 HTTP 远程传输。设计细节见 `DESIGN.md`。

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
| `GHBROKER_TRANSPORT` | 代理对外传输：`stdio` / `http`（`tcp` 同义） | `stdio` |
| `GHBROKER_HOST` / `GHBROKER_PORT` | HTTP 监听地址 / 端口 | `127.0.0.1` / `3000` |
| `GHBROKER_TLS_CERT` / `GHBROKER_TLS_KEY` | TLS 证书 / 私钥路径；提供后启用 HTTPS | 缺省明文 HTTP（仅本地） |
| `GHBROKER_SECRET_DIR` | `local://` secret store 目录 | `~/.gh-cred-broker/secrets` |
| `GHBROKER_SCOPE_PROBE` | `http` 时经 `/user` 读取 `X-OAuth-Scopes`；其他值关闭 | 关闭（Noop） |
| `GHBROKER_MAX_PROFILES` | 常驻子进程数上限 | `32` |
| `GHBROKER_HEARTBEAT_MS` | 心跳 ping 间隔 ms；`0` 关闭 | `0`（关闭） |
| `GHBROKER_MAX_MEMORY_MB` | 子进程内存阈值 MB；POSIX 采样 RSS 连续超限退避重启，Windows 跳过 | 不限制 |
| `GHBROKER_REGISTRY_FILE` | 写幂等注册表 JSONL 持久化路径 | 缺省仅内存 |

## Profile 类型

| 类型 | 关键字段 | 选号策略 | 权限模型 |
| :--- | :--- | :--- | :--- |
| `pat`（Fine-grained） | `secret_ref` 或 `read_token_ref`/`write_token_ref`、`capabilities` | 可自动选号 | capability 白名单；双令牌时读/写分流 |
| `pat_classic` | `secret_ref`（可双令牌）、`scopes` | 强制显式，不参与自动 | scope 双轨（配置 ∩ 实际探测） |
| `github_app` | `app_id`、`private_key_ref`、`installations`、`capabilities` | 可自动选号 | 安装令牌 + capability 白名单 |
| `oauth` | `client_id`、`client_secret_ref`、`access_token_ref`、`refresh_token_ref`、`capabilities` | 强制显式，不参与自动 | capability 白名单 + refresh 轮换 |

配置只允许出现 `*_ref` 引用，不允许明文 secret。引用分两种 scheme：`env:VAR_NAME` 从环境变量读取；`local://<key>` 落本地 0600 文件 secret store（目录 0700，KMS 留接口）。profile 可选 `remote_url` 指向远程执行引擎，存在时不再 spawn 本地子进程；若同时配置 `remote_token_ref`，解析为该远程引擎的连接鉴权 `Authorization` 头（不回显、不写入业务令牌 env）。

## 暴露的工具

| 工具 | 入参 | 出参 | 说明 |
| :--- | :--- | :--- | :--- |
| `list_credential_profiles` | — | profile 摘要列表 | 不含任何 ref / secret 字段 |
| `check_access` | `operation`、`owner`、`repo`、`host`、`credential_profile` | 路由结果 + 错误码 | 前置校验，不转发执行引擎 |
| `create_repo` | `name`、`owner`、`visibility`、`description`、`credential_profile`、`host`、`idempotency_key?` | `full_name`、`html_url`、`default_branch`、`profile` | 转发官方 `create_repository`；写幂等登记 |
| `git_push` | `owner`、`repo`、`branch`、`message`、`files[{path,content}]`、`credential_profile`、`host`、`idempotency_key?` | `commit_sha`、`branch`、`pushed`、`profile` | 转发官方 `push_files`；写幂等登记 |
| `search_repositories` | `query`、`sort`、`order`、`page`、`perPage`、`minimal_output`、`credential_profile`、`host` | 仓库列表 + `profile` | 只读，转发官方 `search_repositories`，走读令牌 |
| `get_file_contents` | `owner`、`repo`、`path`、`ref`、`sha`、`fields`、`credential_profile`、`host` | 文件/目录条目 + `profile` | 只读，转发官方 `get_file_contents`，路径前置校验 |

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
| `write_in_flight` | 同一幂等键已有写调用在途，不重复提交 |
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
- `node tests/secret-store-smoke.mjs`：本地 0600 文件 store 往返/穿越拒绝、composite scheme 分发、HTTP scope 探测解析、写幂等注册表状态流转
- `node tests/features-smoke.mjs`：只读工具转发、read/write 双令牌句柄隔离、子进程数上限
- `node tests/remote-auth-smoke.mjs`：远程引擎 `remote_token_ref` 连接鉴权解析、缺失前置拦截、握手失败归类
- `node tests/memory-smoke.mjs`：RSS 阈值判定、采样器平台边界、内存监控启停清理
- `node tests/live-broker-smoke.mjs`：完整 broker stdio 链路真实转发（env-gated，默认 skip）；需 `GHBROKER_LIVE=1` + 配置 + 二进制 + 令牌；可选 `GHBROKER_LIVE_OWNER/REPO/PATH`（自动 profile 读仓）与 `GHBROKER_CLASSIC_OWNER/REPO/PATH`（classic 显式读仓）
- `node tests/live-write-smoke.mjs`：真实写链路（env-gated，默认 skip）；需 `GHBROKER_LIVE_WRITE=1` + 可清理目标仓 + 写权限令牌；验证 `git_push` 提交、出参映射与同幂等键重放，可选 `create_repo`；测后需手动清理临时文件 / 仓
- `node tests/e2e-real.mjs`：真实官方 server 端到端脚手架；默认 skip，需 `GHBROKER_E2E=1` + 二进制 + 凭证才运行

### 真实环境实测覆盖

经完整 broker stdio 链路（配置 → 路由 → 子进程编排 → 官方转发）验证过的只读场景：

- 多 profile 并存：两个 Fine-grained PAT（全量仓 / 指定仓）+ 一个 Classic PAT（强制显式、scope `repo`），工具清单、`list_credential_profiles` 不泄漏 `*_ref`、`check_access` 路由、`search_repositories` 转发、`get_file_contents` 读仓、受限 profile 显式选中独立注入转发均通过。
- 跨账号拒绝：classic profile 显式访问非授权 owner，在前置校验即返回 `owner_not_allowed`，不解析令牌、不转发执行引擎。
- 审计脱敏：审计记录不含令牌、`Authorization` 头或令牌片段。

> 写操作（`create_repo` / `git_push`）尚未在真实环境实测；当前示例 profile 的 capability 仅 `contents:read`。写测试需先在 GitHub 后台授予对应写权限、明确目标仓与测后清理方式，再按幂等 / 非快进规则验证。


## 目录

```text
src/
  server.ts              MCP server 入口（stdio / Streamable HTTP 可选 TLS）
  config.ts              配置加载与校验
  types.ts               类型定义
  permissions.ts         operation → capability/scope 映射 + 读/写模式推导
  audit.ts               JSONL 审计（selection/host/pid/restarted/access/幂等键，不落 secret）
  errors.ts              子进程错误结果 → 统一错误码分类
  routing/router.ts      选号路由（含 host 维度匹配、双令牌分流）
  secret/provider.ts     SecretProvider：env / 本地 0600 文件 / composite 分发
  registry/writeRegistry.ts 写幂等注册表（在途 / 已提交 / 失败，可选 JSONL 持久化）
  subprocess/
    envAllowlist.ts      子进程最小环境白名单 + secret 兜底拦截
    client.ts            单子进程 MCP client 通道（stdio / 远程 HTTP，握手/缓存/超时/并发/心跳）
    manager.ts           生命周期、令牌注入、进程上限、内存采样、退避自愈、全量清理
    memoryMonitor.ts     RSS 采样（POSIX /proc；Windows 跳过）与超限判定
  validation/paths.ts    仓库内文件路径校验 + workflows 识别
  credentials/scopeProbe.ts  Classic scope 探测抽象（Noop / HTTP 读 X-OAuth-Scopes）+ 双轨交集
  credentials/githubApp.ts   App JWT 签发、installation token 缓存/刷新/401 重试
  credentials/oauth.ts       OAuth access/refresh 解析、刷新轮换写回、刷新失败隔离
  tools/listProfiles.ts  只读：profile 摘要
  tools/checkAccess.ts   前置权限校验
  tools/createRepo.ts    create_repo → 官方 create_repository（幂等登记）
  tools/gitPush.ts       git_push → 官方 push_files（幂等登记）
  tools/searchRepos.ts   search_repositories → 官方 search_repositories（只读）
  tools/getFile.ts       get_file_contents → 官方 get_file_contents（只读）
  scripts/probe-tokens.mjs  诊断：从 env 读令牌，核对账号/scope/仓库读权限（不回显令牌）
  scripts/probe-boundary.mjs 只读边界矩阵：可见仓/角色权限/contents/issues/pulls/workflows 状态码（无写副作用）
config/profiles.example.json
tests/
  fixtures/fake-github-mcp.mjs   测试用替身 MCP server
```

## 安全边界

- MCP 工具不得返回 Token、私钥、client secret、Authorization 头；审计日志不记录令牌、私钥、文件全文或子进程环境变量。
- 权限校验失败不得转发到子进程或调用 GitHub API；不存在默认回退的「默认 Token」。
- 写操作超时 / 断连 / 取消后不自动重发；同一幂等键在途不重复提交、已提交重放结果；不默认 force push，非快进返回 `non_fast_forward`。
- 双令牌 profile 的读 / 写子进程句柄隔离，分别注入读令牌 / 写令牌，互不混用。
- 子进程只接收本 profile 令牌与最小运行时 / 网络 / TLS 白名单变量，不继承代理进程的其他 secret；白名单之外另有 secret 变量名兜底拦截。
- 远程 HTTP 传输生产环境应启用 TLS（`GHBROKER_TLS_CERT` / `GHBROKER_TLS_KEY`）；明文 HTTP 仅用于本地回环。
- 不通过 MCP 工具修改凭证配置或 secret；不接受 Agent 传入任意本地路径读取文件。

## 当前未实现

- 外部 KMS / 系统级 secret 后端：`SecretProvider` 接口已抽象，新增后端只需实现 `get(ref)/set(ref, value)` 并接入 `CompositeSecretProvider` 的 scheme 分发；当前内置 `env:` 与 `local://`（0600 文件），尚未对接 Vault / KMS / 系统密钥链。
- 子进程内存硬限额：POSIX（Linux/WSL/容器）经 `/proc` 采样 RSS，连续超限退避重启；**Windows 无可靠原生 pid RSS 来源，采样跳过**，硬限额建议由容器 / cgroup / 系统进程限额兜底。`GHBROKER_MAX_MEMORY_MB` 为阈值，`GHBROKER_HEARTBEAT_MS` 兼作采样间隔。
- 远程执行引擎（`remote_url`）的**业务令牌注入**：连接鉴权已由 `remote_token_ref` 注入 `Authorization` 头；但远程引擎如何接收 GitHub 业务令牌（当前本地子进程走 env 注入）尚未打通。
- 读操作跨多个账号扇出聚合：当前每次调用只路由到单个 profile。扇出需独立的多 profile 并行策略、部分失败（partial failure）语义与结果合并去重，且不得破坏写操作的单凭证约束；属后续扩展，不在本轮范围。
- 401 刷新重试链路在真实官方 server 上的端到端实测；编排逻辑由替身测试覆盖，真实环境按 `tests/e2e-real.mjs` 说明运行。
- `X-OAuth-Scopes` 探测默认关闭；需显式 `GHBROKER_SCOPE_PROBE=http` 才会联网读取响应头。
- 写操作真实环境验证：`create_repo` / `git_push` 的编排、幂等登记与错误码由替身测试覆盖；真实写脚手架 `tests/live-write-smoke.mjs` 已就绪（env-gated）。尚未用真实写权限令牌在 GitHub 上执行建仓 / 提交，需先在后台授予 `contents:write` / `repository_creation:write`，指定可清理测试仓后运行。
