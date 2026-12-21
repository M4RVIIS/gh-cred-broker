import type { BrokerConfig, ProfileConfig } from "./types.js";
import type { SecretProvider } from "./secret/provider.js";
import { Router } from "./routing/router.js";
import { SubprocessManager } from "./subprocess/manager.js";
import { AuditLogger } from "./audit.js";
import { WriteRegistry } from "./registry/writeRegistry.js";

/** 代理层聚合依赖：配置、路由、子进程管理器、审计、写幂等注册表。 */
export interface BrokerContext {
  config: BrokerConfig;
  secrets: SecretProvider;
  router: Router;
  manager: SubprocessManager;
  audit: AuditLogger;
  registry: WriteRegistry;
}

export function findProfile(
  config: BrokerConfig,
  name: string | undefined,
): ProfileConfig | undefined {
  if (!name) return undefined;
  return config.profiles.find((p) => p.name === name);
}

/** 动作执行结果（server 层再包装为 MCP content） */
export interface ActionOutcome {
  ok: boolean;
  errorCode?: string | null;
  body: Record<string, unknown>;
}

export function deniedOutcome(reason: string, extra: Record<string, unknown> = {}): ActionOutcome {
  return { ok: false, errorCode: reason, body: extra };
}
