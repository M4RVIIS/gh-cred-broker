/**
 * 测试替身：最小 MCP stdio server（裸 JSON-RPC，不依赖 SDK）。
 * 仅用于验证代理的握手 / 转发 / 环境白名单隔离 / 崩溃自愈，不连接真实 GitHub。
 *
 * 行为开关（环境变量）：
 *   FAKE_MCP_BOOT_FAIL_TIMES=N  前 N 次启动立即退出 1（配合状态文件计数）
 *   FAKE_MCP_STATE_FILE=path    记录启动次数的临时文件
 *
 * 工具：
 *   echo                 回显 arguments
 *   __inspect_env__      回显环境变量名集合 + 令牌是否存在/长度 + host；不回显 secret 值
 */

import { readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { createInterface } from "node:readline";

// 崩溃开关走命令行参数（不经子进程环境白名单），避免污染隔离测试
const argv = process.argv.slice(2);
function argValue(flag) {
  const hit = argv.find((a) => a.startsWith(flag));
  return hit ? hit.slice(flag.length).replace(/^=/, "") : undefined;
}
const stateFile = argValue("--state-file=");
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
];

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
    reply(msg.id, {
      isError: true,
      content: [{ type: "text", text: `unknown tool: ${name}` }],
    });
  }
});

rl.on("close", () => process.exit(0));
