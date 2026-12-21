// 冒烟验证：直接调用路由与摘要逻辑，不启动 MCP 协议。
// 运行：node tests/smoke.mjs
import { resolve } from "node:path";
import { loadConfig } from "../dist/config.js";
import { Router } from "../dist/routing/router.js";
import { EnvSecretProvider } from "../dist/secret/provider.js";
import { listProfiles } from "../dist/tools/listProfiles.js";

const config = loadConfig(resolve("config/profiles.example.json"));
const router = new Router(config, new EnvSecretProvider());

let failures = 0;
function assert(name, cond, detail) {
  if (cond) {
    console.log(`PASS  ${name}`);
  } else {
    failures++;
    console.log(`FAIL  ${name} :: ${detail ?? ""}`);
  }
}

async function main() {
  // 1. 摘要不含任何 secret 材料
  const summary = listProfiles(config);
  const blob = JSON.stringify(summary);
  assert("summary has no secret_ref", !/secret_ref|token_ref|private_key_ref|client_secret_ref/.test(blob));
  assert("summary profile count", summary.profiles.length === 5);

  // 2. 自动选号命中 personal-pat
  const r1 = await router.route({ operation: "create_repo", owner: "M4RVIIS" });
  assert("auto create_repo allowed", r1.allowed && r1.profile === "personal-pat", JSON.stringify(r1));

  // 3. 显式不存在
  const r2 = await router.route({ operation: "create_repo", credential_profile: "no-such" });
  assert("unknown explicit profile", !r2.allowed && r2.reason === "profile_not_found", JSON.stringify(r2));

  // 4. Classic 不参与自动选号；普通 push 命中 personal-pat
  const r3 = await router.route({ operation: "git_push", owner: "M4RVIIS" });
  assert("auto git_push excludes classic", r3.allowed && r3.profile === "personal-pat", JSON.stringify(r3));

  // 5. workflow 推送：personal 缺 workflows:write，classic 被排除 → 无候选
  const r4 = await router.route({ operation: "git_push", owner: "M4RVIIS" }, { hasWorkflow: true });
  assert("workflow push no auto candidate", !r4.allowed && r4.reason === "no_matching_profile", JSON.stringify(r4));

  // 6. 显式 legacy-classic + workflow，scope 满足
  const r5 = await router.route(
    { operation: "git_push", owner: "M4RVIIS", credential_profile: "legacy-classic" },
    { hasWorkflow: true },
  );
  assert("explicit classic workflow allowed", r5.allowed && r5.profile === "legacy-classic", JSON.stringify(r5));

  // 7. owner 不匹配：自动选号无候选 → no_matching_profile；显式指定 → owner_not_allowed
  const r6 = await router.route({ operation: "create_repo", owner: "stranger" });
  assert("auto owner not allowed → no candidate", !r6.allowed && r6.reason === "no_matching_profile", JSON.stringify(r6));
  const r6b = await router.route({ operation: "create_repo", owner: "stranger", credential_profile: "personal-pat" });
  assert("explicit owner not allowed", !r6b.allowed && r6b.reason === "owner_not_allowed", JSON.stringify(r6b));

  // 8. 未知操作
  const r7 = await router.route({ operation: "delete_repo" });
  assert("unknown operation denied", !r7.allowed && r7.reason === "no_matching_profile", JSON.stringify(r7));

  // 9. host 不一致 → host_mismatch（显式指定也按实例匹配拦截）
  const r8 = await router.route({
    operation: "create_repo",
    owner: "M4RVIIS",
    credential_profile: "personal-pat",
    host: "https://ghe.example.com",
  });
  assert("host mismatch", !r8.allowed && r8.reason === "host_mismatch", JSON.stringify(r8));

  // 10. host 归一化：尾斜杠 / 大小写差异不视为 mismatch
  const r9 = await router.route({
    operation: "create_repo",
    owner: "M4RVIIS",
    credential_profile: "personal-pat",
    host: "https://GitHub.com/",
  });
  assert("host normalized match", r9.allowed && r9.profile === "personal-pat", JSON.stringify(r9));

  console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
