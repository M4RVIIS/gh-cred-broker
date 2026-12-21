import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig } from "./config.js";
import { Router } from "./routing/router.js";
import { EnvSecretProvider } from "./secret/provider.js";
import { AuditLogger } from "./audit.js";
import { listProfiles } from "./tools/listProfiles.js";
import { checkAccess } from "./tools/checkAccess.js";
import type { RouteRequest } from "./types.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const secrets = new EnvSecretProvider();
  const router = new Router(config, secrets);
  const audit = new AuditLogger();

  const server = new McpServer({
    name: "gh-cred-broker",
    version: "0.1.0",
  });

  server.tool(
    "list_credential_profiles",
    "List available credential profiles as summaries only. Never returns secrets, tokens, or private keys.",
    {},
    async () => ({
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(listProfiles(config), null, 2),
        },
      ],
    }),
  );

  server.tool(
    "check_access",
    "Pre-flight check whether an operation is allowed under a routed profile. Does not forward to any execution engine.",
    {
      operation: z.string().min(1),
      owner: z.string().optional(),
      repo: z.string().optional(),
      host: z.string().optional(),
      credential_profile: z.string().optional(),
    },
    async (args) => {
      const req: RouteRequest = {
        operation: args.operation,
        owner: args.owner,
        repo: args.repo,
        host: args.host,
        credential_profile: args.credential_profile,
      };
      const result = checkAccess(router, req);

      audit.log({
        operation: req.operation,
        profile: result.profile,
        profile_type: config.profiles.find((p) => p.name === result.profile)?.type,
        selection: req.credential_profile ? "explicit" : "auto",
        host: req.host,
        owner: req.owner,
        repo: req.repo,
        result: result.allowed ? "success" : "denied",
        error_code: result.reason ?? null,
      });

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  // 启动失败：错误信息不得包含凭证材料
  process.stderr.write(`gh-cred-broker failed to start: ${(err as Error).message}\n`);
  process.exit(1);
});
