// 子进程管理器冒烟：握手 / 转发 / 环境白名单隔离 / 崩溃退避自愈。
// 依赖编译产物 dist/，先 `npm run build` 再运行：node tests/subprocess-smoke.mjs
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, rmSync } from "node:fs";
import { SubprocessManager } from "../dist/subprocess/manager.js";
import { SecretUnavailableError } from "../dist/secret/provider.js";

const fixture = resolve("tests/fixtures/fake-github-mcp.mjs");
const PAT_TOKEN = "ghp-test-token-0123456789abcdef";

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

const baseProfile = {
  name: "personal-pat",
  type: "pat",
  host: "https://github.com",
  secret_ref: "local://personal",
  priority: 10,
  allowed_owners: ["M4RVIIS"],
  allowed_repos: ["M4RVIIS/*"],
  capabilities: ["contents:write"],
  requires_explicit: false,
  auto_selectable: true,
};

let failures = 0;
function assert(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name} :: ${detail ?? ""}`);
  }
}

// 在父进程环境放置其他 profile 的 secret，验证不会透传到子进程
const leakVars = {
  GITHUB_PAT_OTHER: "other-secret-value",
  FAKE_PRIVATE_KEY: "pk-value-123",
};
for (const [k, v] of Object.entries(leakVars)) process.env[k] = v;

const secrets = new MemorySecrets({ "local://personal": PAT_TOKEN });
const manager = new SubprocessManager(secrets, {
  command: "node",
  args: [fixture],
  backoffInitialMs: 50,
  backoffMaxMs: 200,
  timeoutMs: 5000,
});

try {
  const view = await manager.ensureStarted(baseProfile);
  assert("started ready", view.status === "ready", JSON.stringify(view));
  assert("pid present", typeof view.pid === "number" && view.pid > 0, String(view.pid));
  assert(
    "tools listed",
    view.tools.includes("echo") && view.tools.includes("__inspect_env__"),
    view.tools.join(","),
  );

  const inspectRes = await manager.callTool("personal-pat", "write", "__inspect_env__", {});
  const inspect = JSON.parse(inspectRes.content[0].text);
  assert(
    "no other secret var leaked",
    !inspect.envNames.includes("GITHUB_PAT_OTHER") &&
      !inspect.envNames.includes("FAKE_PRIVATE_KEY"),
    inspect.envNames.join(","),
  );
  assert(
    "own token injected",
    inspect.hasToken && inspect.tokenLength === PAT_TOKEN.length,
    JSON.stringify({ hasToken: inspect.hasToken, tokenLength: inspect.tokenLength }),
  );
  assert("host injected", inspect.host === baseProfile.host, inspect.host);
  const blob = JSON.stringify(inspectRes);
  assert(
    "no secret value in result",
    !blob.includes("other-secret-value") && !blob.includes("pk-value-123"),
    blob,
  );

  const echo = await manager.callTool("personal-pat", "write", "echo", { message: "hi" });
  const echoBody = JSON.parse(echo.content[0].text);
  assert("echo forwarded", echoBody.echoed.message === "hi", JSON.stringify(echoBody));

  // 令牌引用缺失：credential_unavailable，不拉起子进程
  const missingProfile = { ...baseProfile, name: "missing", secret_ref: "local://missing" };
  let missingErr;
  try {
    await manager.ensureStarted(missingProfile);
  } catch (e) {
    missingErr = e;
  }
  assert("missing ref rejected", missingErr?.code === "credential_unavailable", missingErr?.code);
  const missingView = manager.listStatus().find((v) => v.profile === "missing");
  assert("missing view unavailable", missingView?.status === "unavailable", missingView?.status);

  // github_app / oauth 阶段 5/6 才接入，当前不可用
  const appProfile = {
    ...baseProfile,
    name: "org-app",
    type: "github_app",
    private_key_ref: "local://pk",
  };
  let appErr;
  try {
    await manager.ensureStarted(appProfile);
  } catch (e) {
    appErr = e;
  }
  assert("app type unavailable", appErr?.code === "credential_unavailable", appErr?.code);

  // 对不可用句柄调用 -> subprocess_unavailable
  let callErr;
  try {
    await manager.callTool("missing", "write", "echo", {});
  } catch (e) {
    callErr = e;
  }
  assert("unavailable call rejected", callErr?.code === "subprocess_unavailable", callErr?.code);
} finally {
  await manager.shutdown();
  for (const k of Object.keys(leakVars)) delete process.env[k];
}

// 崩溃自愈：前两次启动失败，第三次成功，管理器退避重启后恢复 ready
const stateFile = join(tmpdir(), `ghbroker-fake-${process.pid}.json`);
if (existsSync(stateFile)) rmSync(stateFile);

const manager2 = new SubprocessManager(secrets, {
  command: "node",
  args: [fixture, "--fail-times=2", `--state-file=${stateFile}`],
  backoffInitialMs: 50,
  backoffMaxMs: 200,
  timeoutMs: 5000,
});

let bootErr;
try {
  await manager2.ensureStarted(baseProfile);
} catch (e) {
  bootErr = e;
}
assert("first boot surfaced failure", Boolean(bootErr), bootErr?.message);

const deadline = Date.now() + 5000;
let recovered;
while (Date.now() < deadline) {
  recovered = manager2.listStatus()[0];
  if (recovered?.status === "ready") break;
  await new Promise((r) => setTimeout(r, 50));
}
assert("recovered after crash", recovered?.status === "ready", JSON.stringify(recovered));
assert("restart counted", (recovered?.restartCount ?? 0) >= 1, String(recovered?.restartCount));

await manager2.shutdown();
if (existsSync(stateFile)) rmSync(stateFile);

console.log(failures === 0 ? "\nSUBPROCESS ALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
