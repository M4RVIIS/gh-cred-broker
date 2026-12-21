// 远程执行引擎鉴权冒烟：remote_token_ref 解析、缺失前置拦截、远程握手失败归类。
// 依赖编译产物 dist/，先 `npm run build`：node tests/remote-auth-smoke.mjs
import { SubprocessManager } from "../dist/subprocess/manager.js";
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

function remoteProfile(name, extra = {}) {
  return {
    name,
    type: "pat",
    host: "https://github.com",
    remote_url: "http://127.0.0.1:1", // 不可达：触发握手失败路径，不发起真实业务请求
    secret_ref: "local://business",
    priority: 10,
    allowed_owners: ["M4RVIIS"],
    allowed_repos: ["M4RVIIS/*"],
    capabilities: ["contents:read", "contents:write"],
    requires_explicit: false,
    auto_selectable: true,
    ...extra,
  };
}

let failures = 0;
function assert(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name} :: ${detail ?? ""}`);
  }
}

const baseOptions = {
  backoffInitialMs: 20,
  backoffMaxMs: 50,
  timeoutMs: 3000,
};

// 1. remote_token_ref 可解析：走到远程分支，握手失败归类 subprocess_unavailable
{
  const secrets = new MemorySecrets({
    "local://business": "ghp-biz",
    "local://remote-auth": "remote-auth-token",
  });
  const manager = new SubprocessManager(secrets, {
    ...baseOptions,
    command: "node",
    args: ["tests/fixtures/fake-github-mcp.mjs"],
  });
  let err;
  try {
    await manager.ensureStarted(remoteProfile("remote-ok"), "write");
  } catch (e) {
    err = e;
  }
  assert("remote reachable ref -> handshake failure classified", err?.code === "subprocess_unavailable", err?.code);
  await manager.shutdown();
}

// 2. remote_token_ref 缺失：前置拦截 credential_unavailable，不发起连接
{
  const secrets = new MemorySecrets({ "local://business": "ghp-biz" });
  const manager = new SubprocessManager(secrets, baseOptions);
  let err;
  try {
    await manager.ensureStarted(
      remoteProfile("remote-missing", { remote_token_ref: "local://remote-auth" }),
      "write",
    );
  } catch (e) {
    err = e;
  }
  assert("missing remote ref -> credential_unavailable", err?.code === "credential_unavailable", err?.code);
  await manager.shutdown();
}

console.log(failures === 0 ? "\nREMOTE AUTH ALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
