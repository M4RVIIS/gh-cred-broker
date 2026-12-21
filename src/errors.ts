/**
 * 子进程返回结果 → 统一错误码分类（DESIGN 第 10 节）。
 *
 * 官方 MCP 工具在 GitHub 侧失败时以 `isError: true` 回传，content 文本携带 HTTP 状态码 /
 * 错误信息。代理层据此映射为统一错误码；不跨 profile 自动换号重试。
 * 401 仅对 GitHub App / OAuth 在执行编排层做一次刷新 + 重启 + 重试（见 manager）。
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** 从 CallToolResult 提取文本内容（不解析文件全文，仅用于错误码判定）。 */
export function resultErrorText(result: CallToolResult): string {
  const parts: string[] = [];
  for (const item of result.content ?? []) {
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n");
}

/**
 * 分类子进程错误结果；非错误结果返回 null。
 * 识别顺序：先判非快进（常伴随 403），再按 HTTP 状态码，最后限流与兜底。
 */
export function classifyToolError(result: CallToolResult): string | null {
  if (!result.isError) return null;
  const text = resultErrorText(result);

  if (/non[- ]?fast[- ]?forward|non fast forward/i.test(text)) {
    return "non_fast_forward";
  }
  if (/429|rate limit|too many requests|abuse detection/i.test(text)) {
    return "rate_limited";
  }
  if (/\b401\b|unauthorized|bad credentials|authentication required/i.test(text)) {
    return "github_401";
  }
  if (/\b403\b|forbidden|resource not accessible|permission denied/i.test(text)) {
    return "github_403";
  }
  if (/\b404\b|not found|no such repository/i.test(text)) {
    return "github_404";
  }
  if (/\b422\b|unprocessable|validation failed|invalid field/i.test(text)) {
    return "github_422";
  }
  return "subprocess_error";
}
