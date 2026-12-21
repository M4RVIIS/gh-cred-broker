/**
 * OAuth App 用户令牌解析与刷新（DESIGN 8.4）。
 *
 * - 持久化 access token / refresh token / client secret 均经 SecretProvider 引用读取，不下发给 Agent；
 * - access token 临期或 401 时用 refresh token 换取新令牌，成功后写回 access_token_ref；
 *   若 GitHub 轮换 refresh_token（响应带新 refresh_token），同时持久化新 refresh_token；
 * - 刷新失败抛 OAuthRefreshFailedError（code `oauth_refresh_failed`），不写回任何旧/半成品令牌；
 * - 默认必须显式指定 profile，不参与自动选号（config 层强制）。
 *
 * HTTP 调用经可注入的 OAuthTokenClient 隔离；默认实现对接真实 OAuth 令牌端点。
 */

import type { ProfileConfig } from "../types.js";
import type { SecretProvider } from "../secret/provider.js";
import { SecretUnavailableError } from "../secret/provider.js";

/** 刷新失败：不得继续使用旧 token（DESIGN 8.4 / 错误码 `oauth_refresh_failed`）。 */
export class OAuthRefreshFailedError extends Error {
  readonly code = "oauth_refresh_failed";
  constructor(detail?: string) {
    super("oauth refresh failed");
    this.name = "OAuthRefreshFailedError";
    void detail;
  }
}

export interface OAuthTokenResponse {
  accessToken: string;
  /** 响应带回新 refresh_token（GitHub 轮换）时存在，需持久化覆盖旧值 */
  refreshToken?: string;
  /** 有效期（秒）；缺省视为未知过期，不主动刷新 */
  expiresIn?: number;
}

export interface OAuthTokenClient {
  refresh(params: {
    clientId: string;
    clientSecret: string;
    refreshToken: string;
    host: string;
  }): Promise<OAuthTokenResponse>;
}

interface RefreshParams {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  host: string;
}

function tokenEndpoint(host: string): string {
  const h = host.replace(/\/+$/, "");
  return `${h}/login/oauth/access_token`;
}

/** 基于 fetch 的默认 OAuth 令牌客户端（对接真实 OAuth 端点）。 */
export class HttpOAuthTokenClient implements OAuthTokenClient {
  async refresh(params: RefreshParams): Promise<OAuthTokenResponse> {
    const url = tokenEndpoint(params.host);
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        grant_type: "refresh_token",
        client_id: params.clientId,
        client_secret: params.clientSecret,
        refresh_token: params.refreshToken,
      }),
    });

    if (!resp.ok) {
      throw new OAuthRefreshFailedError(`HTTP ${resp.status}`);
    }
    const body = (await resp.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!body.access_token) {
      throw new OAuthRefreshFailedError("missing access_token");
    }
    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      expiresIn: body.expires_in,
    };
  }
}

interface CacheEntry {
  accessToken: string;
  /** null = 未知过期（持久化裸 token，无 expires_in），不主动刷新 */
  expiresAtMs: number | null;
}

const REFRESH_BUFFER_MS = 5 * 60 * 1000; // 到期前 5 分钟视为临期

export class OAuthResolver {
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly client: OAuthTokenClient,
    private readonly secrets: SecretProvider,
  ) {}

  /** 解析子进程注入用 access token；命中有效缓存直接返回，否则读持久化令牌。 */
  async resolve(profile: ProfileConfig): Promise<string> {
    this.assertOAuth(profile);
    if (!profile.access_token_ref) {
      throw new SecretUnavailableError("access_token_ref missing");
    }
    const cached = this.cache.get(profile.name);
    if (cached && (!this.isExpiring(cached.expiresAtMs))) {
      return cached.accessToken;
    }
    const accessToken = await this.secrets.get(profile.access_token_ref);
    this.cache.set(profile.name, { accessToken, expiresAtMs: cached?.expiresAtMs ?? null });
    return accessToken;
  }

  /**
   * 用 refresh token 刷新：成功后持久化新 access（及轮换的新 refresh），更新进程内缓存。
   * 刷新过程中任何失败都不写回 secret；返回新令牌与是否轮换了 refresh_token。
   */
  async refresh(
    profile: ProfileConfig,
  ): Promise<OAuthTokenResponse & { rotatedRefresh: boolean }> {
    this.assertOAuth(profile);
    if (
      !profile.client_id ||
      !profile.client_secret_ref ||
      !profile.refresh_token_ref ||
      !profile.access_token_ref
    ) {
      throw new SecretUnavailableError("oauth refs missing");
    }

    const clientSecret = await this.secrets.get(profile.client_secret_ref);
    const refreshToken = await this.secrets.get(profile.refresh_token_ref);

    let resp: OAuthTokenResponse;
    try {
      resp = await this.client.refresh({
        clientId: profile.client_id,
        clientSecret,
        refreshToken,
        host: profile.host,
      });
    } catch (err) {
      // 网络 / 非 2xx / 响应异常：统一归为刷新失败，不更新 secret
      throw new OAuthRefreshFailedError(
        err instanceof Error ? err.message : "refresh request failed",
      );
    }
    if (!resp.accessToken) {
      throw new OAuthRefreshFailedError("missing access_token");
    }

    await this.secrets.set(profile.access_token_ref, resp.accessToken);

    let rotatedRefresh = false;
    if (resp.refreshToken) {
      await this.secrets.set(profile.refresh_token_ref, resp.refreshToken);
      rotatedRefresh = true;
    }

    const expiresAtMs =
      resp.expiresIn !== undefined ? Date.now() + resp.expiresIn * 1000 : null;
    this.cache.set(profile.name, { accessToken: resp.accessToken, expiresAtMs });

    return { ...resp, rotatedRefresh };
  }

  /** 失效指定 profile（或全部）缓存；供 401 / 轮换后调用。 */
  invalidate(profileName?: string): void {
    if (profileName === undefined) {
      this.cache.clear();
      return;
    }
    this.cache.delete(profileName);
  }

  private assertOAuth(profile: ProfileConfig): void {
    if (profile.type !== "oauth") {
      throw new SecretUnavailableError("not an oauth profile");
    }
  }

  private isExpiring(expiresAtMs: number | null): boolean {
    if (expiresAtMs === null) return false;
    if (Number.isNaN(expiresAtMs)) return true;
    return Date.now() >= expiresAtMs - REFRESH_BUFFER_MS;
  }
}
