// Classic PAT scope 双轨校验 + admin 拦截冒烟。
// 依赖编译产物 dist/，先 `npm run build`：node tests/classic-scope-smoke.mjs
import { Router } from "../dist/routing/router.js";
import { SecretUnavailableError } from "../dist/secret/provider.js";

class MemorySecrets {
  constructor(map) {
    this.map = { ...map };
  }
  async get(ref) {
    if (!(ref in this.map)) throw new SecretUnavailableError(ref);
    return this.map[ref];
  }
  async set() {
    throw new Error("readonly in test");
  }
}

/** 固定返回实际 scopes 的探测替身；null 表示探测不到 */
class FakeProbe {
  constructor(actual) {
    this.actual = actual;
  }
  async probe() {
    return this.actual;
  }
}

function classicProfile(overrides) {
  return {
    name: "legacy-classic",
    type: "pat_classic",
    host: "https://github.com",
    secret_ref: "local://classic",
    priority: 5,
    scopes: ["repo", "workflow"],
    allowed_owners: ["M4RVIIS"],
    allowed_repos: ["M4RVIIS/*"],
    requires_explicit: true,
    auto_selectable: false,
    ...overrides,
  };
}

const secrets = new MemorySecrets({ "local://classic": "ghp-classic-token" });

let failures = 0;
function assert(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name} :: ${detail ?? ""}`);
  }
}

async function main() {
  // 1. 显式 classic 普通推送：配置 scope 满足，无 probe 时以配置为准 → 放行
  const cfgNoop = { profiles: [classicProfile()], routing: { default: "deny" } };
  const routerNoop = new Router(cfgNoop, secrets);
  const r1 = await routerNoop.route({
    operation: "git_push",
    owner: "M4RVIIS",
    credential_profile: "legacy-classic",
  });
  assert("classic plain push allowed (declared scopes)", r1.allowed && r1.profile === "legacy-classic", JSON.stringify(r1));

  // 2. 双轨：probe 实际只给 repo（缺 workflow）→ 交集缺 workflow → scope_missing
  const cfgProbe = { profiles: [classicProfile()], routing: { default: "deny" } };
  const routerProbe = new Router(cfgProbe, secrets, new FakeProbe(["repo"]));
  const r2 = await routerProbe.route(
    { operation: "git_push", owner: "M4RVIIS", credential_profile: "legacy-classic" },
    { hasWorkflow: true },
  );
  assert("probe-narrowed scope missing", !r2.allowed && r2.reason === "scope_missing", JSON.stringify(r2));

  // 3. 对照：同一 workflow 推送，无 probe → 配置声明 workflow 满足 → 放行
  const r3 = await routerNoop.route(
    { operation: "git_push", owner: "M4RVIIS", credential_profile: "legacy-classic" },
    { hasWorkflow: true },
  );
  assert("declared workflow allowed without probe", r3.allowed === true, JSON.stringify(r3));

  // 4. admin 操作：未 allow_admin_ops → admin_operation_disabled
  const r4 = await routerNoop.route({
    operation: "modify_repo_settings",
    owner: "M4RVIIS",
    credential_profile: "legacy-classic",
  });
  assert("admin op disabled by default", !r4.allowed && r4.reason === "admin_operation_disabled", JSON.stringify(r4));

  // 5. admin 操作：显式 allow_admin_ops 且 scope repo 满足 → 放行
  const cfgAdmin = {
    profiles: [classicProfile({ name: "admin-classic", allow_admin_ops: true })],
    routing: { default: "deny" },
  };
  const routerAdmin = new Router(cfgAdmin, secrets);
  const r5 = await routerAdmin.route({
    operation: "modify_repo_settings",
    owner: "M4RVIIS",
    credential_profile: "admin-classic",
  });
  assert("admin op allowed when opted in", r5.allowed && r5.profile === "admin-classic", JSON.stringify(r5));

  // 6. Classic 不参与自动选号：自动 create_repo 不命中 classic
  const r6 = await routerNoop.route({ operation: "create_repo", owner: "M4RVIIS" });
  assert("classic excluded from auto", !r6.allowed && r6.reason === "no_matching_profile", JSON.stringify(r6));

  console.log(failures === 0 ? "\nCLASSIC ALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
