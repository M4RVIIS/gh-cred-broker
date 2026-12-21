import type { BrokerConfig, ProfileConfig } from "../types.js";

/** 摘要字段；剔除所有 *_ref、client_id 等凭证/标识材料 */
export interface ProfileSummary {
  name: string;
  type: ProfileConfig["type"];
  host: string;
  available: boolean;
  expires_at?: string;
  allowed_owners: string[];
  allowed_repos: string[];
  capabilities?: string[];
  scopes?: string[];
  requires_explicit: boolean;
  auto_selectable: boolean;
  selection: "explicit" | "auto";
}

function isAvailable(p: ProfileConfig): boolean {
  if (!p.expires_at) return true;
  const expiry = Date.parse(p.expires_at);
  return Number.isNaN(expiry) ? true : Date.now() < expiry;
}

export function toSummary(p: ProfileConfig): ProfileSummary {
  return {
    name: p.name,
    type: p.type,
    host: p.host,
    available: isAvailable(p),
    expires_at: p.expires_at,
    allowed_owners: p.allowed_owners,
    allowed_repos: p.allowed_repos,
    capabilities: p.capabilities,
    scopes: p.scopes,
    requires_explicit: p.requires_explicit,
    auto_selectable: p.auto_selectable,
    selection: p.requires_explicit ? "explicit" : "auto",
  };
}

export function listProfiles(config: BrokerConfig): { profiles: ProfileSummary[] } {
  return { profiles: config.profiles.map(toSummary) };
}
