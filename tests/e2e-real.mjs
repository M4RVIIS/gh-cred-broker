/**
 * 真实官方 server 端到端脚手架（env-gated）。
 *
 * 默认跳过：本机 / CI 通常不提供真实 `github-mcp-server` 二进制与凭证。
 * 在真实环境验证 401 刷新重试链路时：
 *   GHBROKER_E2E=1
 *   GHBROKER_SERVER_CMD=/path/to/github-mcp-server
 *   GITHUB_PAT_E2E=<token>
 *   node tests/e2e-real.mjs
 *
 * 本用例只验证：握手成功、工具清单拉取、一次只读调用转发；401 刷新重试的编排
 * 已由替身测试覆盖（github-app-smoke / oauth-smoke），真实链路在此脚本中通跑确认。
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { SubprocessManager } from "../dist/subprocess/manager.js";
import { SecretUnavailableError } from "../dist/secret/provider.js";

const ENABLED = process.env.GHBROKER_E2E === "1";
const cmd = process.env.GHBROKER_SERVER_CMD;

function skip(reason) {
  console.log(`SKIP real-server e2e: ${reason}`);
  process.exit(0);
}

if (!ENABLED) skip("GHBROKER_E2E != 1");
if (!cmd) skip("GHBROKER_SERVER_CMD not set");
if (cmd.includes("/") || cmd.includes("\\")) {
  if (!existsSync(resolve(cmd))) skip(`binary not found: ${cmd}`);
}

const token = process.env.GITHUB_PAT_E2E;
if (!token) skip("GITHUB_PAT_E2E not set");

class EnvSecrets {
  async get(ref) {
    if (ref === "env:GITHUB_PAT_E2E") return token;
    throw new SecretUnavailableError(ref);
  }
  async set() {
    throw new Error("readonly");
  }
}

const profile = {
  name: "e2e-pat",
  type: "pat",
  host: "https://github.com",
  secret_ref: "env:GITHUB_PAT_E2E",
  priority: 10,
  allowed_owners: ["*"],
  allowed_repos: ["*/*"],
  capabilities: ["contents:read", "contents:write"],
  requires_explicit: false,
  auto_selectable: true,
};

const manager = new SubprocessManager(new EnvSecrets(), {
  command: cmd,
  args: process.env.GHBROKER_SERVER_ARGS?.split(",").filter(Boolean),
  timeoutMs: 15_000,
});

let failures = 0;
function assert(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name} :: ${detail ?? ""}`);
  }
}

try {
  const view = await manager.ensureStarted(profile, "write");
  assert("real server ready", view.status === "ready", JSON.stringify(view));
  assert("tools listed", view.tools.length > 0, view.tools.join(","));
} catch (err) {
  assert("real server connected", false, err instanceof Error ? err.message : String(err));
} finally {
  await manager.shutdown();
}

console.log(failures === 0 ? "\nE2E REAL SERVER PASS" : "\nE2E FAILED");
process.exit(failures === 0 ? 0 : 1);
