/**
 * 单个官方 server 子进程的 MCP client 通道（DESIGN 5.2）。
 *
 * 代理作为 MCP client 走完整协议：initialize 握手 → tools/list 缓存 → tools/call 转发。
 * 提供请求超时、并发上限、断开 / 错误事件与生命周期清理。
 * 通道不可用时统一抛出 SubprocessUnavailableError（错误码 subprocess_unavailable），
 * 错误信息不携带令牌或子进程环境变量。
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

/** 子进程启动规格 */
export interface SpawnSpec {
  command: string;
  args?: string[];
  /** 已由 envAllowlist 收敛后的最小环境变量 */
  env: Record<string, string>;
  cwd?: string;
  /** 远程 endpoint（TCP/HTTP）；存在时不再 spawn 子进程（DESIGN 5.5） */
  remoteUrl?: string;
  /** 远程执行引擎连接鉴权令牌；仅 remoteUrl 场景使用，注入 Authorization 头，不回显 */
  remoteAuthToken?: string;
}

export type ChildStatus = "starting" | "ready" | "closed" | "error";

/** 通道不可用（崩溃 / 重启中 / 握手失败），对应 DESIGN 第 10 节错误码 */
export class SubprocessUnavailableError extends Error {
  readonly code = "subprocess_unavailable";
  constructor(detail?: string) {
    super("subprocess unavailable");
    this.name = "SubprocessUnavailableError";
    // detail 仅为内部分类，不回显令牌 / 环境 / 子进程 stderr 原文
    void detail;
  }
}

export interface McpChildClientOptions {
  clientName?: string;
  clientVersion?: string;
  /** 单次请求超时（ms） */
  timeoutMs?: number;
  /** 单通道在途并发上限 */
  maxConcurrent?: number;
  /** 心跳 ping 间隔（ms）；0 或缺省关闭主动探活 */
  heartbeatIntervalMs?: number;
  onClose?: (() => void) | undefined;
  onError?: ((err: Error) => void) | undefined;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_CONCURRENT = 8;

export class McpChildClient {
  private client: Client | undefined;
  private transport: Transport | undefined;
  private cachedTools: Tool[] = [];
  private status: ChildStatus = "starting";
  private active = 0;
  private readonly waitQueue: Array<() => void> = [];
  private closedByOwner = false;

  private readonly timeoutMs: number;
  private readonly maxConcurrent: number;
  private readonly heartbeatIntervalMs: number;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private readonly onClose?: () => void;
  private readonly onError?: (err: Error) => void;
  private readonly clientName: string;
  private readonly clientVersion: string;

  constructor(
    private readonly spec: SpawnSpec,
    options: McpChildClientOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 0;
    this.onClose = options.onClose;
    this.onError = options.onError;
    this.clientName = options.clientName ?? "gh-cred-broker";
    this.clientVersion = options.clientVersion ?? "1.0.0";
  }

  get currentStatus(): ChildStatus {
    return this.status;
  }

  get pid(): number | null {
    return (this.transport as StdioClientTransport | undefined)?.pid ?? null;
  }

  get cachedToolNames(): string[] {
    return this.cachedTools.map((t) => t.name);
  }

  /** 启动子进程并完成 initialize 握手；失败时清理并抛出 subprocess_unavailable。 */
  async connect(): Promise<void> {
    if (this.spec.remoteUrl) {
      // 远程执行引擎：经 Streamable HTTP 连接，不再 spawn 本地子进程；连接鉴权走 Authorization 头
      const requestInit: RequestInit | undefined = this.spec.remoteAuthToken
        ? { headers: { Authorization: `Bearer ${this.spec.remoteAuthToken}` } }
        : undefined;
      this.transport = new StreamableHTTPClientTransport(new URL(this.spec.remoteUrl), {
        requestInit,
      });
    } else {
      this.transport = new StdioClientTransport({
        command: this.spec.command,
        args: this.spec.args,
        env: this.spec.env,
        cwd: this.spec.cwd,
        stderr: "pipe",
      });
    }

    this.client = new Client({
      name: this.clientName,
      version: this.clientVersion,
    });

    this.client.onclose = () => this.handleClosed();
    this.client.onerror = (err) => this.handleError(err);
    this.transport.onclose = () => this.handleClosed();
    this.transport.onerror = (err) => this.handleError(err);

    try {
      await this.client.connect(this.transport, { timeout: this.timeoutMs });
      await this.refreshTools();
      this.status = "ready";
      this.startHeartbeat();
    } catch (err) {
      await this.disposeQuietly();
      this.status = "error";
      throw new SubprocessUnavailableError((err as Error).name);
    }
  }

  /** 拉取并缓存工具清单；握手后调用一次，必要时强制刷新。 */
  async listTools(force = false): Promise<Tool[]> {
    this.assertReady();
    if (force || this.cachedTools.length === 0) {
      await this.refreshTools();
    }
    return this.cachedTools;
  }

  /** 转发一次 tools/call；受并发上限与超时约束。 */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<CallToolResult> {
    this.assertReady();
    await this.acquireSlot();
    try {
      const result = await this.client!.callTool(
        { name, arguments: args },
        undefined,
        { timeout: timeoutMs ?? this.timeoutMs },
      );
      return result as CallToolResult;
    } finally {
      this.releaseSlot();
    }
  }

  /** 终止子进程并清理句柄；幂等。 */
  async close(): Promise<void> {
    this.closedByOwner = true;
    await this.disposeQuietly();
    this.status = "closed";
  }

  private async refreshTools(): Promise<void> {
    const listed = await this.client!.listTools();
    this.cachedTools = listed.tools;
  }

  private assertReady(): void {
    if (this.status !== "ready" || !this.client) {
      throw new SubprocessUnavailableError(`status=${this.status}`);
    }
  }

  private acquireSlot(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.waitQueue.push(() => resolve());
    }).then(() => {
      this.active += 1;
    });
  }

  private releaseSlot(): void {
    this.active -= 1;
    const next = this.waitQueue.shift();
    next?.();
  }

  private handleClosed(): void {
    if (this.closedByOwner) return;
    this.status = "closed";
    this.onClose?.();
  }

  private handleError(err: Error): void {
    if (this.closedByOwner) return;
    this.status = "error";
    this.onError?.(err);
  }

  private async disposeQuietly(): Promise<void> {
    this.stopHeartbeat();
    try {
      await this.client?.close();
    } catch {
      // 清理阶段忽略已断开的错误
    }
    try {
      await this.transport?.close();
    } catch {
      // 同上
    }
    this.client = undefined;
    this.transport = undefined;
  }

  /** 启动周期 ping 探活；间隔 ≤ 0 时不启用。 */
  private startHeartbeat(): void {
    this.stopHeartbeat();
    if (this.heartbeatIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      void this.pingOnce();
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  /** 单次心跳；失败视为通道僵死，交由 onError 触发自愈。 */
  private async pingOnce(): Promise<void> {
    if (this.status !== "ready" || !this.client) return;
    try {
      await this.client.ping({ timeout: this.timeoutMs });
    } catch (err) {
      this.stopHeartbeat();
      this.handleError(err instanceof Error ? err : new Error("heartbeat failed"));
    }
  }
}
