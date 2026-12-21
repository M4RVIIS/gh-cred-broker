/**
 * 子进程管理器（DESIGN 5.1 / 5.3）。
 *
 * 为每个 profile 维护一个官方 server 子进程通道：懒启动、令牌解析注入、最小环境白名单、
 * 崩溃 / 断连后的指数退避自愈。重启期间在途调用返回 subprocess_unavailable，不向其他 profile 漂移。
 * 代理关闭时终止全部子进程并清理句柄。
 *
 * 阶段边界：静态令牌（pat / pat_classic）、GitHub App 安装令牌、OAuth 用户令牌均接入解析；
 * OAuth 刷新经 refreshProfile 编排，刷新成功后重启子进程注入新令牌。
 */

import type { ProfileConfig } from "../types.js";
import type { SecretProvider } from "../secret/provider.js";
import { SecretUnavailableError } from "../secret/provider.js";
import type { AppResolver } from "../credentials/githubApp.js";
import type { OAuthResolver } from "../credentials/oauth.js";
import { classifyToolError } from "../errors.js";
import { buildChildEnv } from "./envAllowlist.js";
import {
  McpChildClient,
  SubprocessUnavailableError,
  type SpawnSpec,
} from "./client.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export type HandleStatus =
  | "pending"
  | "ready"
  | "restarting"
  | "unavailable"
  | "closed";

export interface HandleView {
  profile: string;
  status: HandleStatus;
  pid: number | null;
  restartCount: number;
  tools: string[];
}

interface Handle {
  profile: ProfileConfig;
  client: McpChildClient | undefined;
  status: HandleStatus;
  restartCount: number;
  restartTimer: NodeJS.Timeout | undefined;
  pendingStart: Promise<void> | undefined;
}

export interface ManagerOptions {
  /** 官方 server 可执行命令；缺省读 GHBROKER_SERVER_CMD，再缺省 github-mcp-server */
  command?: string;
  /** 启动参数；缺省读 GHBROKER_SERVER_ARGS（逗号分隔），再缺省 ["stdio"] */
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  maxConcurrent?: number;
  backoffInitialMs?: number;
  backoffMaxMs?: number;
  /** GitHub App 安装令牌解析器；未注入时 github_app profile 标记不可用 */
  appResolver?: AppResolver;
  /** OAuth 用户令牌解析/刷新器；未注入时 oauth profile 标记不可用 */
  oauthResolver?: OAuthResolver;
}

const DEFAULT_BACKOFF_INITIAL_MS = 500;
const DEFAULT_BACKOFF_MAX_MS = 10_000;

export class SubprocessManager {
  private readonly handles = new Map<string, Handle>();
  private readonly secrets: SecretProvider;
  private readonly command: string;
  private readonly args: string[];
  private readonly cwd?: string;
  private readonly timeoutMs?: number;
  private readonly maxConcurrent?: number;
  private readonly backoffInitialMs: number;
  private readonly backoffMaxMs: number;
  private readonly appResolver?: AppResolver;
  private readonly oauthResolver?: OAuthResolver;
  private shuttingDown = false;

  constructor(secrets: SecretProvider, options: ManagerOptions = {}) {
    this.secrets = secrets;
    this.command =
      options.command ?? process.env.GHBROKER_SERVER_CMD ?? "github-mcp-server";
    this.args =
      options.args ?? parseArgsEnv(process.env.GHBROKER_SERVER_ARGS) ?? ["stdio"];
    this.cwd = options.cwd;
    this.timeoutMs = options.timeoutMs;
    this.maxConcurrent = options.maxConcurrent;
    this.backoffInitialMs = options.backoffInitialMs ?? DEFAULT_BACKOFF_INITIAL_MS;
    this.backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
    this.appResolver = options.appResolver;
    this.oauthResolver = options.oauthResolver;
  }

  /** 按 profile 拉起（幂等；并发调用复用同一次启动）。入参可为 profile 或其名称。 */
  async ensureStarted(profile: ProfileConfig | string): Promise<HandleView> {
    const name = typeof profile === "string" ? profile : profile.name;
    let handle = this.handles.get(name);
    if (!handle) {
      if (typeof profile === "string") {
        throw new SubprocessUnavailableError(`unknown profile: ${name}`);
      }
      handle = this.newHandle(profile);
      this.handles.set(name, handle);
    }
    if (handle.status === "unavailable" || handle.status === "closed") {
      return this.view(handle);
    }
    if (handle.pendingStart) {
      await handle.pendingStart;
    } else if (handle.status === "restarting") {
      // 退避重启已排程：等待一拍再返回视图，避免与重启定时器竞争拉起
      await new Promise((r) => setTimeout(r, this.backoffInitialMs));
    } else if (handle.status !== "ready") {
      handle.pendingStart = this.spawn(handle);
      await handle.pendingStart;
    }
    return this.view(handle);
  }

  /** 取 ready 通道并转发一次 tools/call；不可用抛 subprocess_unavailable。 */
  async callTool(
    profileName: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<CallToolResult> {
    const handle = this.handles.get(profileName);
    if (!handle || handle.status !== "ready" || !handle.client) {
      throw new SubprocessUnavailableError(`profile=${profileName}`);
    }
    return handle.client.callTool(toolName, args);
  }

  /** 全部句柄摘要（不含令牌 / 环境变量）。 */
  listStatus(): HandleView[] {
    return [...this.handles.values()].map((h) => this.view(h));
  }

  /** 取单个 profile 句柄视图（pid / 重启次数 / 工具名）；不存在返回 undefined。 */
  getView(profileName: string): HandleView | undefined {
    const handle = this.handles.get(profileName);
    return handle ? this.view(handle) : undefined;
  }

  /**
   * 转发一次 tools/call；若 App/OAuth 拿到 github_401，做一次：清/刷新令牌 → 重启子进程 → 重试一次。
   * Classic / 静态 PAT 不做 401 刷新重试。返回结果与是否发生过重试。
   */
  async callToolWithUnauthorizedRetry(
    profile: ProfileConfig,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ result: CallToolResult; retried: boolean }> {
    let result = await this.callTool(profile.name, toolName, args);
    if (profile.type === "pat" || profile.type === "pat_classic") {
      return { result, retried: false };
    }
    if (!result.isError || classifyToolError(result) !== "github_401") {
      return { result, retried: false };
    }

    if (profile.type === "github_app") {
      this.appResolver?.invalidate();
    } else if (profile.type === "oauth") {
      await this.oauthResolver?.refresh(profile);
    } else {
      return { result, retried: false };
    }

    await this.restartProfile(profile.name);
    await this.waitReady(profile.name);
    result = await this.callTool(profile.name, toolName, args);
    return { result, retried: true };
  }

  /** 终止全部子进程、清理定时器与句柄。 */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const tasks: Array<Promise<void>> = [];
    for (const handle of this.handles.values()) {
      if (handle.restartTimer) clearTimeout(handle.restartTimer);
      tasks.push(handle.client?.close() ?? Promise.resolve());
      handle.status = "closed";
    }
    await Promise.allSettled(tasks);
    this.handles.clear();
  }

  private newHandle(profile: ProfileConfig): Handle {
    return {
      profile,
      client: undefined,
      status: "pending",
      restartCount: 0,
      restartTimer: undefined,
      pendingStart: undefined,
    };
  }

  private async spawn(handle: Handle): Promise<void> {
    if (this.shuttingDown) return;
    handle.status = "pending";

    let token: string;
    try {
      token = await this.resolveToken(handle.profile);
    } catch (err) {
      // 令牌不可用 / 类型未接入：不重启，标记 unavailable
      handle.status = "unavailable";
      handle.pendingStart = undefined;
      if (err instanceof SecretUnavailableError) throw err;
      throw new SecretUnavailableError("profile token");
    }

    const env = buildChildEnv({ token, host: handle.profile.host });
    const spec: SpawnSpec = {
      command: this.command,
      args: this.args,
      env,
      cwd: this.cwd,
    };

    const client = new McpChildClient(spec, {
      timeoutMs: this.timeoutMs,
      maxConcurrent: this.maxConcurrent,
      onClose: () => this.scheduleRestart(handle),
      onError: () => this.scheduleRestart(handle),
    });

    try {
      await client.connect();
    } catch (err) {
      await client.close().catch(() => undefined);
      handle.client = undefined;
      handle.pendingStart = undefined;
      // 握手失败：纳入退避重启；若为令牌问题上层 ensureStarted 已先拦截
      this.scheduleRestart(handle);
      throw err instanceof Error ? err : new SubprocessUnavailableError();
    }

    handle.client = client;
    handle.status = "ready";
    handle.pendingStart = undefined;
  }

  /** 解析注入子进程的令牌；App 取短期安装令牌、OAuth 取访问令牌，私钥/客户端 secret 不下发。 */
  private async resolveToken(profile: ProfileConfig): Promise<string> {
    if (profile.type === "pat" || profile.type === "pat_classic") {
      const ref =
        profile.secret_ref ?? profile.write_token_ref ?? profile.read_token_ref;
      if (!ref) throw new SecretUnavailableError("missing token ref");
      return this.secrets.get(ref);
    }
    if (profile.type === "github_app") {
      if (!this.appResolver) {
        throw new SecretUnavailableError("app resolver not configured");
      }
      const installation = await this.appResolver.resolve(profile);
      return installation.token;
    }
    if (profile.type === "oauth") {
      if (!this.oauthResolver) {
        throw new SecretUnavailableError("oauth resolver not configured");
      }
      return this.oauthResolver.resolve(profile);
    }
    throw new SecretUnavailableError(`${profile.type} token not supported yet`);
  }

  /**
   * 主动重启某 profile 子进程（令牌轮换 / 401 后注入新令牌）。
   * 关闭旧通道后走退避重启；重启期间在途调用返回 subprocess_unavailable。
   */
  async restartProfile(profileName: string): Promise<void> {
    const handle = this.handles.get(profileName);
    if (!handle || this.shuttingDown) return;
    await handle.client?.close().catch(() => undefined);
    handle.client = undefined;
    this.scheduleRestart(handle);
  }

  /**
   * 刷新 OAuth 令牌并重启对应子进程以注入新访问令牌（DESIGN 8.4）。
   * 刷新失败抛 OAuthRefreshFailedError（`oauth_refresh_failed`），不重启、不沿用旧令牌。
   */
  async refreshProfile(profileName: string): Promise<void> {
    const handle = this.handles.get(profileName);
    if (!handle || this.shuttingDown) return;
    if (!this.oauthResolver) {
      throw new SecretUnavailableError("oauth resolver not configured");
    }
    // 刷新失败直接冒泡：不写旧令牌、不重启
    await this.oauthResolver.refresh(handle.profile);
    await this.restartProfile(profileName);
  }

  /** 轮询等待句柄回到 ready；超时抛 subprocess_unavailable。 */
  private async waitReady(profileName: string, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const handle = this.handles.get(profileName);
      if (handle?.status === "ready") return;
      if (Date.now() > deadline) {
        throw new SubprocessUnavailableError(`restart timeout: ${profileName}`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  private scheduleRestart(handle: Handle): void {
    if (this.shuttingDown || handle.status === "closed") return;
    if (handle.restartTimer) return;
    handle.status = "restarting";
    const delay = Math.min(
      this.backoffInitialMs * 2 ** handle.restartCount,
      this.backoffMaxMs,
    );
    handle.restartTimer = setTimeout(() => {
      handle.restartTimer = undefined;
      handle.restartCount += 1;
      // 挂到 pendingStart：ensureStarted 并发调用可复用等待同一轮重启
      handle.pendingStart = this.retryStart(handle);
    }, delay);
  }

  private async retryStart(handle: Handle): Promise<void> {
    if (this.shuttingDown) return;
    try {
      await this.spawn(handle);
    } catch {
      this.scheduleRestart(handle);
    }
  }

  private view(handle: Handle): HandleView {
    return {
      profile: handle.profile.name,
      status: handle.status,
      pid: handle.client?.pid ?? null,
      restartCount: handle.restartCount,
      tools: handle.client?.cachedToolNames ?? [],
    };
  }
}

function parseArgsEnv(raw: string | undefined): string[] | undefined {
  if (!raw || raw.trim() === "") return undefined;
  return raw
    .split(",")
    .map((a) => a.trim())
    .filter((a) => a.length > 0);
}
