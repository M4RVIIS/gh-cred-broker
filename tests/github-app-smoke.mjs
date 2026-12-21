// GitHub App 安装令牌解析冒烟：JWT claims、两级缓存命中、401 重试一次、到期刷新、私钥隔离。
// 依赖编译产物 dist/，先 `npm run build`：node tests/github-app-smoke.mjs
import crypto from "node:crypto";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { AppResolver, AppUnauthorizedError } from "../dist/credentials/githubApp.js";
import { SecretUnavailableError } from "../dist/secret/provider.js";
import { SubprocessManager } from "../dist/subprocess/manager.js";

const fixture = resolve("tests/fixtures/fake-github-mcp.mjs");

const { privateKey: appPrivateKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" },
  publicKeyEncoding: { type: "pkcs1", format: "pem" },
});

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

/** 记录调用的替身客户端；handler 决定返回或抛错 */
class FakeAppClient {
  constructor(handler) {
    this.calls = [];
    this.handler = handler;
  }
  async getInstallationToken(installationId, jwt, host) {
    this.calls.push({ installationId, jwt, host });
    return this.handler(installationId, jwt, host);
  }
}

function decodeJwt(jwt) {
  const [h, p] = jwt.split(".");
  const dec = (s) => {
    s = s.replace(/-/g, "+").replace(/_/g, "/");
    while (s.length % 4) s += "=";
    return JSON.parse(Buffer.from(s, "base64").toString("utf8"));
  };
  return { header: dec(h), payload: dec(p) };
}

const appProfile = {
  name: "org-app",
  type: "github_app",
  host: "https://github.com",
  app_id: 12345,
  private_key_ref: "local://app-pk",
  installations: { "my-org": 67890 },
  priority: 20,
  allowed_owners: ["my-org"],
  allowed_repos: ["my-org/*"],
  capabilities: ["contents:write", "repository_creation:write"],
  requires_explicit: false,
  auto_selectable: true,
};

const secrets = new MemorySecrets({ "local://app-pk": appPrivateKey });

let failures = 0;
function assert(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name} :: ${detail ?? ""}`);
  }
}

const future = (min) => new Date(Date.now() + min * 60_000).toISOString();

async function main() {
  // 1. 首次获取 → 第二次命中缓存（不重复调客户端）
  const client1 = new FakeAppClient(() => ({
    token: "inst-token-1",
    expiresAt: future(30),
  }));
  const resolver1 = new AppResolver(client1, secrets);
  const t1 = await resolver1.resolve(appProfile, "my-org");
  assert("first resolve returns token", t1.token === "inst-token-1", t1.token);
  assert("installation id resolved", t1.installationId === 67890, String(t1.installationId));
  const t1b = await resolver1.resolve(appProfile, "my-org");
  assert("second resolve hits cache", t1b.token === "inst-token-1" && client1.calls.length === 1, `calls=${client1.calls.length}`);

  // 2. JWT claims：iss / alg / iat 提前 / exp 窗口
  const firstJwt = client1.calls[0].jwt;
  const { header, payload } = decodeJwt(firstJwt);
  const now = Math.floor(Date.now() / 1000);
  assert("jwt alg RS256", header.alg === "RS256" && header.typ === "JWT", JSON.stringify(header));
  assert("jwt iss = app id", payload.iss === "12345", payload.iss);
  assert("jwt iat skewed back", payload.iat <= now - 55, `iat=${payload.iat} now=${now}`);
  assert("jwt exp within 10min", payload.exp - payload.iat <= 600, `ttl=${payload.exp - payload.iat}`);

  // 3. 401 → 清缓存重试一次成功
  let attempts = 0;
  const client2 = new FakeAppClient(() => {
    attempts++;
    if (attempts === 1) throw new AppUnauthorizedError();
    return { token: "inst-token-retry", expiresAt: future(30) };
  });
  const resolver2 = new AppResolver(client2, secrets);
  const t2 = await resolver2.resolve(appProfile, "my-org");
  assert("401 retry succeeds", t2.token === "inst-token-retry", t2.token);
  assert("retry called exactly twice", client2.calls.length === 2, `calls=${client2.calls.length}`);

  // 4. 401 重试仍失败 → 抛 AppUnauthorizedError
  const client3 = new FakeAppClient(() => {
    throw new AppUnauthorizedError();
  });
  const resolver3 = new AppResolver(client3, secrets);
  let authErr;
  try {
    await resolver3.resolve(appProfile, "my-org");
  } catch (e) {
    authErr = e;
  }
  assert("persistent 401 propagates", authErr instanceof AppUnauthorizedError, authErr?.constructor.name);
  assert("retry only once on 401", client3.calls.length === 2, `calls=${client3.calls.length}`);

  // 5. 临近到期（5min 缓冲内）→ 重新获取
  const client4 = new FakeAppClient(() => ({
    token: "inst-token-refresh",
    expiresAt: future(2), // 2 分钟后到期，落在刷新缓冲内
  }));
  const resolver4 = new AppResolver(client4, secrets);
  await resolver4.resolve(appProfile, "my-org"); // 首次写入短到期缓存
  const t4 = await resolver4.resolve(appProfile, "my-org");
  assert("near-expiry refreshes", t4.token === "inst-token-refresh" && client4.calls.length === 2, `calls=${client4.calls.length}`);

  // 6. 管理器接入：App 子进程注入安装令牌，私钥不进入子进程环境
  const countFile = join(tmpdir(), `ghbroker-app-calls-${process.pid}.txt`);
  if (existsSync(countFile)) rmSync(countFile);
  const appResolver = new AppResolver(
    new FakeAppClient(() => ({ token: "inst-token-spawn", expiresAt: future(30) })),
    secrets,
  );
  const manager = new SubprocessManager(secrets, {
    command: "node",
    args: [fixture, `--call-count-file=${countFile}`],
    appResolver,
    backoffInitialMs: 50,
    backoffMaxMs: 200,
    timeoutMs: 5000,
  });
  const view = await manager.ensureStarted(appProfile);
  assert("app child ready", view.status === "ready", JSON.stringify(view));
  const inspect = await manager.callTool("org-app", "write", "__inspect_env__", {});
  const env = JSON.parse(inspect.content[0].text);
  assert("child gets installation token", env.hasToken && env.tokenLength === "inst-token-spawn".length, JSON.stringify({ hasToken: env.hasToken, tokenLength: env.tokenLength }));
  const leaked = appPrivateKey.includes("PRIVATE KEY") && env.envNames.some((n) => /PRIVATE|SECRET|KEY/i.test(n));
  assert("private key not in child env", !leaked && !JSON.stringify(env).includes("PRIVATE KEY"), "private key isolated");
  await manager.shutdown();
  if (existsSync(countFile)) rmSync(countFile);

  console.log(failures === 0 ? "\nGITHUB APP ALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
