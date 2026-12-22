# gh-cred-broker

GitHub 凭证代理与选号路由器。多个 Fine-grained PAT / Classic PAT / GitHub App / OAuth 用户令牌按 `owner`、`repo`、`host` 与读写权限做前置校验选号，Agent 不接触凭证原文。代理层为每个 profile（双令牌 profile 按读 / 写隔离句柄）拉起官方 `github-mcp-server` 子进程，凭证只在代理层与子进程之间流转。支持本地 stdio 与可选 TLS 的 HTTP 远程传输。

- 设计细节：[`DESIGN.md`](DESIGN.md)
- 变更记录：[`CHANGELOG.md`](CHANGELOG.md)
- 许可证：[MIT](LICENSE)

## 特性

- **多凭证类型**：Fine-grained PAT、Classic PAT、GitHub App、OAuth 用户令牌。
- **前置选号**：显式指定或自动选号；host / owner / repo / capability / scope 任一不满足即拒绝，**不回退到其他凭证**。
- **进程隔离**：每个 profile 独立官方 server 子进程，最小环境白名单注入本 profile 令牌，不继承其他 secret。
- **双令牌分流**：一个 profile 可拆分读 / 写两份令牌，读操作走读令牌、写操作走写令牌，句柄隔离。
- **写幂等**：在途 / 已提交 / 失败状态登记，同幂等键不重复提交、已提交重放结果；非快进不 force。
- **审计脱敏**：JSONL 审计记录路由决策与子进程信息，不落令牌、私钥或 Authorization 头。
- **远程可部署**：stdio 或 HTTP（可选 TLS）；支持远程执行引擎与连接鉴权头。

## 版本基线

| 组件 | 基线 | 说明 |
| :--- | :--- | :--- |
| Node.js | `>= 22.0.0` | ESM / strict 模式 |
| MCP SDK | `@modelcontextprotocol/sdk` `^1.0.0` | 实际锁定版本见 `package-lock.json` |
| 官方 server | `github-mcp-server` `>= 1.1.2` | 转发执行引擎，由 `GHBROKER_SERVER_CMD` 指向；旧版（0.22.0–1.1.1）HTTP lockdown 模式存在进程级缓存串首个身份的问题，需使用修复版本 |

## 工作原理

1. 路由层按显式指定 / 自动选号过滤候选 profile（host、owner、repo、capability/scope），任一失败即拒绝。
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

默认 stdio 传输。改用 HTTP 远程传输时设置 `GHBROKER_TRANSPORT=http`，生产环境通过 `GHBROKER_TLS_CERT` / `GHBROKER_TLS_KEY` 启用 TLS；明文 HTTP 仅用于本地回环。

## 官方执行引擎

代理本身不直连 GitHub 业务 API，而是把校验通过的调用转发给官方 `github-mcp-server` 子进程。获取方式：

- **下载二进制**：从官方 GitHub release 获取对应平台的 `github-mcp-server` 可执行文件，用 `GHBROKER_SERVER_CMD` 指向它。
- **源码构建**：clone 官方源码后 `go build -o bin/github-mcp-server ./cmd/github-mcp-server`；启动参数默认 `stdio`（`GHBROKER_SERVER_ARGS`，逗号分隔）。

> 官方 server 二进制不随本仓库分发；仓库内 `upstream/` 仅为本地开发用的源码与构建产物，已被 gitignore。

## 配置

配置文件只允许出现 `*_ref` 引用，**不允许明文 secret**。引用分两种 scheme：

- `env:VAR_NAME`：从环境变量读取（部署环境注入）。
- `local://<key>`：落本地 0600 文件 secret store（目录 0700）；KMS 后端在 `SecretProvider` 接口预留。

### Profile 字段

| 字段 | 类型 | 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `name` | string | 是 | 唯一名称，显式选号时使用；不可重复 |
| `type` | enum | 是 | `pat` / `pat_classic` / `github_app` / `oauth` |
| `host` | string | 是 | 绑定的 GitHub 实例：`https://github.com` / GHES / ghe.com |
| `secret_ref` | string | 否 | 单令牌引用，读写共用 |
| `read_token_ref` | string | 否 | 读令牌引用；与 `write_token_ref` **必须成对出现** |
| `write_token_ref` | string | 否 | 写令牌引用；与 `read_token_ref` 成对出现 |
| `priority` | number | 是 | 路由优先级，降序；最高优先级并列视为歧义 |
| `allowed_owners` | string[] | 否 | owner 白名单；缺省为空（不放宽） |
| `allowed_repos` | string[] | 否 | 仓库白名单，支持 `owner/*` 与 `owner/repo` |
| `capabilities` | string[] | 否 | Fine-grained / App / OAuth 能力白名单 |
| `scopes` | string[] | 否 | Classic PAT scope 列表 |
| `requires_explicit` | boolean | 是 | 必须显式指定，不参与自动选号 |
| `auto_selectable` | boolean | 是 | 是否允许被自动选中 |
| `allow_admin_ops` | boolean | 否 | 是否放行高风险管理操作（默认 `false`） |
| `expires_at` | string | 否 | 过期时间（RFC3339），缺省视为不过期 |
| `remote_url` | string | 否 | 远程执行引擎 endpoint；存在时不再 spawn 本地子进程 |
| `remote_token_ref` | string | 否 | 远程引擎连接鉴权引用，解析为 `Authorization` 头，不回显 |

类型专属字段：

| 类型 | 专属必填 / 字段 | 选号策略 | 权限模型 |
| :--- | :--- | :--- | :--- |
| `pat`（Fine-grained） | `secret_ref` 或读 / 写双令牌、`capabilities` | 可自动选号 | capability 白名单；双令牌时读 / 写分流 |
| `pat_classic` | `secret_ref`（可双令牌）、`scopes` | 强制显式，不参与自动 | scope 双轨（配置 ∩ 实际探测） |
| `github_app` | `app_id`（number）、`private_key_ref`、`installations`、`capabilities` | 可自动选号 | 安装令牌 + capability 白名单 |
| `oauth` | `client_id`、`client_secret_ref`、`access_token_ref`、`refresh_token_ref`、`capabilities` | 强制显式，不参与自动 | capability 白名单 + refresh 轮换；加载时强制 `requires_explicit=true`、`auto_selectable=false` |

配置校验规则：

- `read_token_ref` 与 `write_token_ref` 必须成对出现。
- `pat` / `pat_classic` 必须有静态令牌引用。
- `github_app` 必须有 `app_id` 与 `private_key_ref`。
- `oauth` 必须有 `client_id` 与三个令牌引用。
- `routing.default` 只能为 `"deny"`。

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
| `GHBROKER_HEARTBEAT_MS` | 心跳 ping 间隔 ms；`0` 关闭；兼作内存采样间隔 | `0`（关闭） |
| `GHBROKER_MAX_MEMORY_MB` | 子进程内存阈值 MB；POSIX 采样 RSS 连续超限退避重启，Windows 跳过 | 不限制 |
| `GHBROKER_REGISTRY_FILE` | 写幂等注册表 JSONL 持久化路径 | 缺省仅内存 |

## 权限模型

操作 → 最小权限映射（代理侧白名单；GitHub 实际权限仍二次校验）：

| operation | Fine-grained / App / OAuth capability | Classic scope | 备注 |
| :--- | :--- | :--- | :--- |
| `create_repo` | `repository_creation:write`（或 `administration:write`） | `repo` | Classic `repo` 隐式包含建仓 |
| `git_push`（普通文件） | `contents:write` | `repo` | `repo` 覆盖仓库内容写入 |
| `git_push`（含 `.github/workflows/`） | `contents:write` + `workflows:write` | `repo` + `workflow` | `workflow` 是独立 scope |
| `search_repos`（只读） | `contents:read` | `repo` | 仓库元数据搜索 |
| `get_file`（只读） | `contents:read` | `repo` | 文件 / 目录内容读取 |
| `modify_repo_settings`（不暴露） | `administration:write` | `repo` + `allow_admin_ops: true` | 默认拒绝，`admin_operation_disabled` |

## 工具 ↔ 官方工具映射

| 代理工具 | 官方执行引擎工具 | 执行路径 | 读写 |
| :--- | :--- | :--- | :--- |
| `list_credential_profiles` | 无（代理自有） | 本地处理 | 只读 profile 摘要，不转发 |
| `check_access` | 无（代理自有） | 本地处理 | 前置权限校验，不转发 |
| `create_repo` | `create_repository` | 转发 | 写 |
| `git_push` | `push_files`（主）；代理直连 Git Data（后备） | 转发 | 写，多文件单 commit |
| `search_repositories` | `search_repositories` | 转发 | 只读，走读令牌 |
| `get_file_contents` | `get_file_contents` | 转发 | 只读，路径前置校验，走读令牌 |

> 新增转发工具前，必须先在此表登记官方工具名、执行路径、入参 / 出参转换、只读 / 写标记与所需权限。

### 工具入参 / 出参

| 工具 | 入参 | 出参 |
| :--- | :--- | :--- |
| `list_credential_profiles` | — | profile 摘要列表（不含任何 ref / secret 字段） |
| `check_access` | `operation`、`owner`、`repo`、`host`、`credential_profile` | 路由结果 + 错误码 |
| `create_repo` | `name`、`owner`、`visibility`、`description`、`credential_profile`、`host`、`idempotency_key?` | `full_name`、`html_url`、`default_branch`、`profile` |
| `git_push` | `owner`、`repo`、`branch`、`message`、`files[{path,content}]`、`credential_profile`、`host`、`idempotency_key?` | `commit_sha`、`branch`、`pushed`、`profile` |
| `search_repositories` | `query`、`sort`、`order`、`page`、`perPage`、`minimal_output`、`credential_profile`、`host` | 仓库列表 + `profile` |
| `get_file_contents` | `owner`、`repo`、`path`、`ref`、`sha`、`fields`、`credential_profile`、`host` | 文件 / 目录条目 + `profile` |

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
npm test           # 编译并跑全部冒烟测试（env-gated 用例缺前置自动 skip）
```

离线替身冒烟（14 套）：路由逻辑、MCP 协议层、子进程握手 / 转发 / 白名单隔离 / 崩溃自愈、写工具映射与拒绝、Classic scope、GitHub App、OAuth、错误分类、secret store、双令牌句柄隔离、远程鉴权、内存采样。

env-gated 真实链路脚手架（缺前置即 SKIP 退出 0）：

- `node tests/live-broker-smoke.mjs`：完整 broker stdio 只读链路；需 `GHBROKER_LIVE=1` + 配置 + 二进制 + 令牌；可选 `GHBROKER_LIVE_OWNER/REPO/PATH`（自动 profile 读仓）与 `GHBROKER_CLASSIC_OWNER/REPO/PATH`（classic 显式读仓）。
- `node tests/live-write-smoke.mjs`：真实写链路；需 `GHBROKER_LIVE_WRITE=1` + 可清理目标仓 + 写权限令牌；验证 `git_push` 提交、出参映射与同幂等键重放，可选 `create_repo`；测后需手动清理临时文件 / 仓。
- `node tests/e2e-real.mjs`：官方 server 直连脚手架；需 `GHBROKER_E2E=1` + 二进制 + 凭证。

诊断脚本（从 env 读令牌，不回显）：

- `scripts/probe-tokens.mjs`：核对账号 / scope / 仓库读权限。
- `scripts/probe-boundary.mjs`：只读边界矩阵（可见仓 / 角色权限 / contents·issues·pulls·workflows 状态码，无写副作用）。

### 真实环境实测覆盖

经完整 broker stdio 链路（配置 → 路由 → 子进程编排 → 官方转发）验证：

- **只读**：两个 Fine-grained PAT（全量仓 / 指定仓）+ 一个 Classic PAT（强制显式、scope `repo`）并存；工具清单、`list_credential_profiles` 不泄漏 `*_ref`、`check_access` 路由、`search_repositories` 转发、`get_file_contents` 读仓、受限 profile 显式选中独立注入转发均通过。
- **跨账号拒绝**：classic profile 显式访问非授权 owner，前置校验即返回 `owner_not_allowed`，不解析令牌、不转发。
- **真实写**：fine-grained 令牌经 broker `git_push` 成功提交并返回 `commit_sha` / `profile`；同幂等键重放命中 `idempotent_replay`，不产生第二次提交；临时提交已在测后清理。
- **审计脱敏**：记录不含令牌、`Authorization` 头或令牌片段。

## 故障排查

| 现象 / 错误码 | 排查方向 |
| :--- | :--- |
| `subprocess_unavailable` | 确认 `GHBROKER_SERVER_CMD` 二进制路径与版本；审计记录 `subprocess_pid` / `subprocess_restarted`；子进程 stderr 输出握手失败原因 |
| `github_401` | 令牌失效 / 过期；App / OAuth 编排层会刷新并重启子进程重试一次；刷新失败返回 `oauth_refresh_failed` |
| `github_403` | 令牌后台权限不足；capability / scope 与 GitHub 二次校验；Fine-grained 令牌不返回 `X-OAuth-Scopes`，权限以后台授权为准 |
| `github_404` | 仓库不存在，或令牌对该仓库不可见 |
| `rate_limited` | 触发 429 限流；代理不跨 profile 换号，需等待限流恢复 |
| `host_mismatch` | profile 绑定的 host 与目标实例不一致 |
| `ambiguous_profile` | 自动选号命中多个并列最高优先级 profile；在调用中显式指定 `credential_profile` |
| 审计在哪看 | 设置 `GHBROKER_AUDIT_FILE`，记录为 JSONL 每行一条 |
| Agent 侧读不到令牌 | 属预期：凭证由代理层与子进程隔离持有，不回 MCP 工具结果 |

## 安全边界

- MCP 工具不得返回 Token、私钥、client secret、Authorization 头；审计日志不记录令牌、私钥、文件全文或子进程环境变量。
- 权限校验失败不得转发到子进程或调用 GitHub API；不存在默认回退的「默认 Token」。
- 写操作超时 / 断连 / 取消后不自动重发；同一幂等键在途不重复提交、已提交重放结果；不默认 force push，非快进返回 `non_fast_forward`。
- 双令牌 profile 的读 / 写子进程句柄隔离，分别注入读令牌 / 写令牌，互不混用。
- 子进程只接收本 profile 令牌与最小运行时 / 网络 / TLS 白名单变量，不继承代理进程的其他 secret；白名单之外另有 secret 变量名兜底拦截。
- 远程 HTTP 传输生产环境应启用 TLS；明文 HTTP 仅用于本地回环。
- 不通过 MCP 工具修改凭证配置或 secret；不接受 Agent 传入任意本地路径读取文件。

## 当前未实现 / 路线图

- **App / OAuth 401 刷新真实 e2e**：刷新编排由替身测试覆盖，尚未在真实官方 server 上端到端实测。
- **远程引擎业务令牌注入**：连接鉴权已由 `remote_token_ref` 注入 `Authorization` 头；远程引擎如何接收 GitHub 业务令牌（本地子进程走 env 注入）尚未打通。
- **读操作跨账号扇出聚合**：当前每次调用只路由到单个 profile；扇出需独立并行策略、部分失败语义与结果合并去重，且不破坏写操作单凭证约束。
- **外部 KMS / 系统密钥链**：`SecretProvider` 接口已抽象，新增后端实现 `get(ref)/set(ref, value)` 并接入 scheme 分发即可；当前内置 `env:` 与 `local://`（0600 文件）。
- **Windows 内存硬限额**：POSIX 经 `/proc` 采样 RSS 连续超限退避重启；Windows 无可靠原生 pid RSS 来源，采样跳过，硬限额由容器 / cgroup / 系统进程限额兜底。
- **`create_repo` 真实建仓**：编排与幂等由替身覆盖，真实写脚手架已就绪；`git_push` 真实提交已验证，建仓尚未在真实环境执行。
- **官方全量工具透出**：当前收敛为 6 个自定义工具；放开工具面前需逐条登记映射表。

## 目录结构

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
  scripts/probe-tokens.mjs   诊断：账号 / scope / 读权限
  scripts/probe-boundary.mjs 只读边界矩阵（无写副作用）
config/profiles.example.json
tests/
  fixtures/fake-github-mcp.mjs   测试用替身 MCP server
```

## 许可证

[MIT](LICENSE) © 2026 M4RVIIS
