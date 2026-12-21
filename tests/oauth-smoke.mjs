// OAuth 用户令牌解析与刷新冒烟：持久化读取、refresh 换新与轮换写回、刷新失败不写旧值、
// 显式选号不参与自动选号、刷新后重启子进程注入新令牌、config 校验与强制显式。
// 依赖编译产物 dist/，先 `npm run build`：node tests/oauth-smoke.mjs
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, writeFileSync, rmSync } from "node:fs";
import { OAuthResolver, OAuthRefreshFailedError } from "../dist/credentials/oauth.js";
import { SecretUnavailableError } from "../dist/secret/provider.js";
import { SubprocessManager } from "../dist/subprocess/manager.js";
import { Router } from "../dist/routing/router.js";
import { loadConfig } from "../dist/config.js";

const fixture = resolve("tests/fixtures/fake-github-mcp.mjs");

const AT_REF = "local://oauth-at";
const RT_REF = "local://oauth-rt";
const CS_REF = "local://oauth-cs";

function oauthProfile(over = {}) {
  return {
    name: "oauth-user",
    type: "oauth",
    host: "https://github.com",
    client_id: "Iv1.xxxx",
    client_secret_ref: CS_REF,
    access_token_ref: AT_REF,
    refresh_token_ref: RT_REF,
    priority: 1,
    allowed_owners: ["M4RVIIS"],
    allowed_repos: ["M4RVIIS/*"],
    capabilities: ["contents:write"],
    requires_explicit: true,
    auto_selectable: false,
    ...over,
  };
}

/** 可写内存 secret；记录 set 调用，便于断言持久化写回。 */
class MemorySecrets {
  constructor(map) {
    this.map = { ...map };
    this.setCalls = [];
  }
  async get(ref) {
    if (!(ref in this.map)) throw new SecretUnavailableError(ref);
    return this.map[ref];
  }
  async set(ref, value) {
    this.setCalls.push(ref);
    this.map[ref] = value;
  }
}

class FakeOAuthClient {
  constructor(handler) {
    this.calls = [];
    this.handler = handler;
  }
  async refresh(params) {
    this.calls.push(params);
    return this.handler(params);
  }
}

let failures = 0;
function assert(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name} :: ${detail ?? ""}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  // ---- 1. resolve 首次读持久化 access token，二次命中缓存 ----
  const secrets1 = new MemorySecrets({
    [CS_REF]: "client-secret",
    [RT_REF]: "refresh-old",
    [AT_REF]: "access-old",
  });
  const client1 = new FakeOAuthClient(() => ({ accessToken: "access-new" }));
  const resolver1 = new OAuthResolver(client1, secrets1);
  const a1 = await resolver1.resolve(oauthProfile());
  assert("first resolve reads persisted access", a1 === "access-old", a1);
  const a1b = await resolver1.resolve(oauthProfile());
  assert("second resolve hits cache", a1b === "access-old" && secrets1.setCalls.length === 0, `set=${secrets1.setCalls.length}`);

  // ---- 2. refresh 成功且轮换 refresh_token：access / refresh 均写回 ----
  const client2 = new FakeOAuthClient(() => ({
    accessToken: "access-new",
    refreshToken: "refresh-new",
    expiresIn: 3600,
  }));
  const resolver2 = new OAuthResolver(client2, secrets1);
  const r2 = await resolver2.refresh(oauthProfile());
  assert("refresh returns new access", r2.accessToken === "access-new", r2.accessToken);
  assert("refresh rotated refresh token", r2.rotatedRefresh === true, String(r2.rotatedRefresh));
  assert("access token persisted", secrets1.map[AT_REF] === "access-new", secrets1.map[AT_REF]);
  assert("new refresh token persisted", secrets1.map[RT_REF] === "refresh-new", secrets1.map[RT_REF]);
  assert("two writes on rotation", secrets1.setCalls.filter((x) => x === AT_REF).length === 1 &&
    secrets1.setCalls.filter((x) => x === RT_REF).length === 1, JSON.stringify(secrets1.setCalls));

  // ---- 3. refresh 未轮换 refresh_token：只写回 access ----
  const secrets3 = new MemorySecrets({ [CS_REF]: "cs", [RT_REF]: "rt-old", [AT_REF]: "at-old" });
  const client3 = new FakeOAuthClient(() => ({ accessToken: "at-new", expiresIn: 3600 }));
  const resolver3 = new OAuthResolver(client3, secrets3);
  const r3 = await resolver3.refresh(oauthProfile());
  assert("no rotation leaves refresh untouched", r3.rotatedRefresh === false && secrets3.map[RT_REF] === "rt-old", JSON.stringify(secrets3.map));
  assert("only access written", secrets3.setCalls.join(",") === AT_REF, JSON.stringify(secrets3.setCalls));

  // ---- 4. refresh 失败 → oauth_refresh_failed，不写回、旧 token 保留 ----
  const secrets4 = new MemorySecrets({ [CS_REF]: "cs", [RT_REF]: "rt-old", [AT_REF]: "at-old" });
  const client4 = new FakeOAuthClient(() => {
    throw new Error("network down");
  });
  const resolver4 = new OAuthResolver(client4, secrets4);
  let failErr;
  try {
    await resolver4.refresh(oauthProfile());
  } catch (e) {
    failErr = e;
  }
  assert("refresh failure propagates", failErr instanceof OAuthRefreshFailedError, failErr?.constructor.name);
  assert("refresh failure code", failErr?.code === "oauth_refresh_failed", failErr?.code);
  assert("no write on failure", secrets4.setCalls.length === 0, JSON.stringify(secrets4.setCalls));
  assert("old access retained", secrets4.map[AT_REF] === "at-old", secrets4.map[AT_REF]);

  // ---- 5. 路由：OAuth 必须显式指定，不参与自动选号 ----
  const routerConfig = {
    profiles: [oauthProfile()],
    routing: { default: "deny" },
  };
  const router = new Router(routerConfig, secrets1);
  const explicit = await router.route({ operation: "git_push", owner: "M4RVIIS", credential_profile: "oauth-user" });
  assert("explicit oauth allowed", explicit.allowed && explicit.profile === "oauth-user", JSON.stringify(explicit));
  const auto = await router.route({ operation: "git_push", owner: "M4RVIIS" });
  assert("oauth excluded from auto", !auto.allowed && auto.reason === "no_matching_profile", JSON.stringify(auto));

  // ---- 6. 管理器接入：启动注入旧 access，refreshProfile 重启后注入新 access ----
  const spawnSecrets = new MemorySecrets({
    [CS_REF]: "client-secret",
    [RT_REF]: "refresh-old",
    [AT_REF]: "access-old",
  });
  const spawnClient = new FakeOAuthClient(() => ({
    accessToken: "access-spawn-new",
    refreshToken: "refresh-spawn-new",
    expiresIn: 3600,
  }));
  const oauthResolver = new OAuthResolver(spawnClient, spawnSecrets);
  const countFile = join(tmpdir(), `ghbroker-oauth-calls-${process.pid}.txt`);
  if (existsSync(countFile)) rmSync(countFile);
  const manager = new SubprocessManager(spawnSecrets, {
    command: "node",
    args: [fixture, `--call-count-file=${countFile}`],
    oauthResolver,
    backoffInitialMs: 50,
    backoffMaxMs: 200,
    timeoutMs: 5000,
  });

  const profile = oauthProfile();
  const view = await manager.ensureStarted(profile);
  assert("oauth child ready", view.status === "ready", JSON.stringify(view));
  const before = JSON.parse((await manager.callTool("oauth-user", "write", "__inspect_env__", {})).content[0].text);
  assert("child starts with old access", before.tokenLength === "access-old".length, JSON.stringify(before));

  await manager.refreshProfile("oauth-user");
  let restarted = await manager.ensureStarted("oauth-user");
  for (let i = 0; i < 20 && restarted.status !== "ready"; i++) {
    await sleep(100);
    restarted = await manager.ensureStarted("oauth-user");
  }
  assert("child restarted ready", restarted.status === "ready", JSON.stringify(restarted));
  const after = JSON.parse((await manager.callTool("oauth-user", "write", "__inspect_env__", {})).content[0].text);
  assert("child injected refreshed access", after.tokenLength === "access-spawn-new".length, JSON.stringify(after));
  const leaked = after.envNames.some((n) => /SECRET|REFRESH|PRIVATE/i.test(n)) ||
    JSON.stringify(after).includes("client-secret") ||
    JSON.stringify(after).includes("refresh-old");
  assert("client secret / refresh isolated", !leaked, "secret material not in child env");
  await manager.shutdown();
  if (existsSync(countFile)) rmSync(countFile);

  // ---- 7. config 校验：缺 OAuth 引用抛错；合法配置强制显式 ----
  const goodFile = join(tmpdir(), `ghbroker-oauth-good-${process.pid}.json`);
  writeFileSync(goodFile, JSON.stringify({
    profiles: [oauthProfile()],
    routing: { default: "deny" },
  }));
  const good = loadConfig(goodFile);
  const gp = good.profiles[0];
  assert("oauth forced explicit", gp.requires_explicit === true, String(gp.requires_explicit));
  assert("oauth not auto selectable", gp.auto_selectable === false, String(gp.auto_selectable));
  rmSync(goodFile);

  const badFile = join(tmpdir(), `ghbroker-oauth-bad-${process.pid}.json`);
  writeFileSync(badFile, JSON.stringify({
    profiles: [{ ...oauthProfile(), refresh_token_ref: undefined }],
    routing: { default: "deny" },
  }));
  let badErr;
  try {
    loadConfig(badFile);
  } catch (e) {
    badErr = e;
  }
  assert("missing oauth ref rejected", badErr instanceof Error && /refresh_token_ref/.test(badErr.message), badErr?.message);
  rmSync(badFile);

  console.log(failures === 0 ? "\nOAUTH ALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
