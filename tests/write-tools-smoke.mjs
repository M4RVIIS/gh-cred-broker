// 写工具冒烟：create_repo / git_push 的路由前置校验、入参转换、转发与错误码。
// 依赖编译产物 dist/，先 `npm run build` 再运行：node tests/write-tools-smoke.mjs
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { Router } from "../dist/routing/router.js";
import { AuditLogger } from "../dist/audit.js";
import { SubprocessManager } from "../dist/subprocess/manager.js";
import { SecretUnavailableError } from "../dist/secret/provider.js";
import { WriteRegistry } from "../dist/registry/writeRegistry.js";
import { runCreateRepo } from "../dist/tools/createRepo.js";
import { runGitPush } from "../dist/tools/gitPush.js";

const fixture = resolve("tests/fixtures/fake-github-mcp.mjs");
const PAT_TOKEN = "ghp-test-token-0123456789abcdef";
const CLASSIC_TOKEN = "ghp-classic-token-0987654321";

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

const personal = {
  name: "personal-pat",
  type: "pat",
  host: "https://github.com",
  secret_ref: "local://personal",
  priority: 10,
  allowed_owners: ["M4RVIIS"],
  allowed_repos: ["M4RVIIS/*"],
  capabilities: ["contents:write", "repository_creation:write"],
  requires_explicit: false,
  auto_selectable: true,
};
const classic = {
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
  allow_admin_ops: false,
};
const config = { profiles: [personal, classic], routing: { default: "deny" } };

const countFile = join(tmpdir(), `ghbroker-calls-${process.pid}.txt`);
if (existsSync(countFile)) rmSync(countFile);

const secrets = new MemorySecrets({
  "local://personal": PAT_TOKEN,
  "local://classic": CLASSIC_TOKEN,
});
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
  // 1. create_repo 成功：自动选号 personal，转发 create_repository，出参映射正确
  const created = await runCreateRepo(ctx, {
    name: "demo",
    owner: "M4RVIIS",
    visibility: "private",
  });
  assert("create_repo ok", created.ok === true, JSON.stringify(created));
  assert("full_name mapped", created.body.full_name === "M4RVIIS/demo", JSON.stringify(created.body));
  assert("html_url mapped", created.body.html_url === "https://github.com/M4RVIIS/demo", created.body.html_url);
  assert("default_branch null (official omits)", created.body.default_branch === null, String(created.body.default_branch));
  assert("profile attached", created.body.profile === "personal-pat", created.body.profile);
  assert("create_repository forwarded", calls().includes("create_repository"), calls().join(","));

  // 2. create_repo 路由拒绝（owner 不匹配）：不转发
  const beforeReject = calls().length;
  const denied = await runCreateRepo(ctx, { name: "nope", owner: "stranger" });
  assert("create_repo denied", !denied.ok && denied.errorCode === "no_matching_profile", JSON.stringify(denied));
  assert("denied did not forward", calls().length === beforeReject, calls().join(","));

  // 3. git_push 成功：转发 push_files，出参映射 commit_sha / branch / pushed
  const pushed = await runGitPush(ctx, {
    owner: "M4RVIIS",
    repo: "demo",
    branch: "main",
    message: "init",
    files: [{ path: "README.md", content: "# demo" }],
  });
  assert("git_push ok", pushed.ok === true, JSON.stringify(pushed));
  assert("commit_sha mapped", pushed.body.commit_sha === "mocksha-abcdef0123456789", pushed.body.commit_sha);
  assert("branch mapped", pushed.body.branch === "main", pushed.body.branch);
  assert("pushed flag", pushed.body.pushed === true, String(pushed.body.pushed));
  assert("push_files forwarded", calls().includes("push_files"), calls().join(","));

  // 4. 路径穿越拒绝：invalid_path，不转发
  const beforePath = calls().length;
  const badPath = await runGitPush(ctx, {
    owner: "M4RVIIS",
    repo: "demo",
    branch: "main",
    message: "x",
    files: [{ path: "../secret", content: "x" }],
  });
  assert("traversal rejected", !badPath.ok && badPath.errorCode === "invalid_path", JSON.stringify(badPath));
  assert("traversal did not forward", calls().length === beforePath, calls().join(","));

  // 5. workflows 推送：显式 personal 缺 workflows:write → capability_missing，不转发
  const beforeWf = calls().length;
  const wfDenied = await runGitPush(ctx, {
    owner: "M4RVIIS",
    repo: "demo",
    branch: "ci",
    message: "ci",
    credential_profile: "personal-pat",
    files: [{ path: ".github/workflows/ci.yml", content: "on: []" }],
  });
  assert("workflow capability missing", !wfDenied.ok && wfDenied.errorCode === "capability_missing", JSON.stringify(wfDenied));
  assert("workflow denied did not forward", calls().length === beforeWf, calls().join(","));

  // 6. 显式 classic + workflow：scope 满足，允许并转发
  const classicPush = await runGitPush(ctx, {
    owner: "M4RVIIS",
    repo: "demo",
    branch: "ci",
    message: "ci",
    credential_profile: "legacy-classic",
    files: [{ path: ".github/workflows/ci.yml", content: "on: []" }],
  });
  assert("explicit classic workflow allowed", classicPush.ok === true && classicPush.body.profile === "legacy-classic", JSON.stringify(classicPush));

  // 7. 空文件列表 → invalid_path
  const empty = await runGitPush(ctx, {
    owner: "M4RVIIS",
    repo: "demo",
    branch: "main",
    message: "x",
    files: [],
  });
  assert("empty files rejected", !empty.ok && empty.errorCode === "invalid_path", JSON.stringify(empty));
} finally {
  await manager.shutdown();
  if (existsSync(countFile)) rmSync(countFile);
}

console.log(failures === 0 ? "\nWRITE TOOLS ALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
