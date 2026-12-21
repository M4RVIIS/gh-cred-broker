import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadConfig } from "./config.js";
import { Router } from "./routing/router.js";
import { EnvSecretProvider } from "./secret/provider.js";
import { AuditLogger } from "./audit.js";
import { SubprocessManager } from "./subprocess/manager.js";
import { AppResolver, HttpAppTokenClient } from "./credentials/githubApp.js";
import { OAuthResolver, HttpOAuthTokenClient } from "./credentials/oauth.js";
import type { BrokerContext, ActionOutcome } from "./context.js";
import { listProfiles } from "./tools/listProfiles.js";
import { checkAccess } from "./tools/checkAccess.js";
import { runCreateRepo } from "./tools/createRepo.js";
import { runGitPush } from "./tools/gitPush.js";
import type { RouteRequest } from "./types.js";

function outcomeContent(outcome: ActionOutcome) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(outcome, null, 2),
      },
    ],
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const secrets = new EnvSecretProvider();
  const router = new Router(config, secrets);
  const audit = new AuditLogger();
  const appResolver = new AppResolver(new HttpAppTokenClient(), secrets);
  const oauthResolver = new OAuthResolver(new HttpOAuthTokenClient(), secrets);
  const manager = new SubprocessManager(secrets, { appResolver, oauthResolver });

  const ctx: BrokerContext = { config, secrets, router, manager, audit };

  const server = new McpServer({
    name: "gh-cred-broker",
    version: "0.8.0",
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
      const result = await checkAccess(router, req);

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

  server.tool(
    "create_repo",
    "Create a repository through a routed credential profile. Permission is checked before forwarding to the execution engine.",
    {
      name: z.string().min(1),
      owner: z.string().optional(),
      visibility: z.enum(["private", "public"]).optional(),
      description: z.string().optional(),
      credential_profile: z.string().optional(),
      host: z.string().optional(),
    },
    async (args) => outcomeContent(await runCreateRepo(ctx, args)),
  );

  server.tool(
    "git_push",
    "Push multiple files in a single commit through a routed credential profile. Paths are validated and permissions checked before forwarding.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      branch: z.string().min(1),
      message: z.string().min(1),
      files: z.array(
        z.object({
          path: z.string(),
          content: z.string(),
          encoding: z.string().optional(),
        }),
      ),
      credential_profile: z.string().optional(),
      host: z.string().optional(),
    },
    async (args) => outcomeContent(await runGitPush(ctx, args)),
  );

  const transport = new StdioServerTransport();

  const shutdown = async (): Promise<void> => {
    await manager.shutdown();
    await server.close().catch(() => undefined);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  await server.connect(transport);
}

main().catch((err) => {
  // 启动失败：错误信息不得包含凭证材料
  process.stderr.write(`gh-cred-broker failed to start: ${(err as Error).message}\n`);
  process.exit(1);
});
