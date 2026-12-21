/**
 * 仓库内文件路径校验（对齐官方 push_files 的 validateRelativePath，DESIGN 6.4）。
 * 拒绝：空路径、绝对路径、反斜杠分隔、`..` 父目录穿越、clean 后指向目录本身、NUL/控制字符。
 */

import { posix } from "node:path";

export type PathValidation =
  | { ok: true; clean: string }
  | { ok: false; reason: "invalid_path" };

const WORKFLOW_PREFIX = ".github/workflows/";
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

export function validateRepoPath(input: unknown): PathValidation {
  if (typeof input !== "string") {
    return { ok: false, reason: "invalid_path" };
  }
  // 拒绝 NUL / 控制字符（上游未显式拦截，代理层防御）
  if (CONTROL_CHAR_RE.test(input)) {
    return { ok: false, reason: "invalid_path" };
  }
  const p = input.trim().replace(/^\/+/, "");
  if (p === "") return { ok: false, reason: "invalid_path" };
  if (p.includes("\\")) return { ok: false, reason: "invalid_path" };
  if (posix.isAbsolute(p)) return { ok: false, reason: "invalid_path" };

  const segments = p.split("/");
  if (segments.includes("..")) return { ok: false, reason: "invalid_path" };

  const cleaned = posix.normalize(p);
  if (cleaned === ".") return { ok: false, reason: "invalid_path" };
  return { ok: true, clean: cleaned };
}

/** 是否命中 .github/workflows/ 下的文件 */
export function isWorkflowPath(cleaned: string): boolean {
  return (
    cleaned.startsWith(WORKFLOW_PREFIX) && cleaned.length > WORKFLOW_PREFIX.length
  );
}

/** 批量校验文件列表；返回首个非法路径原因，或清洗后的路径 */
export function validateFiles(
  files: Array<{ path: unknown; content?: unknown }> | undefined,
):
  | { ok: true; cleaned: Array<{ path: string; content: string }>; hasWorkflow: boolean }
  | { ok: false; reason: "invalid_path" } {
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: false, reason: "invalid_path" };
  }

  const cleaned: Array<{ path: string; content: string }> = [];
  let hasWorkflow = false;

  for (const file of files) {
    const result = validateRepoPath(file.path);
    if (!result.ok) return { ok: false, reason: "invalid_path" };
    if (typeof file.content !== "string") {
      return { ok: false, reason: "invalid_path" };
    }
    if (isWorkflowPath(result.clean)) hasWorkflow = true;
    cleaned.push({ path: result.clean, content: file.content });
  }

  return { ok: true, cleaned, hasWorkflow };
}
