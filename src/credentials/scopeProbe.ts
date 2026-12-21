/**
 * Classic PAT 实际 scopes 探测（DESIGN 4.3 / 8.2）。
 *
 * 实际 scopes  normally 来自 GitHub 响应头 `X-OAuth-Scopes`；代理侧前置校验是额外安全边界，
 * 不依赖子进程的工具过滤。探测源可注入：默认不探测（以配置声明为准），对接真实 API 时
 * 接入响应头捕获实现。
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
