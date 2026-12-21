// 阶段 7 冒烟：错误码分类、路径校验补强、审计落盘不落 secret。
// 依赖编译产物 dist/，先 `npm run build`：node tests/errors-smoke.mjs
import { join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { classifyToolError } from "../dist/errors.js";
import { validateRepoPath, validateFiles } from "../dist/validation/paths.js";
import { AuditLogger } from "../dist/audit.js";

let failures = 0;
function assert(name, cond, detail) {
  if (cond) console.log(`PASS  ${name}`);
  else {
    failures++;
    console.log(`FAIL  ${name} :: ${detail ?? ""}`);
  }
}

function errResult(text) {
  return { isError: true, content: [{ type: "text", text }] };
}

function main() {
  // ---- 错误码分类 ----
  assert("401 → github_401", classifyToolError(errResult("401 Unauthorized: Bad credentials")) === "github_401");
  assert("403 → github_403", classifyToolError(errResult("403 Forbidden: resource not accessible")) === "github_403");
  assert("404 → github_404", classifyToolError(errResult("404 Not Found: no such repository")) === "github_404");
  assert("422 → github_422", classifyToolError(errResult("422 Unprocessable Entity: validation failed")) === "github_422");
  assert("429 → rate_limited", classifyToolError(errResult("429 Too Many Requests: rate limit exceeded")) === "rate_limited");
  assert("non-fast-forward → non_fast_forward", classifyToolError(errResult("non-fast-forward: push rejected")) === "non_fast_forward");
  assert("unknown error → subprocess_error", classifyToolError(errResult("something broke")) === "subprocess_error");
  assert("success result → null", classifyToolError({ isError: false, content: [] }) === null);

  // ---- 路径校验 ----
  assert("plain file ok", validateRepoPath("README.md").ok === true);
  assert("traversal .. rejected", validateRepoPath("../secret").reason === "invalid_path");
  assert("middle .. rejected", validateRepoPath("a/../b").reason === "invalid_path");
  assert("backslash rejected", validateRepoPath("a\\b").reason === "invalid_path");
  assert("empty rejected", validateRepoPath("").reason === "invalid_path");
  assert("control char rejected", validateRepoPath("a\u0000b").reason === "invalid_path");
  assert("NUL in name rejected", validateRepoPath("file\u007f.txt").reason === "invalid_path");

  const files = validateFiles([{ path: "ok/README.md", content: "x" }]);
  assert("files cleaned", files.ok === true && files.cleaned[0].path === "ok/README.md", JSON.stringify(files));

  // ---- 审计落盘：字段齐全且不含 secret 值 ----
  const auditFile = join(tmpdir(), `ghbroker-audit-${process.pid}.jsonl`);
  if (existsSync(auditFile)) rmSync(auditFile);
  const audit = new AuditLogger(auditFile);
  audit.log({
    operation: "git_push",
    profile: "personal-pat",
    profile_type: "pat",
    selection: "explicit",
    host: "https://github.com",
    owner: "M4RVIIS",
    repo: "demo",
    subprocess_pid: 12345,
    subprocess_restarted: false,
    result: "success",
    error_code: null,
  });
  const line = readFileSync(auditFile, "utf8").trim();
  const record = JSON.parse(line);
  assert("audit selection recorded", record.selection === "explicit", record.selection);
  assert("audit host recorded", record.host === "https://github.com", record.host);
  assert("audit pid recorded", record.subprocess_pid === 12345, String(record.subprocess_pid));
  assert("audit restarted recorded", record.subprocess_restarted === false, String(record.subprocess_restarted));
  assert("audit has no token field", !("token" in record) && !("access_token" in record), Object.keys(record).join(","));
  rmSync(auditFile);

  console.log(failures === 0 ? "\nERRORS/PATHS/AUDIT ALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
