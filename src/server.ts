import http from "node:http";
import https from "node:https";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { loadConfig } from "./config.js";
import { Router } from "./routing/router.js";
import { CompositeSecretProvider } from "./secret/provider.js";
import { AuditLogger } from "./audit.js";
import { SubprocessManager } from "./subprocess/manager.js";
import { AppResolver, HttpAppTokenClient } from "./credentials/githubApp.js";
import { OAuthResolver, HttpOAuthTokenClient } from "./credentials/oauth.js";
import { HttpScopeProbe, NoopScopeProbe } from "./credentials/scopeProbe.js";
import { WriteRegistry } from "./registry/writeRegistry.js";
import type { BrokerContext, ActionOutcome } from "./context.js";
import { listProfiles } from "./tools/listProfiles.js";
import { checkAccess } from "./tools/checkAccess.js";
import { runCreateRepo } from "./tools/createRepo.js";
import { runGitPush } from "./tools/gitPush.js";
import { runSearchRepos } from "./tools/searchRepos.js";
import { runGetFile } from "./tools/getFile.js";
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

/** 启动 Streamable HTTP（可选 TLS）对外传输，返回关闭函数。 */
async function connectHttp(server: McpServer): Promise<() => Promise<void>> {
  const certPath = process.env.GHBROKER_TLS_CERT;
  const keyPath = process.env.GHBROKER_TLS_KEY;
  const useTls = Boolean(certPath && keyPath);
  const port = Number(process.env.GHBROKER_PORT) || 3000;
  const host = process.env.GHBROKER_HOST || "127.0.0.1";

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });
  await server.connect(transport);

  const requestListener = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => {
    const path = req.url?.split("?")[0];
    if (path !== "/mcp") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) req.destroy();
    });
    req.on("end", () => {
      let parsed: unknown;
      if (body) {
        try {
          parsed = JSON.parse(body);
        } catch {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid body" }));
          return;
        }
      }
      void transport.handleRequest(req, res, parsed);
    });
  };

  const httpServer = useTls
    ? https.createServer(
        { cert: readFileSync(certPath!), key: readFileSync(keyPath!) },
        requestListener,
      )
    : http.createServer(requestListener);

  await new Promise<void>((resolve) => httpServer.listen(port, host, () => resolve()));
  process.stderr.write(
    `gh-cred-broker listening on ${useTls ? "https" : "http"}://${host}:${port}/mcp\n`,
  );

  return async () => {
    await new Promise<void>((r) => httpServer.close(() => r()));
    await transport.close().catch(() => undefined);
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const secrets = new CompositeSecretProvider();
  const probe =
    process.env.GHBROKER_SCOPE_PROBE === "http"
      ? new HttpScopeProbe()
      : new NoopScopeProbe();
  const router = new Router(config, secrets, probe);
  const audit = new AuditLogger();
  const appResolver = new AppResolver(new HttpAppTokenClient(), secrets);
  const oauthResolver = new OAuthResolver(new HttpOAuthTokenClient(), secrets);
  const manager = new SubprocessManager(secrets, { appResolver, oauthResolver });
  const registry = new WriteRegistry();

  const ctx: BrokerContext = { config, secrets, router, manager, audit, registry };

  const server = new McpServer({
    name: "gh-cred-broker",
    version: "0.9.3",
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
        access: result.access,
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
      idempotency_key: z.string().optional(),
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
      idempotency_key: z.string().optional(),
    },
    async (args) => outcomeContent(await runGitPush(ctx, args)),
  );

  server.tool(
    "search_repositories",
    "Search repositories by query through a routed read-only profile. Read-only; permission is checked before forwarding.",
    {
      query: z.string().min(1),
      sort: z.string().optional(),
      order: z.string().optional(),
      page: z.number().optional(),
      perPage: z.number().optional(),
      minimal_output: z.boolean().optional(),
      credential_profile: z.string().optional(),
      host: z.string().optional(),
    },
    async (args) => outcomeContent(await runSearchRepos(ctx, args)),
  );

  server.tool(
    "get_file_contents",
    "Get file or directory contents from a repository through a routed read-only profile. Read-only; paths are validated before forwarding.",
    {
      owner: z.string().min(1),
      repo: z.string().min(1),
      path: z.string().optional(),
      ref: z.string().optional(),
      sha: z.string().optional(),
      fields: z.array(z.string()).optional(),
      credential_profile: z.string().optional(),
      host: z.string().optional(),
    },
    async (args) => outcomeContent(await runGetFile(ctx, args)),
  );

  const transportMode = process.env.GHBROKER_TRANSPORT ?? "stdio";
  let closeHttp: (() => Promise<void>) | undefined;

  const shutdown = async (): Promise<void> => {
    await closeHttp?.();
    await manager.shutdown();
    await server.close().catch(() => undefined);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  if (transportMode === "http" || transportMode === "tcp") {
    closeHttp = await connectHttp(server);
  } else {
    const transport = new StdioServerTransport();
    await server.connect(transport);
  }
}

main().catch((err) => {
  // 启动失败：错误信息不得包含凭证材料
  process.stderr.write(`gh-cred-broker failed to start: ${(err as Error).message}\n`);
  process.exit(1);
});
