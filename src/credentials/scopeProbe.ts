/**
 * Classic PAT 实际 scopes 探测（DESIGN 4.3 / 8.2）。
 *
 * 实际 scopes  normally 来自 GitHub 响应头 `X-OAuth-Scopes`；代理侧前置校验是额外安全边界，
 * 不依赖子进程的工具过滤。探测源可注入：
 * - NoopScopeProbe（默认）：不联网，以配置声明为准；
 * - HttpScopeProbe：请求轻量只读端点，读取 `X-OAuth-Scopes` 响应头；探测失败回退配置声明。
 */

import type { ProfileConfig } from "../types.js";

export interface ScopeProbe {
  /**
   * 探测令牌实际拥有的 scopes。
   * @returns 实际 scope 列表；无法探测时返回 null，回退到配置声明。
   */
  probe(profile: ProfileConfig, token: string): Promise<readonly string[] | null>;
}

/** 默认不探测：实际 scopes 未知，以前置配置声明为准。 */
export class NoopScopeProbe implements ScopeProbe {
  async probe(): Promise<null> {
    return null;
  }
}

function apiBase(host: string): string {
  const h = host.replace(/\/+$/, "");
  if (/github\.com$/.test(h)) return "https://api.github.com";
  return `${h}/api/v3`;
}

/**
 * HTTP 探测：请求 `/user` 只读端点，读取 `X-OAuth-Scopes` 响应头。
 * 网络异常 / 非 2xx / 响应头缺失均返回 null，回退配置声明（不在探测层阻断路由）。
 */
export class HttpScopeProbe implements ScopeProbe {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async probe(
    profile: ProfileConfig,
    token: string,
  ): Promise<readonly string[] | null> {
    if (!token) return null;
    try {
      const resp = await this.fetchImpl(`${apiBase(profile.host)}/user`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
      if (!resp.ok) return null;
      const raw = resp.headers.get("x-oauth-scopes");
      if (raw === null) return null;
      const scopes = raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      return scopes.length > 0 ? scopes : null;
    } catch {
      return null;
    }
  }
}

/**
 * 双轨合并：取配置声明与实际探测的**交集**（更严格一方）。
 * 探测缺失（null）时以配置声明为准；实际未授予的 scope，即使配置声明也视为无。
 */
export function mergeEffectiveScopes(
  declared: readonly string[],
  actual: readonly string[] | null,
): string[] {
  if (actual === null) return [...declared];
  return declared.filter((s) => actual.includes(s));
}
