// MCP 协议层冒烟：以 client 身份 stdio 连接 server，验证握手、工具列表与一次调用。
// 运行：node tests/mcp-smoke.mjs
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: "node",
  args: ["dist/server.js"],
  cwd: resolve("."),
  env: {
    ...process.env,
    GHBROKER_CONFIG: resolve("config/profiles.example.json"),
  },
});

const client = new Client({ name: "mcp-smoke", version: "0.1.0" });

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

  const tools = await client.listTools();
  const names = tools.tools.map((t) => t.name);
  assert(
    "tools registered",
    [
      "list_credential_profiles",
      "check_access",
      "create_repo",
      "git_push",
      "search_repositories",
      "get_file_contents",
    ].every((n) => names.includes(n)),
    names.join(","),
  );

  const list = await client.callTool({ name: "list_credential_profiles", arguments: {} });
  const listText = list.content[0].text;
  assert("list returns profiles", listText.includes("personal-pat"), listText);
  assert("list leaks no ref", !/secret_ref|token_ref|private_key/.test(listText));

  const check = await client.callTool({
    name: "check_access",
    arguments: { operation: "create_repo", owner: "M4RVIIS" },
  });
  const checkText = check.content[0].text;
  assert("check_access routes", checkText.includes('"allowed": true') && checkText.includes("personal-pat"), checkText);
} finally {
  await client.close();
}

console.log(failures === 0 ? "\nMCP ALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
