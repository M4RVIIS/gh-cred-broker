// 单元冒烟：本地文件 secret store、composite 分发、HTTP scope 探测、写幂等注册表。
// 依赖编译产物 dist/，先 `npm run build`：node tests/secret-store-smoke.mjs
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, statSync, existsSync, rmSync } from "node:fs";
import {
  CompositeSecretProvider,
  EnvSecretProvider,
  LocalFileSecretProvider,
  SecretUnavailableError,
} from "../dist/secret/provider.js";
import { HttpScopeProbe } from "../dist/credentials/scopeProbe.js";
import { WriteRegistry } from "../dist/registry/writeRegistry.js";

let failures = 0;
function assert(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name} :: ${detail ?? ""}`);
  }
}

// ---- 1. LocalFileSecretProvider：set/get 往返，路径穿越拒绝 ----
const dir = mkdtempSync(join(tmpdir(), "ghbroker-secret-"));
try {
  const local = new LocalFileSecretProvider(dir);
  await local.set("local://github/personal", "secret-value-123");
  const got = await local.get("local://github/personal");
  assert("local store round-trip", got === "secret-value-123", got);

  const file = join(dir, encodeURIComponent("github/personal"));
  assert("secret file written", existsSync(file), file);
  const mode = statSync(file).mode & 0o777;
  // POSIX 下应为 0600；Windows 权限位为尽力而为，不做硬断言
  assert("secret file mode 0600 (POSIX)", process.platform === "win32" || mode === 0o600, `mode=${mode.toString(8)}`);

  let traverseErr;
  try {
    await local.get("local://../etc/passwd");
  } catch (e) {
    traverseErr = e;
  }
  assert("traversal ref rejected", traverseErr instanceof SecretUnavailableError, traverseErr?.code);

  let missingErr;
  try {
    await local.get("local://does-not-exist");
  } catch (e) {
    missingErr = e;
  }
  assert("missing ref unavailable", missingErr?.code === "credential_unavailable", missingErr?.code);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// ---- 2. CompositeSecretProvider 按 scheme 分发 ----
{
  const dir2 = mkdtempSync(join(tmpdir(), "ghbroker-comp-"));
  try {
    process.env.GHB_TEST_ENV_SECRET = "env-secret-value";
    const composite = new CompositeSecretProvider(
      new EnvSecretProvider(),
      new LocalFileSecretProvider(dir2),
    );
    const envVal = await composite.get("env:GHB_TEST_ENV_SECRET");
    assert("composite reads env:", envVal === "env-secret-value", envVal);

    await composite.set("local://comp-key", "local-secret-value");
    const localVal = await composite.get("local://comp-key");
    assert("composite reads local:", localVal === "local-secret-value", localVal);

    let envSetErr;
    try {
      await composite.set("env:GHB_TEST_ENV_SECRET", "x");
    } catch (e) {
      envSetErr = e;
    }
    assert("env: set unsupported", envSetErr instanceof Error, envSetErr?.message);
    delete process.env.GHB_TEST_ENV_SECRET;
  } finally {
    rmSync(dir2, { recursive: true, force: true });
  }
}

// ---- 3. HttpScopeProbe：解析 X-OAuth-Scopes 响应头 ----
{
  const profile = { host: "https://github.com" };
  const headerFetch = async () => ({
    ok: true,
    headers: { get: (k) => (k.toLowerCase() === "x-oauth-scopes" ? "repo, workflow" : null) },
  });
  const probe = new HttpScopeProbe(headerFetch);
  const scopes = await probe.probe(profile, "token");
  assert("probe parses scopes", Array.isArray(scopes) && scopes.join(",") === "repo,workflow", JSON.stringify(scopes));

  const noHeaderFetch = async () => ({ ok: true, headers: { get: () => null } });
  const noHeader = await new HttpScopeProbe(noHeaderFetch).probe(profile, "token");
  assert("probe missing header -> null", noHeader === null, String(noHeader));

  const notOkFetch = async () => ({ ok: false, status: 403, headers: { get: () => null } });
  const notOk = await new HttpScopeProbe(notOkFetch).probe(profile, "token");
  assert("probe non-2xx -> null", notOk === null, String(notOk));

  const throwFetch = async () => { throw new Error("network"); };
  const threw = await new HttpScopeProbe(throwFetch).probe(profile, "token");
  assert("probe network error -> null", threw === null, String(threw));

  const empty = await probe.probe(profile, "");
  assert("probe empty token -> null", empty === null, String(empty));
}

// ---- 4. WriteRegistry：fresh / 在途拦截 / 提交重放 / 失败可重建 ----
{
  const registry = new WriteRegistry();
  const meta = { operation: "git_push", profile: "p", access: "write" };

  const b1 = registry.begin("k1", meta, "r1");
  assert("begin fresh in_flight", b1.fresh && b1.status === "in_flight", JSON.stringify(b1));

  const b2 = registry.begin("k1", meta, "r2");
  assert("repeated in_flight blocked", !b2.fresh && b2.status === "in_flight", JSON.stringify(b2));

  registry.commit("k1", { commit_sha: "sha-123" });
  const b3 = registry.begin("k1", meta, "r3");
  assert("committed replays result", b3.status === "committed" && b3.record?.result?.commit_sha === "sha-123", JSON.stringify(b3.record));

  registry.fail("k1");
  const b4 = registry.begin("k1", meta, "r4");
  assert("failed allows re-begin", b4.fresh && b4.status === "in_flight", JSON.stringify(b4));
}

console.log(failures === 0 ? "\nSECRET/REGISTRY ALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
