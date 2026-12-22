# Changelog

本项目遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [1.0.0] - 2026-12-22

首个稳定版本。代理层编排 + 每 profile 本地官方 `github-mcp-server` 子进程，不 fork 官方源码。

### 凭证与路由
- 支持 Fine-grained PAT、Classic PAT、GitHub App（JWT + installation token）、OAuth 用户令牌（access/refresh 轮换）。
- 按 `host` / `owner` / `repo` / capability / scope 前置校验选号；显式指定或自动选号；任一失败拒绝，**不回退到其他凭证**。
- 读 / 写双令牌 profile 按操作隔离子进程句柄；Classic 强制显式、不参与自动选号；OAuth 强制显式。
- Classic scope 双轨交集（配置 ∩ 实际 `X-OAuth-Scopes` 探测，探测默认关闭）。

### 执行与安全
- 子进程最小环境白名单 + secret 变量名兜底拦截；凭证明文不回 MCP 工具结果、不落审计。
- 写操作幂等注册表（在途 / 已提交 / 失败，可选 JSONL 持久化）；非快进不 force push。
- JSONL 审计记录 selection / host / access / profile 类型 / 幂等键 / 子进程 pid / 重启标记，不落 secret。
- 统一错误码分类（401/403/404/422/429、非快进、路径非法、在途重复写等）。

### 运行时
- stdio 与可选 TLS 的 HTTP（Streamable HTTP）传输；远程执行引擎 `remote_url` + `remote_token_ref` 连接鉴权头。
- 常驻子进程数上限、心跳 ping、POSIX RSS 内存采样超限退避重启（Windows 跳过原生 RSS）。
- SecretProvider：`env:` 环境变量、`local://` 本地 0600 文件 store（目录 0700），Composite 按 scheme 分发；KMS 后端留接口。

### 工具面（收敛的自定义工具集）
- `list_credential_profiles`、`check_access`（代理本地）；`create_repo`、`git_push`、`search_repositories`、`get_file_contents`（转发官方执行引擎）。

### 测试
- 14 套离线替身冒烟（路由 / 协议 / 子进程 / 写工具 / classic / App / OAuth / 错误分类 / secret store / 双令牌 / 远程鉴权 / 内存）。
- env-gated 真实链路脚手架：只读 broker 全链路、真实写链路（`git_push` + 幂等重放）、官方 server 直连 e2e。

### 已知边界（不阻塞 1.0）
- App / OAuth 的 401 刷新重试仅由替身覆盖，未在真实官方 server 上端到端实测。
- 远程执行引擎的业务令牌注入未打通（连接鉴权头已支持）。
- 读操作跨账号扇出聚合未实现；外部 KMS / 系统密钥链未对接。

## 0.x 阶段

- `0.1–0.2`：骨架、配置 / SecretProvider、路由、MCP 子进程通道、环境白名单、生命周期与自愈。
- `0.3–0.4`：写工具入参与映射、Classic scope 双轨校验、admin 操作拦截。
- `0.5–0.6`：GitHub App JWT / installation token 缓存刷新；OAuth access/refresh 轮换与重启。
- `0.7–0.8`：审计字段、HTTP 错误分类、路径加固、host 路由、测试与 README。
- `0.9`：只读工具放开、双令牌分流、本地 secret store、写幂等、心跳/进程/内存上限、HTTP+TLS、HTTP scope 探测、远程引擎鉴权头、真实只读 / 写链路脚手架。
