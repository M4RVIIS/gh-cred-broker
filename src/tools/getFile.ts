/**
 * `get_file_contents` 代理工具（DESIGN 6.6 读类映射）。
 * 只读：前置路由校验与路径校验通过后转发官方 `get_file_contents`；不读取 Agent 传入的本地路径。
 */

import type { BrokerContext, ActionOutcome } from "../context.js";
import { findProfile, deniedOutcome } from "../context.js";
import type { RouteRequest } from "../types.js";
import { SubprocessUnavailableError } from "../subprocess/client.js";
import { classifyToolError } from "../errors.js";
import { validateRepoPath } from "../validation/paths.js";

/** 官方执行引擎工具名（映射表 DESIGN 6.6） */
export const OFFICIAL_GET_FILE_CONTENTS = "get_file_contents";

export interface GetFileInput {
  owner: string;
  repo: string;
  path?: string;
  ref?: string;
  sha?: string;
  fields?: string[];
  credential_profile?: string;
  host?: string;
}

export async function runGetFile(
  ctx: BrokerContext,
  input: GetFileInput,
): Promise<ActionOutcome> {
  // 路径前置校验：拒绝绝对路径 / .. / 反斜杠 / 控制字符（只读同样适用）
  if (input.path !== undefined) {
    const checked = validateRepoPath(input.path);
    if (!checked.ok) {
      ctx.audit.log({
        operation: "get_file",
        access: "read",
        owner: input.owner,
        repo: input.repo,
        result: "denied",
        error_code: checked.reason,
      });
      return deniedOutcome(checked.reason);
    }
  }

  const req: RouteRequest = {
    operation: "get_file",
    owner: input.owner,
    repo: input.repo,
    host: input.host,
    credential_profile: input.credential_profile,
    access: "read",
  };
  const route = await ctx.router.route(req);
  const selection = input.credential_profile ? "explicit" : "auto";

  if (!route.allowed || !route.profile) {
    ctx.audit.log({
      operation: "get_file",
      profile: route.profile,
      selection,
      access: "read",
      host: input.host,
      owner: input.owner,
      repo: input.repo,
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

    const officialArgs: Record<string, unknown> = {
      owner: input.owner,
      repo: input.repo,
    };
    if (input.path !== undefined) officialArgs.path = input.path;
    if (input.ref !== undefined) officialArgs.ref = input.ref;
    if (input.sha !== undefined) officialArgs.sha = input.sha;
    if (Array.isArray(input.fields)) officialArgs.fields = input.fields;

    const { result } = await ctx.manager.callToolWithUnauthorizedRetry(
      profile,
      "read",
      OFFICIAL_GET_FILE_CONTENTS,
      officialArgs,
    );
    const errCode = classifyToolError(result);
    const view = ctx.manager.getView(profile, "read");

    if (errCode) {
      ctx.audit.log({
        operation: "get_file",
        profile: profile.name,
        profile_type: profile.type,
        selection,
        access: "read",
        host: profile.host,
        owner: input.owner,
        repo: input.repo,
        subprocess_pid: view?.pid ?? undefined,
        result: "error",
        error_code: errCode,
      });
      return { ok: false, errorCode: errCode, body: {} };
    }

    ctx.audit.log({
      operation: "get_file",
      profile: profile.name,
      profile_type: profile.type,
      selection,
      access: "read",
      host: profile.host,
      owner: input.owner,
      repo: input.repo,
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
      operation: "get_file",
      profile: profile.name,
      profile_type: profile.type,
      selection,
      access: "read",
      host: profile.host,
      owner: input.owner,
      repo: input.repo,
      result: "error",
      error_code: code,
    });
    return { ok: false, errorCode: code, body: {} };
  }
}
