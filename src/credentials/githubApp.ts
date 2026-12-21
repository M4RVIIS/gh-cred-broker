/**
 * GitHub App 安装令牌解析（DESIGN 8.3）。
 *
 * - App ID + 私钥签发 RS256 JWT（iat 提前 60s，exp ≤ 10min）；
 * - 用 JWT 换取 installation access token，两级缓存：owner → installationId、
 *   installationId → { token, expiresAt }；
 * - 到期前 5 分钟自动刷新；401 失效缓存并重试一次；
 * - 私钥只留在代理层，绝不进入子进程环境。
 *
 * HTTP 调用经可注入的 AppTokenClient 隔离；默认实现不在此联网，对接真实 API 时补充。
 */

import crypto from "node:crypto";
import type { ProfileConfig } from "../types.js";
import type { SecretProvider } from "../secret/provider.js";
import { SecretUnavailableError } from "../secret/provider.js";

const JWT_LIFETIME_SEC = 9 * 60; // ≤ 10 分钟（对齐官方 9min）
const CLOCK_SKEW_SEC = 60; // iat 提前 60 秒
const REFRESH_BUFFER_MS = 5 * 60 * 1000; // 到期前 5 分钟刷新

export interface InstallationToken {
  token: string;
  expiresAt: string;
  installationId: number;
}

export interface InstallationTokenResponse {
  token: string;
  expiresAt: string;
}

/** 可注入的安装令牌获取客户端（真实实现走 REST API）。 */
export interface AppTokenClient {
  getInstallationToken(
    installationId: number,
    jwt: string,
    host: string,
  ): Promise<InstallationTokenResponse>;
}

/** 401：安装令牌/私钥不被接受，调用方应清缓存重试一次。 */
export class AppUnauthorizedError extends Error {
  readonly code = "github_401";
  constructor(detail?: string) {
    super("app installation unauthorized");
    this.name = "AppUnauthorizedError";
    void detail;
  }
}

function base64url(input: Buffer | string): string {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  return buf
    .toString("base64")
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

/** 签发 App JWT（RS256）。 */
export function createAppJwt(
  appId: number,
  privateKeyPem: string,
  now: number = Date.now(),
): string {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const iat = Math.floor(now / 1000) - CLOCK_SKEW_SEC;
  const exp = Math.floor(now / 1000) + JWT_LIFETIME_SEC;
  const payload = base64url(
    JSON.stringify({ iss: String(appId), iat, exp }),
  );
  const signingInput = `${header}.${payload}`;
  const signature = crypto.sign("RSA-SHA256", Buffer.from(signingInput), privateKeyPem);
  return `${signingInput}.${base64url(signature)}`;
}

function apiBase(host: string): string {
  const h = host.replace(/\/+$/, "");
  if (/github\.com$/.test(h)) return "https://api.github.com";
  return `${h}/api/v3`;
}

/** 基于 fetch 的默认安装令牌客户端（对接真实 REST API）。 */
export class HttpAppTokenClient implements AppTokenClient {
  async getInstallationToken(
    installationId: number,
    jwt: string,
    host: string,
  ): Promise<InstallationTokenResponse> {
    const url = `${apiBase(host)}/app/installations/${installationId}/access_tokens`;
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });

    if (resp.status === 401) throw new AppUnauthorizedError();
    if (!resp.ok) {
      throw new Error(`installation token request failed: HTTP ${resp.status}`);
    }
    const body = (await resp.json()) as { token?: string; expires_at?: string };
    if (!body.token || !body.expires_at) {
      throw new Error("installation token response missing token/expires_at");
    }
    return { token: body.token, expiresAt: body.expires_at };
  }
}

interface CacheEntry {
  token: string;
  expiresAtMs: number;
  installationId: number;
}

export class AppResolver {
  private readonly tokenCache = new Map<number, CacheEntry>();
  private readonly installIndex = new Map<string, number>();

  constructor(
    private readonly client: AppTokenClient,
    private readonly secrets: SecretProvider,
  ) {}

  /** 解析某 profile 的安装令牌；命中有效缓存则直接返回。 */
  async resolve(
    profile: ProfileConfig,
    owner?: string,
  ): Promise<InstallationToken> {
    if (profile.type !== "github_app") {
      throw new SecretUnavailableError("not a github_app profile");
    }
    if (!profile.app_id || !profile.private_key_ref) {
      throw new SecretUnavailableError("app_id / private_key_ref missing");
    }

    const installationId = this.resolveInstallation(profile, owner);
    const cached = this.tokenCache.get(installationId);
    if (cached && !this.isExpiring(cached.expiresAtMs)) {
      return this.toToken(cached);
    }

    const privateKey = await this.secrets.get(profile.private_key_ref);

    try {
      const fresh = await this.fetchToken(profile.app_id, privateKey, installationId, profile.host);
      this.cache(installationId, fresh);
      return this.toToken(this.tokenCache.get(installationId)!);
    } catch (err) {
      if (err instanceof AppUnauthorizedError) {
        // 401：清缓存重试一次（仅一次）
        this.tokenCache.delete(installationId);
        const fresh = await this.fetchToken(
          profile.app_id,
          privateKey,
          installationId,
          profile.host,
        );
        this.cache(installationId, fresh);
        return this.toToken(this.tokenCache.get(installationId)!);
      }
      throw err;
    }
  }

  /** 失效指定 installation（或全部）缓存；供 401 / 轮换后调用。 */
  invalidate(installationId?: number): void {
    if (installationId === undefined) {
      this.tokenCache.clear();
      return;
    }
    this.tokenCache.delete(installationId);
  }

  private async fetchToken(
    appId: number,
    privateKey: string,
    installationId: number,
    host: string,
  ): Promise<InstallationTokenResponse> {
    const jwt = createAppJwt(appId, privateKey);
    return this.client.getInstallationToken(installationId, jwt, host);
  }

  private cache(installationId: number, fresh: InstallationTokenResponse): void {
    this.tokenCache.set(installationId, {
      token: fresh.token,
      expiresAtMs: Date.parse(fresh.expiresAt),
      installationId,
    });
  }

  private toToken(entry: CacheEntry): InstallationToken {
    return {
      token: entry.token,
      expiresAt: new Date(entry.expiresAtMs).toISOString(),
      installationId: entry.installationId,
    };
  }

  private resolveInstallation(profile: ProfileConfig, owner?: string): number {
    const installations = profile.installations ?? {};
    if (owner && installations[owner] !== undefined) {
      this.installIndex.set(owner, installations[owner]);
      return installations[owner];
    }
    const ids = Object.values(installations);
    if (ids.length === 1) return ids[0];
    throw new SecretUnavailableError("ambiguous or missing installation");
  }

  private isExpiring(expiresAtMs: number): boolean {
    if (Number.isNaN(expiresAtMs)) return true;
    return Date.now() >= expiresAtMs - REFRESH_BUFFER_MS;
  }
}
