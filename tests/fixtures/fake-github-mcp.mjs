/**
 * 测试替身：最小 MCP stdio server（裸 JSON-RPC，不依赖 SDK）。
 * 仅用于验证代理的握手 / 转发 / 环境白名单隔离 / 崩溃自愈，不连接真实 GitHub。
 *
 * 命令行参数（不经子进程环境白名单）：
 *   --state-file=path       记录启动次数（配合 --fail-times）
 *   --fail-times=N          前 N 次启动立即退出 1
 *   --call-count-file=path  每次 tools/call 追加一行被调工具名，用于断言"拒绝时未转发"
 *
 * 工具：
 *   echo                 回显 arguments
 *   __inspect_env__      回显环境变量名集合 + 令牌是否存在/长度 + host；不回显 secret 值
 *   create_repository    模拟官方建仓，回显 { id, url }
 *   push_files           模拟官方单 commit 推送，回显 { ref, object:{ type, sha } }
 */

import { readFileSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
function argValue(flag) {
  const hit = argv.find((a) => a.startsWith(flag));
  return hit ? hit.slice(flag.length).replace(/^=/, "") : undefined;
}
const stateFile = argValue("--state-file=");
const callCountFile = argValue("--call-count-file=");
const failTimes = Number(argValue("--fail-times=") ?? "0");

let boots = 0;
if (stateFile && existsSync(stateFile)) {
  boots = Number(readFileSync(stateFile, "utf8").trim()) || 0;
}
boots += 1;
if (stateFile) writeFileSync(stateFile, String(boots), "utf8");

// 前 N 次启动失败，模拟子进程崩溃 / 握手失败
if (boots <= failTimes) {
  process.stderr.write(`fake-mcp boot fail #${boots}\n`);
  process.exit(1);
}

const TOOLS = [
  {
    name: "echo",
    description: "Echo back the received arguments (test stub).",
    inputSchema: { type: "object", properties: { message: { type: "string" } } },
  },
  {
    name: "__inspect_env__",
    description: "Report env var names and token presence without leaking values.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "create_repository",
    description: "Mock create_repository (test stub).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        organization: { type: "string" },
        description: { type: "string" },
        private: { type: "boolean" },
      },
    },
  },
  {
    name: "push_files",
    description: "Mock push_files (test stub).",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        branch: { type: "string" },
        message: { type: "string" },
        files: { type: "array" },
      },
    },
  },
  {
    name: "search_repositories",
    description: "Mock search_repositories (test stub, read-only).",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
    },
  },
  {
    name: "get_file_contents",
    description: "Mock get_file_contents (test stub, read-only).",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        path: { type: "string" },
      },
    },
  },
];

function recordCall(name) {
  if (callCountFile) appendFileSync(callCountFile, name + "\n", "utf8");
}

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }

  if (msg.method === "initialize") {
    reply(msg.id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "fake-github-mcp", version: "0.0.0" },
    });
    return;
  }

  if (msg.method === "tools/list") {
    reply(msg.id, { tools: TOOLS });
    return;
  }

  if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params ?? {};
    recordCall(name);

    if (name === "echo") {
      reply(msg.id, {
        content: [{ type: "text", text: JSON.stringify({ echoed: args }) }],
      });
      return;
    }

    if (name === "__inspect_env__") {
      const token = process.env.GITHUB_PERSONAL_ACCESS_TOKEN ?? "";
      reply(msg.id, {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              envNames: Object.keys(process.env).sort(),
              hasToken: token.length > 0,
              tokenLength: token.length,
              host: process.env.GITHUB_HOST ?? null,
            }),
          },
        ],
      });
      return;
    }

    if (name === "create_repository") {
      const owner = args.organization ?? "self";
      reply(msg.id, {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              id: "repo-mock-123",
              url: `https://github.com/${owner}/${args.name}`,
            }),
          },
        ],
      });
      return;
    }

    if (name === "push_files") {
      reply(msg.id, {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ref: `refs/heads/${args.branch}`,
              object: { type: "commit", sha: "mocksha-abcdef0123456789" },
            }),
          },
        ],
      });
      return;
    }

    if (name === "search_repositories") {
      reply(msg.id, {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              total_count: 1,
              incomplete_results: false,
              items: [{ full_name: "M4RVIIS/demo" }],
            }),
          },
        ],
      });
      return;
    }

    if (name === "get_file_contents") {
      reply(msg.id, {
        content: [
          {
            type: "text",
            text: JSON.stringify([
              { name: "README.md", path: "README.md", type: "file" },
            ]),
          },
        ],
      });
      return;
    }

    reply(msg.id, {
      isError: true,
      content: [{ type: "text", text: `unknown tool: ${name}` }],
    });
  }
});

rl.on("close", () => process.exit(0));
