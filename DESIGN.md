# gh-cred-broker — GitHub Credential Broker for AI Agents（修订稿 v2）

> 本稿在初版基础上，对照官方 `github/github-mcp-server` 源码核实后修订。文内标注 **[修订]** 的为相对初版变更；**[需确认]** 为实现前必须核实的外部前提。

## 项目命名

- 项目名：`gh-cred-broker`
- 全称：GitHub Credential Broker
- 中文名：GitHub 凭证代理与选号路由器

## 0. 给实现 Agent 的执行指令

请严格按本文档实现。遇到未明确规定的细节时，选择**更安全、默认拒绝**的方案。不得新增任何会向 Agent 返回 Token、私钥、client secret、Authorization Header 的 MCP 工具或日志字段。

本项目**以官方 `github/github-mcp-server` 为执行引擎做一层代理**，主路线**不 fork 其源码**：在官方 MCP Server 外面构建一层凭证路由代理，为每个凭证 profile 启动一个 pinned 的官方 server 子进程，子进程只接收属于自己的 token 和最小环境变量白名单。Agent 与代理对话，代理选号、校验权限、转发工具调用，Agent 永不接触凭证材料。

**[修订]** 备选路线（进程内包装 / fork）及其触发条件见第 15 节，仅在工具面放开到官方全量工具时重新评估，MVP 不采用。

建议实现语言：TypeScript（代理层） + 官方 `github-mcp-server` 作为子进程二进制/容器执行引擎。MCP 传输优先 `stdio`；远程场景使用 TCP+TLS（Windows 无 Unix socket，见 5.5）。

## 1. 项目目标

构建一个 MCP Server / 连接器，让 AI Agent 能够：

- 管理多个 GitHub 身份凭证：**Fine-grained PAT、Classic PAT、GitHub App、OAuth App 用户令牌**。
- 通过"选号"参数或自动路由，使用合适凭证执行**创建仓库、推送文件更新**等操作。
- **在不接触凭证原文的前提下完成操作**，凭证只在代理层和子进程之间流转。

**为什么主路线是代理层，而不是 fork 官方源码：**

- 官方 `github-mcp-server` 的凭证模型是**启动时静态绑定**，`GITHUB_PERSONAL_ACCESS_TOKEN` 在 server 启动时注入，整个生命周期共用（已核对源码：`cmd/github-mcp-server/main.go` 读取单 token，stdio 链路在启动期构造固定 client）。
- 官方推荐的"多实例"直接并联方案会导致 **tool-list 膨胀**和 **Agent 不知道调哪个 server** 的问题；本项目用代理层做统一工具面 + 路由编排来规避。
- **[需确认]** "官方明确不接受多账号功能合入主仓库"这一说法在官方 README 中未查到表述，需到 GitHub issues/discussions 核实并附出处后再写入对外文档。
- 社区参照（仅了解思路与问题域，不照搬其架构、术语或配置）：
  - **`@cldmv/gh-broker`**（github.com/CLDMV/gh-broker，Apache-2.0，**已核实**）：同类的"凭证路由 MCP 代理"思路——代理持有多份凭证、按仓库归属和读写模式选号，Agent 不接触凭证原文。**差异**：它走单 daemon + 官方托管 MCP 的形态，不是本项目采用的"每 profile 本地子进程"路线；其具体工具划分、部署模型不在本项目规格内。
  - **[需确认]** `@alfe.ai/github-mcp`：包名与"为每个账号启动 pinned 子进程、要求显式指定 login"的描述仍待核实。
  - 其他对标：Octoswitch、`unified-github-mcp-server`。

**非目标：**

- 不做多租户 SaaS。
- 不做凭证管理 UI。
- 不通过 MCP 工具创建、修改、删除凭证配置。
- MVP 不支持任意本地目录直接推送；只支持文件变更列表原子提交。
- 不自动创建 PAT。
- 默认不实现高风险仓库设置修改操作。

## 2. 核心安全原则

1. **Agent 可以行动，但永不持有凭证。** 凭证只在代理层和子进程之间流转，Agent 看到的只有工具调用结果。
2. **默认拒绝。** 没有匹配路由或权限不足时直接报错，不回退到默认 Token。
3. **操作级权限前置校验。** 在转发到官方子进程之前，根据 profile 声明的能力或 scopes 判断是否允许该操作。
4. **凭证存储与 Agent 隔离。** 凭证存于 SecretProvider，代理读取；Agent 进程不可读。本地文件 secret store 以独立系统用户持有，Agent 通过 socket 只传 MCP 帧、不传凭证材料。
5. **子进程最小环境。** 每个官方子进程只接收自己的 token 和最小运行时/TLS/代理环境变量白名单，不继承代理进程的其他 secret。
6. **日志脱敏。** 审计日志不得记录 Token、私钥、client secret、Authorization Header。
7. **默认不 force push。** 冲突时返回错误，不覆盖远端历史。
8. **Classic PAT 默认不参与自动选号。** Classic PAT 的 scope 粒度过粗，只能作为兼容性后备，必须显式指定 profile。
9. **写操作幂等防护。** 写工具在超时、断连或被 Agent 取消后**不得自动重发**，避免重复创建 issue/comment/PR/merge；在途写调用需有唯一标识与状态记录。
10. **高风险写二次确认（远期可选，MVP 不做）。** `administration`、删除类操作未来可引入一次性验证码通过后再执行；验证码不下发为长期凭证。

**[修订] 信任边界补充：**

- 代理进程是信任边界内的**凭证持有者**：SecretProvider 解析出的明文只存在于代理内存与子进程环境之间。
- 子进程是"单凭证执行引擎"，只拿到本次注入的短期/静态令牌，不感知其他 profile。
- 代理进程自身不向 Agent 暴露任何读取/回显凭证的工具；错误信息、日志、工具结果中不得出现凭证原文。

## 3. 架构

```text
Agent
  │ MCP tools（统一工具面，收敛后的自定义工具集）
  ▼
gh-cred-broker（代理层，本项目）
  ├─ Tool Layer：list_credential_profiles / check_access / create_repo / git_push
  ├─ Router：选号、权限前置校验、默认拒绝
  ├─ Credential Resolver
  │    ├─ FineGrainedPatResolver
  │    ├─ ClassicPatResolver
  │    ├─ GitHubAppResolver（JWT + installation token 缓存）
  │    └─ OAuthResolver（access token + refresh）
  ├─ SecretProvider：读取/更新 secret，不向 Tool 返回原文
  ├─ Subprocess Manager：为每个 profile 维护 pinned 官方 server 子进程（MCP client 通道）
  └─ Audit Logger：JSONL 审计

  │ stdio（默认）/ TCP+TLS（远程）
  ▼
官方 github-mcp-server 子进程 #1（绑定 profile A 的令牌）
官方 github-mcp-server 子进程 #2（绑定 profile B 的令牌）
...
```

**[修订] 代理层的职责**：选号、权限前置校验、secret 解析、子进程生命周期管理与 MCP 协议对接、审计。

**[修订] 子进程的职责**：作为单凭证执行引擎，承接被转发的官方工具调用（如 `create_repository`、`push_files`）。子进程**不参与路由决策**，也不感知其他 profile 的存在。

> 说明：MVP 工具面是**收敛后的自定义工具集**（第 6 节四个工具），并非把官方几十个工具原样拼接透出。代理工具与官方子进程工具的映射见 6.6。

## 4. 凭证模型

配置文件 `config/profiles.json`，不得包含明文 secret，只包含 `*_ref` 引用。

```json
{
  "profiles": [
    {
      "name": "personal-pat",
      "type": "pat",
      "host": "https://github.com",
      "secret_ref": "local://github/personal-pat",
      "priority": 10,
      "allowed_owners": ["M4RVIIS"],
      "allowed_repos": ["M4RVIIS/*"],
      "capabilities": ["contents:read", "contents:write", "repository_creation:write"],
      "requires_explicit": false,
      "auto_selectable": true
    },
    {
      "name": "legacy-classic",
      "type": "pat_classic",
      "host": "https://github.com",
      "secret_ref": "local://github/classic-legacy",
      "priority": 5,
      "scopes": ["repo", "workflow"],
      "allowed_owners": ["M4RVIIS"],
      "requires_explicit": true,
      "auto_selectable": false,
      "allow_admin_ops": false
    },
    {
      "name": "org-app",
      "type": "github_app",
      "host": "https://github.com",
      "app_id": 12345,
      "private_key_ref": "local://github/org-app-private-key",
      "installations": { "my-org": 67890 },
      "priority": 20,
      "allowed_owners": ["my-org"],
      "capabilities": ["contents:write", "repository_creation:write"],
      "requires_explicit": false,
      "auto_selectable": true
    },
    {
      "name": "oauth-user",
      "type": "oauth",
      "host": "https://github.com",
      "client_id": "Iv1.xxxx",
      "client_secret_ref": "local://github/oauth-client-secret",
      "access_token_ref": "local://github/oauth-access-token",
      "refresh_token_ref": "local://github/oauth-refresh-token",
      "priority": 1,
      "allowed_owners": ["M4RVIIS"],
      "capabilities": ["contents:write"],
      "requires_explicit": true,
      "auto_selectable": false
    }
  ],
  "routing": { "default": "deny" }
}
```

### 4.1 SecretProvider 接口

```ts
interface SecretProvider {
  get(ref: string): Promise<string>;
  set(ref: string, value: string): Promise<void>;
}
```

实现要求：

- MCP Tool 不得调用 `get` 后返回结果。
- 本地文件实现必须 `0600`，路径不可在仓库内；生产环境应使用独立系统用户、systemd-creds、容器 secret 或外部 KMS。
- 读取失败返回 `credential_unavailable`，不得回显 ref 内容。

### 4.2 Fine-grained PAT / GitHub App / OAuth：capabilities

统一使用能力字符串：

- `contents:write`：推送文件、创建 commit。
- `repository_creation:write`：创建新仓库。
- `administration:write`：修改仓库设置、删除仓库等高风险能力；MVP 不默认授予。
- `workflows:write`：修改 `.github/workflows/*`。
- `pull_requests:write`、`issues:write`：按需扩展。

能力声明是**代理侧白名单**，GitHub 实际权限仍会二次校验。

**[修订]** Fine-grained PAT 的实际仓库/账号权限无法从 token 本身结构化读出，也不返回 `X-OAuth-Scopes` 响应头；能力以配置声明为准，首次使用时可调用 GitHub API 探测并记录偏差。capability 词汇需与 GitHub 仓库权限名建立对照（见 4.4 映射表）。

**读/写双令牌模式（已落地）：** 一个 profile 可拆分为 `read_token_ref` 与 `write_token_ref` 两份细粒度 PAT，读操作走读令牌、写操作走写令牌；双令牌 profile 按读/写隔离子进程句柄。仅配置单个 `secret_ref` 时读写共用同一子进程与令牌。`read_token_ref` 与 `write_token_ref` 必须成对出现。

### 4.3 Classic PAT：scopes 双轨校验

Classic PAT 没有细粒度 capabilities，使用 scopes 列表。代理侧必须维护 operation → 最小 scope 的映射（见 4.4）。

Classic PAT 的 scopes 可从 profile 配置读取，也可通过 GitHub 响应头 `X-OAuth-Scopes` 推断；配置与实际不一致时**以更严格的一方为准**。官方 MCP Server 本身也会在 Classic PAT 下根据 token scopes 自动隐藏无权限工具，但代理层的前置校验是**额外的安全边界**，不能依赖子进程的过滤。

### 4.4 **[修订]** operation → 权限映射表

| operation | Fine-grained / App / OAuth 所需 capability | Classic 所需 scope | 备注 |
| :--- | :--- | :--- | :--- |
| `create_repo` | `repository_creation:write`（或 `administration:write`） | `repo` | Classic 的 `repo` 隐式包含创建仓库 |
| `git_push`（普通文件） | `contents:write` | `repo` | `repo` 覆盖仓库内容写入 |
| `git_push`（含 `.github/workflows/`） | `contents:write` + `workflows:write` | `repo` + `workflow` | `workflow` 是独立 scope |
| `search_repos`（只读） | `contents:read` | `repo` | 仓库元数据搜索 |
| `get_file`（只读） | `contents:read` | `repo` | 文件 / 目录内容读取 |
| `modify_repo_settings`（MVP 不暴露） | `administration:write` | `repo` + `allow_admin_ops: true` | 默认拒绝；错误码 `admin_operation_disabled` |

> 后续新增操作时，必须先在此表登记最小 capability/scope，再接入路由与前置校验。

## 5. 子进程管理（Subprocess Manager）

这是本项目与 fork 源码方案的**关键区别**。

### 5.1 每个 profile 一个子进程

- 代理启动时为每个 **available 且未过期**的 profile 启动一个官方 `github-mcp-server` 子进程。
- 子进程的启动参数中注入该 profile 对应的 `GITHUB_PERSONAL_ACCESS_TOKEN`（对于 GitHub App / OAuth，注入的是**解析后的短期访问令牌**，不是长期 secret）；并按 profile 的 `host` 注入 `GITHUB_HOST`。
- 子进程只接收**自己的 token** 和最小环境变量白名单（运行时依赖、TLS、代理配置等），不继承代理进程的其他环境变量。
- 子进程的 `stdio` 或 socket 由代理持有，Agent 不直接与子进程通信。

### 5.2 **[修订]** MCP 协议对接（代理作为 MCP client）

代理对每个子进程不是简单透传 stdin/stdout，而是作为 MCP **client** 走完整协议：

1. 启动子进程 → 等待 stdio 帧通道就绪；
2. `initialize` 握手，记录子进程协议版本与能力；
3. `tools/list` 拉取可用工具并缓存工具清单；
4. 业务调用走 `tools/call`，按 profile 把子进程句柄与会话绑定。

需实现：调用超时、并发上限、请求 ID 关联、握手失败上报 `subprocess_unavailable`。

### 5.3 **[修订]** 生命周期与自愈

- profile 不可用或过期 → 不启动子进程，路由直接返回 `credential_unavailable` 或 `profile_expired`。
- GitHub App / OAuth 令牌刷新 → 代理更新令牌后**重启该子进程**以注入新令牌（重启比进程环境热更新更简单、更安全）。
- **[修订]** 子进程崩溃、非零退出、心跳超时：进入退避重启；重启期间在途调用返回 `subprocess_unavailable`，不向其他 profile 漂移。
- **[修订]** 设置常驻进程数与内存上限；profile 数量较多时评估按需懒启动（首次路由命中时再拉起）。内存采样在 POSIX 经 `/proc/<pid>/status` 读 RSS，连续超限退避重启；Windows 无可靠原生 pid RSS 来源，采样跳过，硬限额交给容器 / cgroup / 系统进程限额。
- 代理关闭 → 终止所有子进程，清理子进程句柄与临时状态。

### 5.4 为什么用子进程而不是 `TokenProvider`

官方 server 内部存在 `TokenProvider func() string`（进程内动态刷新令牌钩子）。代理模式下**不启用它**：

- `TokenProvider` 是进程内注入，所有请求共享同一个 server 进程和工具面；若用它做多账号，仍需把路由逻辑塞进官方 server 内部，回到 fork/侵入式改造路线。
- 子进程模式把**凭证隔离**和**官方 server 复用**解耦：官方 server 始终是"单凭证、单账号"的标准形态，代理层负责多账号编排。官方升级时只需替换子进程二进制，代理层不需要解冲突。

### 5.5 **[修订]** 传输选型与版本基线

- **stdio**：本地默认，子进程通过管道通信，跨平台可用。
- **远程**：优先 TCP+TLS；**Windows 不支持 Unix socket**，不要把 Unix socket 作为 Windows 部署路径。远程引擎连接鉴权由 profile `remote_token_ref` 解析为 `Authorization` 头；GitHub 业务令牌如何注入远程引擎（本地子进程走 env）尚未打通。
- **版本基线**：子进程官方二进制锁定版本 **≥ 1.1.2**。历史版本（0.22.0–1.1.1）在 HTTP lockdown 模式存在进程级缓存串首个用户身份的问题（CVE-2026-48529）；进程隔离虽已规避同类面，但仍应使用修复版本。
- 官方提供 linux/windows/darwin 预编译 release 二进制，或直接使用官方 Docker 镜像 `ghcr.io/github/github-mcp-server`；**[需确认]** 发布包下载地址与校验方式在 README 中记录。

## 6. MCP 工具接口（Agent 可见的统一工具面）

代理向 Agent 暴露**一套收敛后的统一工具面**，而不是 N 个子进程工具列表的拼接。工具调用中可以携带 `credential_profile` 参数用于选号。

### 6.1 `list_credential_profiles`

输入：`{}`

输出：只返回摘要，不返回 secret_ref、Token、私钥。

```json
{
  "profiles": [
    {
      "name": "personal-pat",
      "type": "pat",
      "host": "https://github.com",
      "available": true,
      "expires_at": "2026-03-01T00:00:00Z",
      "allowed_owners": ["M4RVIIS"],
      "capabilities": ["contents:write", "repository_creation:write"],
      "requires_explicit": false,
      "selection": "auto"
    },
    {
      "name": "legacy-classic",
      "type": "pat_classic",
      "host": "https://github.com",
      "available": true,
      "scopes": ["repo", "workflow"],
      "requires_explicit": true,
      "auto_selectable": false,
      "selection": "explicit"
    }
  ]
}
```

### 6.2 `check_access`

输入：`operation`、`owner`、`repo`、可选 `credential_profile`、可选 `host`。

输出：`allowed`、`profile`、`required_capabilities`、`required_scopes`、`reason`。

拒绝时 `reason` 为 `no_matching_profile`、`capability_missing`、`scope_missing`、`profile_expired`、`ambiguous_profile`、`owner_not_allowed`、`host_mismatch` 等。

### 6.3 `create_repo`

输入：`name`、`owner`（可选）、`visibility`、`description`（可选）、`credential_profile`（可选）、`host`（可选）。

所需能力：Fine-grained/GitHub App/OAuth 需要 `repository_creation:write` 或 `administration:write`；Classic PAT 需要 `repo` scope。

输出：`full_name`、`html_url`、`default_branch`、`profile`。

**执行方式**：代理选号并通过权限校验后，将工具调用转发到对应子进程的 `create_repository` 工具（见 6.6 映射表）。

### 6.4 `git_push`

输入：`owner`、`repo`、`branch`、`message`、`files`（路径 + 内容 + encoding）、`credential_profile`（可选）、`host`（可选）。

规则：

- `branch` 不存在时，从仓库**默认分支**创建（对齐官方 `push_files` 行为；官方无 `base_branch` 入参，见 6.6）。
- `branch` 已存在时，以该分支头为 parent 更新，`force=false`；非 fast-forward 返回 `non_fast_forward`。
- 文件路径禁止绝对路径、`..`、空路径。
- 任一文件路径以 `.github/workflows/` 开头时：Fine-grained/GitHub App/OAuth 要求 `workflows:write`；Classic PAT 要求 `workflow` scope。
- 所需基础能力：`contents:write`；Classic PAT 需要 `repo` scope。

输出：`commit_sha`、`branch`、`pushed: true`、`profile`。

**[修订] 执行方式（已对齐官方源码核实结论）**：

- **主路径**：转发到对应子进程的官方 `push_files` 工具——官方已支持"多文件单 commit"，底层走 Git Data API（blob/tree/commit/ref），无需代理自行组合单文件接口。
- **后备路径**：仅当官方工具不可用或能力不足时，代理层直连 Git Data API 完成原子 commit；该路径同样**必须先过代理层权限前置校验**，不得绕过。
- 官方 `push_files` 的 tree entry mode 固定 `100644`，不支持可执行位（`100755`）与符号链接；如有此类需求走后备路径并显式记录限制。

### 6.5 `modify_repo_settings`（默认不暴露）

MVP **不暴露**此工具。如后续实现，必须：

- 只能显式指定 profile，不参与自动选号。
- Fine-grained/GitHub App/OAuth 需要 `administration:write`。
- Classic PAT 需要 `repo` scope 且 profile 必须显式 `allow_admin_ops: true`。
- 默认拒绝，错误码 `admin_operation_disabled`。

### 6.6 **[修订]** 代理工具 ↔ 官方工具映射表

每条登记执行路径（转发到官方执行引擎 / 代理本地处理）、只读/写标记与所需权限。

| 代理工具 | 官方工具 / 执行路径 | 执行路径 | 说明 |
| :--- | :--- | :--- | :--- |
| `list_credential_profiles` | 无（代理自有） | 本地处理 | 只读 profile 摘要，不转发 |
| `check_access` | 无（代理自有） | 本地处理 | 前置权限校验，不转发 |
| `create_repo` | `create_repository` | 转发 | 入参按官方 schema 转换 |
| `git_push` | `push_files`（主）；代理直连 Git Data（后备） | 转发 | 多文件单 commit；分支不存在从默认分支建 |
| `search_repositories` | `search_repositories` | 转发 | 只读；走读令牌 |
| `get_file_contents` | `get_file_contents` | 转发 | 只读；路径前置校验；走读令牌 |
| （未来）其他读类 | 对应官方读工具 | 转发 | 放开工具面时再登记映射；读操作是否跨账号扇出需单独定策略 |

> 新增转发工具前，必须在此表登记官方工具名、执行路径、入参/出参转换、只读/写标记与所需权限。

## 7. 路由与选号算法

输入：operation、owner、repo、host、可选 credential_profile。

1. 校验 operation 合法。
2. **显式指定 profile**：
   - 不存在 → `profile_not_found`
   - 检查 available、未过期、host 匹配、owner/repo 允许
   - 权限校验：Fine-grained/GitHub App/OAuth 检查 capabilities；Classic PAT 检查 scopes 映射
3. **未显式指定**：
   - 过滤出 available、未过期、host 匹配、owner/repo 匹配、权限满足的 profiles
   - `requires_explicit=true` 或 `auto_selectable=false` 的 profile 不参与自动选择
   - `type=pat_classic` 默认 `auto_selectable=false`，不参与自动选择
   - 0 个 → `no_matching_profile`
   - 1 个 → 选中
   - 多个 → 按 `priority` 降序；最高优先级并列则 `ambiguous_profile`，要求显式指定
4. 操作所需权限映射：按 4.4 表判定。
5. **任何失败都不得回退到其他凭证。**

**[修订]** 选号输出需标记选择方式：`explicit`（显式指定）或 `auto`（自动命中），写入审计。

**选号输出**：路由结果包含 `profile` 名称、host 与对应的**子进程句柄**，供执行层转发。

## 8. 各凭证类型的处理细节

### 8.1 Fine-grained PAT

- `FineGrainedPatResolver` 从 SecretProvider 读取 token 字符串。
- 权限校验走 capabilities 白名单。
- token 过期信息由 profile 配置或 SecretProvider 元数据提供；过期则路由返回 `profile_expired`，不启动子进程。

### 8.2 Classic PAT

- `ClassicPatResolver` 读取 token，权限校验走 scopes 映射。
- 可通过 `X-OAuth-Scopes` 响应头校验实际 scopes；配置与实际不一致时**以更严格的一方为准**。
- 默认 `requires_explicit: true`、`auto_selectable: false`。
- 显式指定但 scope 不足 → `scope_missing`，不回退到 Fine-grained PAT。
- `repo` scope 覆盖仓库设置修改等高危能力，代理层必须主动拦截 `modify_repo_settings`，除非 `allow_admin_ops: true`。
- README 必须标注：Classic PAT 仅作为兼容性后备，每个 Classic profile 应记录为何 Fine-grained PAT 无法替代。

### 8.3 GitHub App

- 用 App ID + 私钥生成 RS256 JWT，`iat` 提前 60 秒，`exp` 不超过 10 分钟。
- 通过 `POST /app/installations/{installation_id}/access_tokens` 获取安装令牌。
- 两级缓存：`(owner, repo) → installation_id`，`installation_id → { token, expires_at }`。
- 令牌到期前 5 分钟刷新；遇到 401 时失效缓存并重试一次，仅一次。
- **子进程注入的是安装令牌，不是私钥**。私钥只留在代理层，不进入子进程环境。
- 令牌刷新后，代理**重启对应子进程**。
- **[修订]** 重启期间在途调用按 5.3 策略处理（排队等待或返回 `subprocess_unavailable`）；若后续某操作由代理直连 API 完成，安装令牌可由代理直接持有，不必经子进程。

### 8.4 OAuth App

- 存储 access token、refresh token、client secret 的 secret_ref。
- access token 过期时用 refresh token 刷新，并 `SecretProvider.set` 更新。
- **[修订]** 若 GitHub OAuth 流程在刷新时轮换 refresh_token，需同时持久化新的 refresh_token。
- 默认 `requires_explicit: true`、`auto_selectable: false`。
- 刷新失败返回 `oauth_refresh_failed`，不得继续使用旧 token。
- 刷新后同样**重启对应子进程**。

## 9. 审计日志

JSONL，每行一条，字段：

```json
{
  "ts": "2026-01-01T00:00:00Z",
  "request_id": "uuid",
  "operation": "git_push",
  "profile": "personal-pat",
  "profile_type": "pat",
  "selection": "auto",
  "host": "https://github.com",
  "owner": "M4RVIIS",
  "repo": "demo",
  "scope_set": [],
  "subprocess_pid": 12345,
  "subprocess_restarted": false,
  "result": "success",
  "error_code": null
}
```

**[修订]** 新增字段：`selection`（explicit/auto）、`host`、`subprocess_restarted`。

禁止记录：Token、私钥、client secret、Authorization Header、文件全文、子进程环境变量。

## 10. 错误处理

统一错误码：

- `profile_not_found`
- `credential_unavailable`
- `profile_expired`
- `owner_not_allowed`
- `host_mismatch` **[修订]**
- `capability_missing`
- `scope_missing`
- `ambiguous_profile`
- `no_matching_profile`
- `admin_operation_disabled`
- `subprocess_unavailable` **[修订]**（含崩溃/重启中/握手失败）
- `github_401`
- `github_403`
- `github_404`
- `github_422`
- `non_fast_forward`
- `rate_limited`
- `invalid_path`
- `oauth_refresh_failed`

GitHub 返回 403 时不自动换号重试；返回错误并提示所需能力或 scope。401 仅对 GitHub App/OAuth 做一次刷新重试。**[修订]** 429（限流）不跨 profile 换号，按退避策略返回 `rate_limited`。

## 11. 目录结构建议

```text
gh-cred-broker/
  src/
    server.ts
    config.ts
    secret/provider.ts
    credentials/githubApp.ts
    credentials/oauth.ts
    routing/router.ts
    permissions.ts
    subprocess/manager.ts
    subprocess/client.ts        # [修订] MCP client 握手/调用通道
    subprocess/envAllowlist.ts
    subprocess/memoryMonitor.ts # RSS 采样（POSIX /proc；Windows 跳过）
    registry/writeRegistry.ts   # 写幂等注册表（在途/已提交/失败）
    tools/listProfiles.ts
    tools/checkAccess.ts
    tools/createRepo.ts
    tools/gitPush.ts
    tools/searchRepos.ts        # 只读：仓库搜索转发
    tools/getFile.ts            # 只读：文件内容转发
    audit.ts
  config/profiles.example.json
  tests/
  README.md
```

## 12. 实施阶段

1. **代理骨架**：MCP Server、配置加载、SecretProvider、`list_credential_profiles`、`check_access`。
2. **子进程管理器**：为每个 available profile 启动官方 `github-mcp-server` 子进程，注入令牌 + 最小环境白名单；实现 MCP client 握手与转发通道（stdio/TCP+TLS）、健康检查与自愈。
3. **Fine-grained PAT**：`create_repo`、`git_push`（主路径转发 `push_files`）。
4. **Classic PAT**：scopes 双轨校验、显式选号、`scope_missing`。
5. **GitHub App**：JWT、installation token 缓存、刷新后重启子进程、路由。
6. **OAuth**：access/refresh、refresh_token 轮换、显式 profile 策略、刷新后重启子进程。
7. **审计、错误码、路径校验、workflows 权限前置校验、host 维度路由。**
8. **测试与 README**（含版本基线、部署方式、安全边界）。

## 13. 验收标准

必须通过以下测试：

1. `list_credential_profiles` 不包含任何 secret 字段。
2. 未指定 profile 且 owner 无匹配时返回 `no_matching_profile`。
3. 显式指定不存在 profile 返回 `profile_not_found`。
4. Fine-grained PAT profile 可通过子进程创建私有仓库，并可推送 `README.md` 生成 commit。
5. 推送 `.github/workflows/ci.yml` 时，若 Fine-grained profile 无 `workflows:write`，在转发到子进程**之前**返回 `capability_missing`。
6. Classic PAT profile 默认不参与自动选号；显式指定且缺少 `workflow` scope 时返回 `scope_missing`。
7. Classic PAT profile 未设置 `allow_admin_ops: true` 时，`modify_repo_settings` 返回 `admin_operation_disabled`。
8. GitHub App 首次获取 installation token，第二次命中缓存；模拟 401 后刷新一次成功；刷新后子进程被重启并注入新令牌。
9. OAuth profile 默认不参与自动选号，必须显式指定；刷新后子进程被重启。
10. 审计日志中搜索不到 Token/私钥字符串；子进程环境变量中只包含自己的 token，不包含其他 profile 的 secret。
11. `git_push` 目标分支已存在且非 fast-forward 时返回 `non_fast_forward`，不 force。
12. 文件路径包含 `../` 返回 `invalid_path`。
13. Agent 进程的文件系统或环境变量中无法读取到任何 profile 的 token 原文。
14. **[修订]** profile 的 `host` 与目标实例不一致时返回 `host_mismatch`。
15. **[修订]** 子进程被杀死后，在途调用返回 `subprocess_unavailable`，并按退避策略重启；重启后新调用可正常路由。
16. **[修订]** 审计记录包含 `selection`（explicit/auto）与 `host`；自动选中与显式指定可区分。

## 14. 禁止事项

- 禁止任何 MCP 工具返回 Token、私钥、client secret、Authorization Header。
- 禁止在日志、错误消息、README 示例中写入真实 secret。
- 禁止默认回退到某个"默认 Token"。
- 禁止默认 force push。
- 禁止接受 Agent 传入任意本地路径读取文件。
- 禁止通过 MCP 工具修改凭证配置或 secret。
- 禁止在权限校验失败后继续转发到子进程或调用 GitHub API。
- 禁止 Classic PAT 在未显式指定的情况下被自动选中。
- 禁止对 Classic PAT 默认执行仓库设置修改、删除仓库等高风险操作。
- 禁止子进程继承代理进程的全部环境变量；必须使用最小环境白名单。
- **[修订]** MVP 阶段禁止把官方全量工具未加映射表地原样拼接透出；新增转发工具必须先登记 6.6 映射表。

> 说明：初版"禁止 fork 官方源码"调整为**主路线不 fork**。第 15 节给出备选路线与重新评估的触发条件。

## 15. **[修订]** 备选路线与触发条件

| 路线 | 形态 | 优点 | 代价 | 适用时机 |
| :--- | :--- | :--- | :--- | :--- |
| 主路线：代理 + 子进程 | 进程外编排，官方 server 单凭证形态 | 官方零侵入、升级换二进制即可、凭证进程隔离 | MCP client 协议对接工程量、常驻进程随 profile 增长 | MVP、工具面收敛为少量自定义工具 |
| 备选 A：进程内库包装 | 复用官方对外 `pkg/*`，自建 main 与 deps | 上游升级友好、无多进程 | stdio 装配需自行补齐，internal 行为不可直接复用 | 不愿维护多进程，但工具面仍收敛 |
| 备选 B：fork 源码 | 在 internal 层改凭证注入点 | 复用官方全部工具链、无多进程开销 | 需跟上游 rebase、维护工具链与发版 | 工具面放开到官方全量、多进程成本不可接受时再评估 |

> 外部还存在"单 daemon 进程内路由 + 转发官方托管 MCP"的形态（见第 1 节 gh-broker 参照），仅作思路了解，本项目当前不采用：它依赖官方托管端点与 OAuth 形态，离线/GHES 适配受限。

**重新评估信号**：当需要透出的官方工具超过约 10 个、或读操作需要跨账号扇出聚合、或常驻进程数成为瓶颈时，回到备选 A/B 做一次架构评审。

## 16. **[需确认]** 实现前必须核实的事项

1. 官方对"多账号/多 token"功能的公开立场：检索 GitHub issues / discussions / changelog，确认是否有明确拒绝或路线说明，记录出处。
2. ~~`@cldmv/gh-broker`~~ **已核实**：github.com/CLDMV/gh-broker，Apache-2.0；同类凭证路由代理，形态为单 daemon + 官方托管 MCP，非本项目子进程路线。仍待核实：`@alfe.ai/github-mcp` 包名与"每账号 pinned 子进程"描述。
3. 官方 release 二进制的下载地址、校验方式、最新稳定版本号；确认子进程版本锁定 ≥1.1.2 的具体取版方式（release tag / Docker 镜像 digest）。
4. OAuth App 刷新时是否轮换 refresh_token（对照 GitHub OAuth 文档），确认持久化逻辑。
5. 目标部署环境是否包含 GHES / ghe.com 实例；若有，补充对应 host 与 API 路径适配。
