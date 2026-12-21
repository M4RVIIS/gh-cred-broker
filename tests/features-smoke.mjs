// 集成冒烟：只读工具转发、read/write 双令牌分流、子进程数上限。
// 依赖编译产物 dist/，先 `npm run build`：node tests/features-smoke.mjs
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, rmSync, readFileSync } from "node:fs";
import { Router } from "../dist/routing/router.js";
import { AuditLogger } from "../dist/audit.js";
import { SubprocessManager } from "../dist/subprocess/manager.js";
import { SecretUnavailableError } from "../dist/secret/provider.js";
import { WriteRegistry } from "../dist/registry/writeRegistry.js";
import { runSearchRepos } from "../dist/tools/searchRepos.js";
import { runGetFile } from "../dist/tools/getFile.js";

const fixture = resolve("tests/fixtures/fake-github-mcp.mjs");
const READ_TOKEN = "ghp-read-token-aaa111";
const WRITE_TOKEN = "ghp-write-token-bbb222";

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

const split = {
  name: "split",
  type: "pat",
  host: "https://github.com",
  read_token_ref: "local://read",
  write_token_ref: "local://write",
  priority: 10,
  allowed_owners: ["M4RVIIS"],
  allowed_repos: ["M4RVIIS/*"],
  capabilities: ["contents:read", "contents:write"],
  requires_explicit: false,
  auto_selectable: true,
};
const config = { profiles: [split], routing: { default: "deny" } };

const countFile = join(tmpdir(), `ghbroker-feature-calls-${process.pid}.txt`);
if (existsSync(countFile)) rmSync(countFile);

const secrets = new MemorySecrets({ "local://read": READ_TOKEN, "local://write": WRITE_TOKEN });
const router = new Router(config, secrets);
const audit = new AuditLogger();
const manager = new SubprocessManager(secrets, {
  command: "node",
  args: [fixture, `--call-count-file=${countFile}`],
  backoffInitialMs: 50,
  backoffMaxMs: 200,
  timeoutMs: 5000,
});
const registry = new WriteRegistry();
const ctx = { config, secrets, router, manager, audit, registry };

let failures = 0;
function assert(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name} :: ${detail ?? ""}`);
  }
}

function calls() {
  return existsSync(countFile)
    ? readFileSync(countFile, "utf8").trim().split("\n").filter(Boolean)
    : [];
}

try {
  // 1. 只读：search_repositories 经读令牌转发
  const search = await runSearchRepos(ctx, { query: "demo", credential_profile: "split" });
  assert("search ok", search.ok === true, JSON.stringify(search));
  assert("search profile attached", search.body.profile === "split", JSON.stringify(search.body));
  assert("search forwarded", calls().includes("search_repositories"), calls().join(","));

  // 2. 只读：get_file_contents 转发 + 路径校验
  const file = await runGetFile(ctx, {
    owner: "M4RVIIS",
    repo: "demo",
    path: "README.md",
    credential_profile: "split",
  });
  assert("get_file ok", file.ok === true, JSON.stringify(file));
  assert("get_file forwarded", calls().includes("get_file_contents"), calls().join(","));

  const badPath = await runGetFile(ctx, {
    owner: "M4RVIIS",
    repo: "demo",
    path: "../escape",
    credential_profile: "split",
  });
  assert("get_file traversal rejected", !badPath.ok && badPath.errorCode === "invalid_path", JSON.stringify(badPath));

  // 3. 双令牌分流：读句柄注入读令牌，写句柄注入写令牌
  await manager.ensureStarted(split, "read");
  const readInspect = JSON.parse(
    (await manager.callTool(split, "read", "__inspect_env__", {})).content[0].text,
  );
  assert("read handle uses read token", readInspect.tokenLength === READ_TOKEN.length, JSON.stringify(readInspect));

  await manager.ensureStarted(split, "write");
  const writeInspect = JSON.parse(
    (await manager.callTool(split, "write", "__inspect_env__", {})).content[0].text,
  );
  assert("write handle uses write token", writeInspect.tokenLength === WRITE_TOKEN.length, JSON.stringify(writeInspect));

  const views = manager.listStatus();
  assert("split profile has two handles", views.length === 2, views.map((v) => v.profile).join(","));
} finally {
  await manager.shutdown();
  if (existsSync(countFile)) rmSync(countFile);
}

// 4. 进程数上限：第二个 profile 拉起被拒
{
  const limited = new SubprocessManager(secrets, {
    command: "node",
    args: [fixture],
    maxProfiles: 1,
    timeoutMs: 5000,
  });
  const a = { ...split, name: "alpha" };
  const b = { ...split, name: "beta" };
  await limited.ensureStarted(a, "write");
  let limitErr;
  try {
    await limited.ensureStarted(b, "write");
  } catch (e) {
    limitErr = e;
  }
  assert("profile limit rejects second", limitErr?.code === "subprocess_unavailable", limitErr?.code);
  await limited.shutdown();
}

console.log(failures === 0 ? "\nFEATURES ALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
