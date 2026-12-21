// 阶段 7 冒烟：错误码分类、路径校验补强、审计落盘不落 secret。
// 依赖编译产物 dist/，先 `npm run build`：node tests/errors-smoke.mjs
import { join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { classifyToolError } from "../dist/errors.js";
import { validateRepoPath, validateFiles } from "../dist/validation/paths.js";
import { AuditLogger } from "../dist/audit.js";
import { loadConfig } from "../dist/config.js";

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

  // ---- config 校验：GitHub App 必填 app_id / private_key_ref ----
  const baseApp = {
    name: "org-app",
    type: "github_app",
    host: "https://github.com",
    app_id: 12345,
    private_key_ref: "local://app-pk",
    installations: { "my-org": 67890 },
    priority: 20,
    allowed_owners: ["my-org"],
    capabilities: ["contents:write"],
    requires_explicit: false,
    auto_selectable: true,
  };
  const goodApp = join(tmpdir(), `ghbroker-app-good-${process.pid}.json`);
  writeFileSync(goodApp, JSON.stringify({ profiles: [baseApp], routing: { default: "deny" } }));
  const goodCfg = loadConfig(goodApp);
  assert("app config loads", goodCfg.profiles[0].app_id === 12345, String(goodCfg.profiles[0].app_id));
  rmSync(goodApp);

  const missingPk = join(tmpdir(), `ghbroker-app-nopk-${process.pid}.json`);
  writeFileSync(missingPk, JSON.stringify({ profiles: [{ ...baseApp, private_key_ref: undefined }], routing: { default: "deny" } }));
  let pkErr;
  try { loadConfig(missingPk); } catch (e) { pkErr = e; }
  assert("app missing private_key_ref rejected", pkErr instanceof Error && /private_key_ref/.test(pkErr.message), pkErr?.message);
  rmSync(missingPk);

  const missingId = join(tmpdir(), `ghbroker-app-noid-${process.pid}.json`);
  writeFileSync(missingId, JSON.stringify({ profiles: [{ ...baseApp, app_id: undefined }], routing: { default: "deny" } }));
  let idErr;
  try { loadConfig(missingId); } catch (e) { idErr = e; }
  assert("app missing app_id rejected", idErr instanceof Error && /app_id/.test(idErr.message), idErr?.message);
  rmSync(missingId);

  console.log(failures === 0 ? "\nERRORS/PATHS/AUDIT ALL PASS" : `\n${failures} FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main();
