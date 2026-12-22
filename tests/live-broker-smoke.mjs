/**
 * Broker 真实链路冒烟（env-gated，默认 skip）。
 *
 * 与 e2e-real.mjs 的区别：本用例走完整 broker stdio 链路（配置 → 路由 → 子进程编排 →
 * 官方 server 转发），而不是直接连子进程。只读工具优先；写工具不在本脚本自动触发。
 *
 * 前置：
 *   GHBROKER_LIVE=1
 *   GHBROKER_CONFIG=config/profiles.json        # 引用 env 注入的真实 PAT
 *   GHBROKER_SERVER_CMD=<github-mcp-server 二进制路径>
 *   环境变量中提供 profiles.json 引用的 *_ref 令牌
 *   可选：GHBROKER_LIVE_OWNER / GHBROKER_LIVE_REPO / GHBROKER_LIVE_PATH 用于 get_file_contents
 *
 * 直接运行（缺任一前置即 SKIP 退出 0）：
 *   node tests/live-broker-smoke.mjs
 */
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ENABLED = process.env.GHBROKER_LIVE === "1";

function skip(reason) {
  console.log(`SKIP live broker: ${reason}`);
  process.exit(0);
}

if (!ENABLED) skip("GHBROKER_LIVE != 1");

const configPath = process.env.GHBROKER_CONFIG ?? resolve("config/profiles.json");
const serverCmd = process.env.GHBROKER_SERVER_CMD;
if (!serverCmd) skip("GHBROKER_SERVER_CMD not set");

const transport = new StdioClientTransport({
  command: "node",
  args: ["dist/server.js"],
  cwd: resolve("."),
  env: {
    ...process.env,
    GHBROKER_CONFIG: configPath,
  },
});

const client = new Client({ name: "live-broker-smoke", version: "1.0.0" });

let failures = 0;
function assert(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name} :: ${detail ?? ""}`);
  }
}

try {
  await client.connect(transport);

  const listed = await client.listTools();
  const names = listed.tools.map((t) => t.name);
  assert("tools listed", names.length >= 4, names.join(","));

  const list = await client.callTool({ name: "list_credential_profiles", arguments: {} });
  const listText = list.content[0].text;
  assert("list returns profiles", listText.includes("\"profiles\""), listText);
  assert("list leaks no secret ref", !/secret_ref|token_ref|private_key_ref/.test(listText), listText);

  // 前置校验：只读搜索的路由决策（不触发写）
  const check = await client.callTool({
    name: "check_access",
    arguments: { operation: "search_repos" },
  });
  const checkText = check.content[0].text;
  assert("check_access search routed", checkText.includes("allowed"), checkText);

  // 只读转发：仓库搜索
  const search = await client.callTool({
    name: "search_repositories",
    arguments: { query: "language:typescript", perPage: 5 },
  });
  const searchText = search.content[0].text;
  assert("search forwarded", searchText.length > 0, searchText.slice(0, 300));

  // 只读转发：文件内容（需显式提供 owner/repo/path，否则跳过该断言）
  const owner = process.env.GHBROKER_LIVE_OWNER;
  const repo = process.env.GHBROKER_LIVE_REPO;
  const path = process.env.GHBROKER_LIVE_PATH;
  if (owner && repo && path) {
    const file = await client.callTool({
      name: "get_file_contents",
      arguments: { owner, repo, path },
    });
    const fileText = file.content[0].text;
    assert("get_file forwarded", fileText.length > 0, fileText.slice(0, 300));

    // 显式选中受限 profile（P3）：验证独立句柄与令牌注入
    const fileScoped = await client.callTool({
      name: "get_file_contents",
      arguments: { owner, repo, path, credential_profile: "m4rviis-repo" },
    });
    const scopedText = fileScoped.content[0].text;
    assert("scoped profile get_file forwarded", scopedText.length > 0, scopedText.slice(0, 300));
  } else {
    console.log("SKIP get_file_contents: GHBROKER_LIVE_OWNER/REPO/PATH 未提供");
  }

  // Classic profile 显式链路（classic 不参与自动选号，必须显式指定）
  const cOwner = process.env.GHBROKER_CLASSIC_OWNER;
  const cRepo = process.env.GHBROKER_CLASSIC_REPO;
  const cPath = process.env.GHBROKER_CLASSIC_PATH;
  const cProfile = process.env.GHBROKER_CLASSIC_PROFILE ?? "loradix-classic";
  if (cOwner && cRepo && cPath) {
    const cCheck = await client.callTool({
      name: "check_access",
      arguments: { operation: "get_file", owner: cOwner, repo: cRepo, credential_profile: cProfile },
    });
    assert("classic check_access routed", cCheck.content[0].text.includes("allowed"), cCheck.content[0].text);
    const cFile = await client.callTool({
      name: "get_file_contents",
      arguments: { owner: cOwner, repo: cRepo, path: cPath, credential_profile: cProfile },
    });
    assert("classic get_file forwarded", cFile.content[0].text.length > 0, cFile.content[0].text.slice(0, 300));
  } else {
    console.log("SKIP classic: GHBROKER_CLASSIC_OWNER/REPO/PATH 未提供");
  }

  // 跨账号拒绝：classic profile 显式访问非授权 owner，前置校验不得放行
  const cross = await client.callTool({
    name: "check_access",
    arguments: { operation: "get_file", owner: "M4RVIIS", repo: "test-repo", credential_profile: cProfile },
  });
  const crossText = cross.content[0].text;
  assert("cross-account denied", /"allowed": false/.test(crossText) && crossText.includes("owner_not_allowed"), crossText);
} finally {
  await client.close();
}

console.log(failures === 0 ? "\nLIVE BROKER ALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
