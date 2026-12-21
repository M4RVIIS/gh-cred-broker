/**
 * `search_repositories` 代理工具（DESIGN 6.6 读类映射）。
 * 只读：前置路由校验通过后转发官方 `search_repositories`；结果为公开/授权仓库元数据，不含凭证。
 */

import type { BrokerContext, ActionOutcome } from "../context.js";
import { findProfile, deniedOutcome } from "../context.js";
import type { RouteRequest } from "../types.js";
import { SubprocessUnavailableError } from "../subprocess/client.js";
import { classifyToolError } from "../errors.js";

/** 官方执行引擎工具名（映射表 DESIGN 6.6） */
export const OFFICIAL_SEARCH_REPOSITORIES = "search_repositories";

export interface SearchReposInput {
  query: string;
  sort?: string;
  order?: string;
  page?: number;
  perPage?: number;
  minimal_output?: boolean;
  credential_profile?: string;
  host?: string;
}

export async function runSearchRepos(
  ctx: BrokerContext,
  input: SearchReposInput,
): Promise<ActionOutcome> {
  const req: RouteRequest = {
    operation: "search_repos",
    host: input.host,
    credential_profile: input.credential_profile,
    access: "read",
  };
  const route = await ctx.router.route(req);
  const selection = input.credential_profile ? "explicit" : "auto";

  if (!route.allowed || !route.profile) {
    ctx.audit.log({
      operation: "search_repos",
      profile: route.profile,
      selection,
      access: "read",
      host: input.host,
      result: "denied",
      error_code: route.reason ?? null,
    });
    return deniedOutcome(route.reason ?? "no_matching_profile", {
      required_capabilities: route.required_capabilities,
      required_scopes: route.required_scopes,
    });
  }

  const profile = findProfile(ctx.config, route.profile);
  if (!profile) {
    return deniedOutcome("profile_not_found");
  }

  try {
    await ctx.manager.ensureStarted(profile, "read");

    const officialArgs: Record<string, unknown> = { query: input.query };
    if (input.sort !== undefined) officialArgs.sort = input.sort;
    if (input.order !== undefined) officialArgs.order = input.order;
    if (input.page !== undefined) officialArgs.page = input.page;
    if (input.perPage !== undefined) officialArgs.perPage = input.perPage;
    if (input.minimal_output !== undefined) {
      officialArgs.minimal_output = input.minimal_output;
    }

    const { result } = await ctx.manager.callToolWithUnauthorizedRetry(
      profile,
      "read",
      OFFICIAL_SEARCH_REPOSITORIES,
      officialArgs,
    );
    const errCode = classifyToolError(result);
    const view = ctx.manager.getView(profile, "read");

    if (errCode) {
      ctx.audit.log({
        operation: "search_repos",
        profile: profile.name,
        profile_type: profile.type,
        selection,
        access: "read",
        host: profile.host,
        subprocess_pid: view?.pid ?? undefined,
        result: "error",
        error_code: errCode,
      });
      return { ok: false, errorCode: errCode, body: {} };
    }

    ctx.audit.log({
      operation: "search_repos",
      profile: profile.name,
      profile_type: profile.type,
      selection,
      access: "read",
      host: profile.host,
      subprocess_pid: view?.pid ?? undefined,
      result: "success",
    });
    return { ok: true, body: { profile: profile.name, content: result.content } };
  } catch (err) {
    const code =
      err instanceof SubprocessUnavailableError
        ? err.code
        : "subprocess_error";
    ctx.audit.log({
      operation: "search_repos",
      profile: profile.name,
      profile_type: profile.type,
      selection,
      access: "read",
      host: profile.host,
      result: "error",
      error_code: code,
    });
    return { ok: false, errorCode: code, body: {} };
  }
}
