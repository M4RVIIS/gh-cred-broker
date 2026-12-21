import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import type { AuditEntry } from "./types.js";

/**
 * JSONL 审计日志（DESIGN 第 9 节）。
 * 禁止记录 Token / 私钥 / client secret / Authorization 头 / 文件全文 / 子进程环境变量。
 */
export class AuditLogger {
  private readonly file?: string;

  constructor(file?: string) {
    this.file = file ?? process.env.GHBROKER_AUDIT_FILE;
  }

  log(
    entry: Omit<AuditEntry, "ts" | "request_id"> &
      Partial<Pick<AuditEntry, "ts" | "request_id">>,
  ): void {
    const record: AuditEntry = {
      ts: entry.ts ?? new Date().toISOString(),
      request_id: entry.request_id ?? randomUUID(),
      ...entry,
    };

    const line = JSON.stringify(record);
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true });
      appendFileSync(this.file, line + "\n", "utf8");
    }
  }
}
