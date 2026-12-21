/**
 * `create_repo` 代理工具（DESIGN 6.3 / 6.6）。
 * 前置路由校验通过后，转发官方 `create_repository`；结果映射为统一出参。
 * 权限校验失败绝不转发到执行引擎。
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { BrokerContext, ActionOutcome } from "../context.js";
import { findProfile, deniedOutcome } from "../context.js";
import type { RouteRequest } from "../types.js";
import { SubprocessUnavailableError } from "../subprocess/client.js";
import { classifyToolError } from "../errors.js";
import { deriveIdempotencyKey } from "../registry/writeRegistry.js";

/** 官方执行引擎工具名（映射表 DESIGN 6.6） */
export const OFFICIAL_CREATE_REPOSITORY = "create_repository";

export interface CreateRepoInput {
  name: string;
  owner?: string;
  visibility?: "private" | "public";
  description?: string;
  credential_profile?: string;
  host?: string;
  idempotency_key?: string;
}

export async function runCreateRepo(
  ctx: BrokerContext,
  input: CreateRepoInput,
): Promise<ActionOutcome> {
  const req: RouteRequest = {
    operation: "create_repo",
    owner: input.owner,
    host: input.host,
    credential_profile: input.credential_profile,
    access: "write",
    idempotency_key: input.idempotency_key,
  };
  const route = await ctx.router.route(req);
  const selection = input.credential_profile ? "explicit" : "auto";

  if (!route.allowed || !route.profile) {
    ctx.audit.log({
      operation: "create_repo",
      profile: route.profile,
      selection,
      access: "write",
      host: input.host,
      owner: input.owner,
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
    ctx.audit.log({
      operation: "create_repo",
      profile: route.profile,
      selection,
      access: "write",
      result: "denied",
      error_code: "profile_not_found",
    });
    return deniedOutcome("profile_not_found");
  }

  const idemKey =
    input.idempotency_key ??
    deriveIdempotencyKey({
      operation: "create_repo",
      owner: input.owner ?? "",
      name: input.name,
    });
  const begun = ctx.registry.begin(
    idemKey,
    { operation: "create_repo", profile: profile.name, owner: input.owner, access: "write" },
    crypto.randomUUID(),
  );

  if (begun.status === "in_flight" && !begun.fresh) {
    ctx.audit.log({
      operation: "create_repo",
      profile: profile.name,
      selection,
      access: "write",
      idempotency_key: idemKey,
      write_status: "in_flight",
      result: "denied",
      error_code: "write_in_flight",
    });
    return deniedOutcome("write_in_flight", { idempotency_key: idemKey });
  }
  if (begun.status === "committed" && begun.record?.result) {
    ctx.audit.log({
      operation: "create_repo",
      profile: profile.name,
      selection,
      access: "write",
      idempotency_key: idemKey,
      write_status: "committed",
      result: "success",
    });
    return {
      ok: true,
      body: { ...begun.record.result, profile: profile.name, idempotent_replay: true },
    };
  }

  try {
    await ctx.manager.ensureStarted(profile, "write");

    // 代理入参 → 官方 create_repository 入参
    const officialArgs: Record<string, unknown> = {
      name: input.name,
      private: input.visibility !== "public",
    };
    if (input.owner) officialArgs.organization = input.owner;
    if (input.description) officialArgs.description = input.description;

    const { result, retried } = await ctx.manager.callToolWithUnauthorizedRetry(
      profile,
      "write",
      OFFICIAL_CREATE_REPOSITORY,
      officialArgs,
    );
    const errCode = classifyToolError(result);
    const view = ctx.manager.getView(profile, "write");

    if (errCode) {
      ctx.registry.fail(idemKey);
      ctx.audit.log({
        operation: "create_repo",
        profile: profile.name,
        profile_type: profile.type,
        selection,
        access: "write",
        idempotency_key: idemKey,
        write_status: "failed",
        host: profile.host,
        owner: input.owner,
        subprocess_pid: view?.pid ?? undefined,
        subprocess_restarted: retried || (view?.restartCount ?? 0) > 0,
        result: "error",
        error_code: errCode,
      });
      return { ok: false, errorCode: errCode, body: {} };
    }

    const official = parseOfficialResult(result);

    const body = {
      full_name: composeFullName(input.owner, input.name, official.url),
      html_url: official.url ?? null,
      // 官方 create_repository 出参不含默认分支，此处留空（后备路径可补）
      default_branch: null,
      profile: profile.name,
    };
    ctx.registry.commit(idemKey, body);

    ctx.audit.log({
      operation: "create_repo",
      profile: profile.name,
      profile_type: profile.type,
      selection,
      access: "write",
      idempotency_key: idemKey,
      write_status: "committed",
      host: profile.host,
      owner: input.owner,
      subprocess_pid: view?.pid ?? undefined,
      subprocess_restarted: retried || (view?.restartCount ?? 0) > 0,
      result: "success",
    });
    return { ok: true, body };
  } catch (err) {
    ctx.registry.fail(idemKey);
    const code =
      err instanceof SubprocessUnavailableError
        ? err.code
        : "subprocess_error";
    const view = ctx.manager.getView(profile, "write");
    ctx.audit.log({
      operation: "create_repo",
      profile: profile.name,
      profile_type: profile.type,
      selection,
      access: "write",
      idempotency_key: idemKey,
      write_status: "failed",
      host: profile.host,
      owner: input.owner,
      subprocess_pid: view?.pid ?? undefined,
      result: "error",
      error_code: code,
    });
    return { ok: false, errorCode: code, body: {} };
  }
}

function parseOfficialResult(result: CallToolResult): {
  id?: string;
  url?: string;
} {
  const text =
    result.content?.[0]?.type === "text" ? result.content[0].text : "";
  try {
    return JSON.parse(text) as { id?: string; url?: string };
  } catch {
    return {};
  }
}

function composeFullName(
  owner: string | undefined,
  name: string,
  url: string | undefined,
): string {
  if (owner) return `${owner}/${name}`;
  if (url) {
    const m = /github\.com[/:]([^/]+)\/([^/#]+)/.exec(url);
    if (m) return `${m[1]}/${m[2]}`;
  }
  return name;
}
