/**
 * `git_push` 代理工具（DESIGN 6.4 / 6.6）。
 * 主路径：路径校验 → 路由前置权限校验 → 转发官方 `push_files`。
 * 任一前置失败都不转发；不 force push，非 fast-forward 由执行引擎/API 返回错误。
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { BrokerContext, ActionOutcome } from "../context.js";
import { findProfile, deniedOutcome } from "../context.js";
import type { RouteRequest } from "../types.js";
import { SubprocessUnavailableError } from "../subprocess/client.js";
import { validateFiles } from "../validation/paths.js";
import { classifyToolError } from "../errors.js";
import { deriveIdempotencyKey } from "../registry/writeRegistry.js";

/** 官方执行引擎工具名（映射表 DESIGN 6.6） */
export const OFFICIAL_PUSH_FILES = "push_files";

export interface GitPushInput {
  owner: string;
  repo: string;
  branch: string;
  message: string;
  files: Array<{ path: string; content: string; encoding?: string }>;
  credential_profile?: string;
  host?: string;
  idempotency_key?: string;
}

export async function runGitPush(
  ctx: BrokerContext,
  input: GitPushInput,
): Promise<ActionOutcome> {
  // 1. 本地文件路径校验（绝对路径 / .. / 空路径 / 反斜杠 一律拒绝）
  const validated = validateFiles(input.files);
  if (!validated.ok) {
    ctx.audit.log({
      operation: "git_push",
      access: "write",
      selection: input.credential_profile ? "explicit" : "auto",
      host: input.host,
      owner: input.owner,
      repo: input.repo,
      result: "denied",
      error_code: validated.reason,
    });
    return deniedOutcome(validated.reason);
  }

  // 2. 路由 + 前置权限校验（workflows 路径追加 workflows:write / workflow scope）
  const req: RouteRequest = {
    operation: "git_push",
    owner: input.owner,
    repo: input.repo,
    host: input.host,
    credential_profile: input.credential_profile,
    access: "write",
    idempotency_key: input.idempotency_key,
  };
  const route = await ctx.router.route(req, { hasWorkflow: validated.hasWorkflow });
  const selection = input.credential_profile ? "explicit" : "auto";

  if (!route.allowed || !route.profile) {
    ctx.audit.log({
      operation: "git_push",
      profile: route.profile,
      selection,
      access: "write",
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
    ctx.audit.log({
      operation: "git_push",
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
      operation: "git_push",
      owner: input.owner,
      repo: input.repo,
      branch: input.branch,
      message: input.message,
      files: validated.cleaned.map((f) => `${f.path}:${f.content}`),
    });
  const begun = ctx.registry.begin(
    idemKey,
    {
      operation: "git_push",
      profile: profile.name,
      owner: input.owner,
      repo: input.repo,
      branch: input.branch,
      access: "write",
    },
    crypto.randomUUID(),
  );

  if (begun.status === "in_flight" && !begun.fresh) {
    ctx.audit.log({
      operation: "git_push",
      profile: profile.name,
      selection,
      access: "write",
      idempotency_key: idemKey,
      write_status: "in_flight",
      owner: input.owner,
      repo: input.repo,
      result: "denied",
      error_code: "write_in_flight",
    });
    return deniedOutcome("write_in_flight", { idempotency_key: idemKey });
  }
  if (begun.status === "committed" && begun.record?.result) {
    ctx.audit.log({
      operation: "git_push",
      profile: profile.name,
      selection,
      access: "write",
      idempotency_key: idemKey,
      write_status: "committed",
      owner: input.owner,
      repo: input.repo,
      result: "success",
    });
    return {
      ok: true,
      body: { ...begun.record.result, profile: profile.name, idempotent_replay: true },
    };
  }

  try {
    await ctx.manager.ensureStarted(profile, "write");

    // 代理入参 → 官方 push_files 入参（encoding 不转发；官方仅 path+content）
    const officialArgs: Record<string, unknown> = {
      owner: input.owner,
      repo: input.repo,
      branch: input.branch,
      message: input.message,
      files: validated.cleaned.map((f) => ({ path: f.path, content: f.content })),
    };

    const { result, retried } = await ctx.manager.callToolWithUnauthorizedRetry(
      profile,
      "write",
      OFFICIAL_PUSH_FILES,
      officialArgs,
    );
    const errCode = classifyToolError(result);
    const view = ctx.manager.getView(profile, "write");

    if (errCode) {
      ctx.registry.fail(idemKey);
      ctx.audit.log({
        operation: "git_push",
        profile: profile.name,
        profile_type: profile.type,
        selection,
        access: "write",
        idempotency_key: idemKey,
        write_status: "failed",
        host: profile.host,
        owner: input.owner,
        repo: input.repo,
        subprocess_pid: view?.pid ?? undefined,
        subprocess_restarted: retried || (view?.restartCount ?? 0) > 0,
        result: "error",
        error_code: errCode,
      });
      return { ok: false, errorCode: errCode, body: {} };
    }

    const official = parseOfficialResult(result);

    const body = {
      commit_sha: official.object?.sha ?? null,
      branch: stripRefHeads(official.ref) ?? input.branch,
      pushed: true,
      profile: profile.name,
    };
    ctx.registry.commit(idemKey, body);

    ctx.audit.log({
      operation: "git_push",
      profile: profile.name,
      profile_type: profile.type,
      selection,
      access: "write",
      idempotency_key: idemKey,
      write_status: "committed",
      host: profile.host,
      owner: input.owner,
      repo: input.repo,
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
      operation: "git_push",
      profile: profile.name,
      profile_type: profile.type,
      selection,
      access: "write",
      idempotency_key: idemKey,
      write_status: "failed",
      host: profile.host,
      owner: input.owner,
      repo: input.repo,
      subprocess_pid: view?.pid ?? undefined,
      result: "error",
      error_code: code,
    });
    return { ok: false, errorCode: code, body: {} };
  }
}

function parseOfficialResult(result: CallToolResult): {
  ref?: string;
  object?: { sha?: string; type?: string };
} {
  const text =
    result.content?.[0]?.type === "text" ? result.content[0].text : "";
  try {
    return JSON.parse(text) as {
      ref?: string;
      object?: { sha?: string; type?: string };
    };
  } catch {
    return {};
  }
}

function stripRefHeads(ref: string | undefined): string | undefined {
  if (!ref) return undefined;
  return ref.replace(/^refs\/heads\//, "");
}
