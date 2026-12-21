import type { BrokerConfig, ProfileConfig, RouteRequest, RouteResult } from "../types.js";
import { resolveRequirement, type PermissionRequirement } from "../permissions.js";
import type { SecretProvider } from "../secret/provider.js";

export interface RouterOptions {
  hasWorkflow?: boolean;
}

/**
 * 选号路由器（DESIGN 第 7 节）。
 * 任何失败都不得回退到其他凭证；默认拒绝。
 */
export class Router {
  constructor(
    private readonly config: BrokerConfig,
    private readonly secrets: SecretProvider,
  ) {}

  route(req: RouteRequest, opts: RouterOptions = {}): RouteResult {
    const requirement = resolveRequirement(req.operation, opts);
    if (requirement.capabilities.length === 0 && requirement.scopes.length === 0) {
      return {
        allowed: false,
        required_capabilities: [],
        required_scopes: [],
        reason: "no_matching_profile",
      };
    }

    if (req.credential_profile) {
      return this.routeExplicit(req, requirement);
    }
    return this.routeAuto(req, requirement);
  }

  /** 显式指定 profile：逐项校验，失败不回退 */
  private routeExplicit(req: RouteRequest, reqPerm: PermissionRequirement): RouteResult {
    const profile = this.config.profiles.find((p) => p.name === req.credential_profile);
    if (!profile) {
      return this.deny(reqPerm, "profile_not_found");
    }
    const reason = this.profileDenialReason(profile, req);
    if (reason) {
      return this.deny(reqPerm, reason);
    }
    const permReason = this.checkPermission(profile, reqPerm);
    if (permReason) {
      return this.deny(reqPerm, permReason, profile.name);
    }
    return {
      allowed: true,
      profile: profile.name,
      required_capabilities: reqPerm.capabilities,
      required_scopes: reqPerm.scopes,
    };
  }

  /** 自动选号：过滤候选 → 唯一命中 / 优先级 / 歧义 */
  private routeAuto(req: RouteRequest, reqPerm: PermissionRequirement): RouteResult {
    const candidates: ProfileConfig[] = [];
    for (const profile of this.config.profiles) {
      if (!profile.auto_selectable || profile.requires_explicit) continue;
      if (this.profileDenialReason(profile, req)) continue;
      if (this.checkPermission(profile, reqPerm)) continue;
      candidates.push(profile);
    }

    if (candidates.length === 0) {
      return this.deny(reqPerm, "no_matching_profile");
    }
    if (candidates.length === 1) {
      return {
        allowed: true,
        profile: candidates[0].name,
        required_capabilities: reqPerm.capabilities,
        required_scopes: reqPerm.scopes,
      };
    }

    const maxPriority = Math.max(...candidates.map((p) => p.priority));
    const top = candidates.filter((p) => p.priority === maxPriority);
    if (top.length > 1) {
      return this.deny(reqPerm, "ambiguous_profile");
    }
    return {
      allowed: true,
      profile: top[0].name,
      required_capabilities: reqPerm.capabilities,
      required_scopes: reqPerm.scopes,
    };
  }

  /** 返回拒绝原因码；null 表示基础校验通过 */
  private profileDenialReason(profile: ProfileConfig, req: RouteRequest): string | null {
    if (this.isExpired(profile)) return "profile_expired";
    if (req.host && normalizeHost(profile.host) !== normalizeHost(req.host)) {
      return "host_mismatch";
    }
    if (!this.ownerRepoAllowed(profile, req.owner, req.repo)) {
      return "owner_not_allowed";
    }
    return null;
  }

  /** 权限校验；返回缺失原因码，null 表示满足 */
  private checkPermission(profile: ProfileConfig, reqPerm: PermissionRequirement): string | null {
    if (profile.type === "pat_classic") {
      const scopes = profile.scopes ?? [];
      const missing = reqPerm.scopes.filter((s) => !scopes.includes(s));
      return missing.length > 0 ? "scope_missing" : null;
    }
    const caps = profile.capabilities ?? [];
    const missing = reqPerm.capabilities.filter((c) => !caps.includes(c));
    return missing.length > 0 ? "capability_missing" : null;
  }

  private isExpired(profile: ProfileConfig): boolean {
    if (!profile.expires_at) return false;
    const expiry = Date.parse(profile.expires_at);
    if (Number.isNaN(expiry)) return false;
    return Date.now() >= expiry;
  }

  private ownerRepoAllowed(
    profile: ProfileConfig,
    owner?: string,
    repo?: string,
  ): boolean {
    if (owner && !profile.allowed_owners.includes(owner)) return false;
    if (repo) {
      const matched = profile.allowed_repos.some((pattern) =>
        repoPatternMatches(pattern, owner, repo),
      );
      if (!matched) return false;
    }
    return true;
  }

  private deny(
    reqPerm: PermissionRequirement,
    reason: string,
    profile?: string,
  ): RouteResult {
    return {
      allowed: false,
      profile,
      required_capabilities: reqPerm.capabilities,
      required_scopes: reqPerm.scopes,
      reason,
    };
  }
}

function repoPatternMatches(pattern: string, owner?: string, repo?: string): boolean {
  if (pattern === `${owner}/*`) return true;
  return pattern === `${owner}/${repo}`;
}

function normalizeHost(host: string): string {
  return host.replace(/\/+$/, "").toLowerCase();
}
