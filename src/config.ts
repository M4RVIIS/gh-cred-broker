import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import type { BrokerConfig, ProfileConfig, ProfileType } from "./types.js";

const VALID_TYPES: ProfileType[] = ["pat", "pat_classic", "github_app", "oauth"];

/**
 * 从文件加载 broker 配置。配置文件只允许出现 *_ref 引用，不含明文 secret。
 * @param explicitPath 显式配置路径；缺省取环境变量 GHBROKER_CONFIG，再缺省 config/profiles.json
 */
export function loadConfig(explicitPath?: string): BrokerConfig {
  const configPath = resolve(
    explicitPath ?? process.env.GHBROKER_CONFIG ?? "config/profiles.json",
  );

  if (!existsSync(configPath)) {
    throw new Error(`config not found: ${configPath}`);
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (err) {
    throw new Error(`config parse failed: ${(err as Error).message}`);
  }

  const cfg = raw as BrokerConfig;
  validateConfig(cfg);
  return cfg;
}

function validateConfig(cfg: BrokerConfig): void {
  if (!cfg || !Array.isArray(cfg.profiles)) {
    throw new Error("config: profiles must be an array");
  }

  const seen = new Set<string>();
  for (const p of cfg.profiles) {
    validateProfile(p);
    if (seen.has(p.name)) {
      throw new Error(`config: duplicate profile name "${p.name}"`);
    }
    seen.add(p.name);
  }

  if (cfg.routing?.default !== undefined && cfg.routing.default !== "deny") {
    throw new Error("config: routing.default must be \"deny\"");
  }
}

function validateProfile(p: ProfileConfig): void {
  if (!p || typeof p.name !== "string" || p.name.trim() === "") {
    throw new Error("config: profile.name is required");
  }
  if (!VALID_TYPES.includes(p.type)) {
    throw new Error(`config: profile "${p.name}" has invalid type "${p.type}"`);
  }
  if (typeof p.host !== "string" || p.host.trim() === "") {
    throw new Error(`config: profile "${p.name}" host is required`);
  }
  if (typeof p.priority !== "number") {
    throw new Error(`config: profile "${p.name}" priority must be a number`);
  }
  if (!Array.isArray(p.allowed_owners)) p.allowed_owners = [];
  if (!Array.isArray(p.allowed_repos)) p.allowed_repos = [];

  const hasStaticRef = Boolean(
    p.secret_ref ?? p.read_token_ref ?? p.write_token_ref,
  );
  if (
    (p.read_token_ref && !p.write_token_ref) ||
    (!p.read_token_ref && p.write_token_ref)
  ) {
    throw new Error(
      `config: profile "${p.name}" read/write token_ref must be set together`,
    );
  }
  if (p.type === "pat" || p.type === "pat_classic") {
    if (!hasStaticRef) {
      throw new Error(`config: profile "${p.name}" requires a token ref`);
    }
  }
  if (p.type === "github_app") {
    if (typeof p.app_id !== "number" || !p.private_key_ref) {
      throw new Error(
        `config: profile "${p.name}" requires app_id (number) and private_key_ref`,
      );
    }
  }
  if (p.type === "oauth") {
    if (!p.client_id || !p.client_secret_ref || !p.access_token_ref || !p.refresh_token_ref) {
      throw new Error(
        `config: profile "${p.name}" requires client_id, client_secret_ref, access_token_ref, refresh_token_ref`,
      );
    }
    // OAuth 用户令牌必须显式指定，不参与自动选号（DESIGN 8.4）
    p.requires_explicit = true;
    p.auto_selectable = false;
  }
}
