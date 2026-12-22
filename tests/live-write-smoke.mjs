/**
 * Broker 真实写链路冒烟（env-gated，默认 skip；与只读 live-broker-smoke 分离）。
 *
 * 仅在显式打开且提供可清理目标仓时运行。会对真实 GitHub 产生一次提交（临时文件），
 * 幂等重放不产生第二次提交；脚本不自动删除文件 / 仓库，测后需手动清理。
 *
 * 前置（缺一即 SKIP 退出 0）：
 *   GHBROKER_LIVE_WRITE=1
 *   GHBROKER_CONFIG=config/profiles.json
 *   GHBROKER_SERVER_CMD=<github-mcp-server 二进制路径>
 *   GHBROKER_WRITE_OWNER=<owner>  GHBROKER_WRITE_REPO=<可清理测试仓>
 *   可选：GHBROKER_WRITE_PROFILE=<显式 profile 名>；GHBROKER_WRITE_BRANCH（默认 main）
 *   可选：GHBROKER_WRITE_CREATE_REPO=1 时再额外验证 create_repo 建仓（副作用更大）
 *   配置中对应 profile 需授予 contents:write（或 repository_creation:write）能力。
 */
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ENABLED = process.env.GHBROKER_LIVE_WRITE === "1";

function skip(reason) {
  console.log(`SKIP live write: ${reason}`);
  process.exit(0);
}

if (!ENABLED) skip("GHBROKER_LIVE_WRITE != 1");

const configPath = process.env.GHBROKER_CONFIG ?? resolve("config/profiles.json");
const serverCmd = process.env.GHBROKER_SERVER_CMD;
if (!serverCmd) skip("GHBROKER_SERVER_CMD not set");

const owner = process.env.GHBROKER_WRITE_OWNER;
const repo = process.env.GHBROKER_WRITE_REPO;
if (!owner || !repo) skip("GHBROKER_WRITE_OWNER/REPO not set");

const profile = process.env.GHBROKER_WRITE_PROFILE;
const branch = process.env.GHBROKER_WRITE_BRANCH ?? "main";
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const filePath = `broker-smoke/${stamp}.md`;

const transport = new StdioClientTransport({
  command: "node",
  args: ["dist/server.js"],
  cwd: resolve("."),
  env: { ...process.env, GHBROKER_CONFIG: configPath },
});

const client = new Client({ name: "live-write-smoke", version: "1.0.0" });

let failures = 0;
function assert(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name} :: ${detail ?? ""}`);
  }
}

async function call(name, args) {
  const res = await client.callTool({ name, arguments: args });
  return res.content[0].text;
}

try {
  await client.connect(transport);

  // 前置权限校验：确认该 profile 具备写能力，未授写应在路由层被拒、不转发
  const checkArgs = { operation: "git_push", owner, repo };
  if (profile) checkArgs.credential_profile = profile;
  const checkText = await call("check_access", checkArgs);
  assert("write check_access routed", checkText.includes("allowed"), checkText.slice(0, 300));

  const idempotencyKey = `broker-smoke-${stamp}`;
  const pushArgs = {
    owner,
    repo,
    branch,
    message: `broker smoke ${stamp}`,
    files: [{ path: filePath, content: `# broker smoke\n\n${stamp}\n` }],
    idempotency_key: idempotencyKey,
  };
  if (profile) pushArgs.credential_profile = profile;

  const pushed = await call("git_push", pushArgs);
  let pushBody = {};
  try {
    pushBody = JSON.parse(pushed);
  } catch {
    /* 保留原始文本用于断言详情 */
  }
  assert("git_push ok", pushBody.body?.commit_sha || pushed.length > 0, pushed.slice(0, 300));
  assert("commit_sha returned", Boolean(pushBody.body?.commit_sha), JSON.stringify(pushBody));
  assert("profile attached", Boolean(pushBody.body?.profile), JSON.stringify(pushBody));

  // 同幂等键重放：应命中已提交记录，返回 idempotent_replay，不产生第二次提交
  const replay = await call("git_push", pushArgs);
  let replayBody = {};
  try {
    replayBody = JSON.parse(replay);
  } catch {
    /* noop */
  }
  assert("idempotent replay", replayBody.body?.idempotent_replay === true, replay.slice(0, 300));

  // 可选：建仓（副作用更大，显式打开才跑）
  if (process.env.GHBROKER_WRITE_CREATE_REPO === "1") {
    const createArgs = { name: `broker-smoke-${stamp}`, visibility: "private" };
    if (profile) createArgs.credential_profile = profile;
    const created = await call("create_repo", createArgs);
    let createdBody = {};
    try {
      createdBody = JSON.parse(created);
    } catch {
      /* noop */
    }
    assert("create_repo ok", Boolean(createdBody.body?.full_name), created.slice(0, 300));
  }
} finally {
  await client.close();
}

console.log(failures === 0 ? "\nLIVE WRITE ALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
