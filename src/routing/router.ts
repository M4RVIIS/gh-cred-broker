import type {
  AccessMode,
  BrokerConfig,
  ProfileConfig,
  RouteRequest,
  RouteResult,
} from "../types.js";
import {
  accessModeOf,
  resolveRequirement,
  type PermissionRequirement,
} from "../permissions.js";
import type { SecretProvider } from "../secret/provider.js";
import {
  NoopScopeProbe,
  mergeEffectiveScopes,
  type ScopeProbe,
} from "../credentials/scopeProbe.js";

export interface RouterOptions {
  hasWorkflow?: boolean;
}

/**
 * 选号路由器（DESIGN 第 7 节）。
 * 任何失败都不得回退到其他凭证；默认拒绝。
 */
export class Router {
  private readonly probe: ScopeProbe;

  constructor(
    private readonly config: BrokerConfig,
    private readonly secrets: SecretProvider,
    probe?: ScopeProbe,
  ) {
    this.probe = probe ?? new NoopScopeProbe();
  }

  async route(req: RouteRequest, opts: RouterOptions = {}): Promise<RouteResult> {
    const requirement = resolveRequirement(req.operation, opts);
    const access: AccessMode = req.access ?? accessModeOf(req.operation);
    if (requirement.capabilities.length === 0 && requirement.scopes.length === 0) {
      return {
        allowed: false,
        required_capabilities: [],
        required_scopes: [],
        access,
        reason: "no_matching_profile",
      };
    }

    if (req.credential_profile) {
      return this.routeExplicit(req, requirement, access);
    }
    return this.routeAuto(req, requirement, access);
  }

  /** 显式指定 profile：逐项校验，失败不回退 */
  private async routeExplicit(
    req: RouteRequest,
    reqPerm: PermissionRequirement,
    access: AccessMode,
  ): Promise<RouteResult> {
    const profile = this.config.profiles.find((p) => p.name === req.credential_profile);
    if (!profile) {
      return this.deny(reqPerm, access, "profile_not_found");
    }
    const reason = this.profileDenialReason(profile, req);
    if (reason) {
      return this.deny(reqPerm, access, reason);
    }
    const permReason = await this.checkPermission(profile, reqPerm, req.operation, access);
    if (permReason) {
      return this.deny(reqPerm, access, permReason, profile.name);
    }
    return {
      allowed: true,
      profile: profile.name,
      required_capabilities: reqPerm.capabilities,
      required_scopes: reqPerm.scopes,
      access,
    };
  }

  /** 自动选号：过滤候选 → 唯一命中 / 优先级 / 歧义 */
  private async routeAuto(
    req: RouteRequest,
    reqPerm: PermissionRequirement,
    access: AccessMode,
  ): Promise<RouteResult> {
    const candidates: ProfileConfig[] = [];
    for (const profile of this.config.profiles) {
      if (!profile.auto_selectable || profile.requires_explicit) continue;
      if (this.profileDenialReason(profile, req)) continue;
      if (await this.checkPermission(profile, reqPerm, req.operation, access)) continue;
      candidates.push(profile);
    }

    if (candidates.length === 0) {
      return this.deny(reqPerm, access, "no_matching_profile");
    }
    if (candidates.length === 1) {
      return {
        allowed: true,
        profile: candidates[0].name,
        required_capabilities: reqPerm.capabilities,
        required_scopes: reqPerm.scopes,
        access,
      };
    }

    const maxPriority = Math.max(...candidates.map((p) => p.priority));
    const top = candidates.filter((p) => p.priority === maxPriority);
    if (top.length > 1) {
      return this.deny(reqPerm, access, "ambiguous_profile");
    }
    return {
      allowed: true,
      profile: top[0].name,
      required_capabilities: reqPerm.capabilities,
      required_scopes: reqPerm.scopes,
      access,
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

  /**
   * 权限校验；返回缺失原因码，null 表示满足。
   * Classic PAT：先拦截高风险管理操作，再按双轨有效 scopes 校验。
   */
  private async checkPermission(
    profile: ProfileConfig,
    reqPerm: PermissionRequirement,
    operation: string,
    access: AccessMode,
  ): Promise<string | null> {
    if (profile.type === "pat_classic") {
      // 高风险管理操作：未显式 allow_admin_ops 一律拒绝（DESIGN 6.5 / 验收 7）
      if (operation === "modify_repo_settings" && !profile.allow_admin_ops) {
        return "admin_operation_disabled";
      }

      const token = await this.resolveToken(profile, access);
      const actual = token
        ? await this.probe.probe(profile, token).catch(() => null)
        : null;
      const scopes = mergeEffectiveScopes(profile.scopes ?? [], actual);
      const missing = reqPerm.scopes.filter((s) => !scopes.includes(s));
      return missing.length > 0 ? "scope_missing" : null;
    }

    const caps = profile.capabilities ?? [];
    const missing = reqPerm.capabilities.filter((c) => !caps.includes(c));
    return missing.length > 0 ? "capability_missing" : null;
  }

  /** 按读 / 写模式选择静态令牌引用；双令牌拆分时读写分流，否则共用 secret_ref。 */
  private async resolveToken(profile: ProfileConfig, access: AccessMode): Promise<string> {
    const ref =
      access === "write"
        ? profile.write_token_ref ?? profile.secret_ref
        : profile.read_token_ref ?? profile.secret_ref;
    if (!ref) return "";
    try {
      return await this.secrets.get(ref);
    } catch {
      return "";
    }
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
    access: AccessMode,
    reason: string,
    profile?: string,
  ): RouteResult {
    return {
      allowed: false,
      profile,
      required_capabilities: reqPerm.capabilities,
      required_scopes: reqPerm.scopes,
      access,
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
