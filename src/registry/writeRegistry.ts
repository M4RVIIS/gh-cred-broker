/**
 * 写操作幂等注册表（DESIGN 安全原则 9）。
 *
 * 约束：写工具在超时、断连或被取消后**不得自动重发**；在途写调用需有唯一标识与状态记录。
 * - `in_flight`：已有同一幂等键的写在途，再次调用不重复提交，返回在途记录；
 * - `committed`：已提交，返回上次结果摘要，不重放；
 * - `failed`：上次失败，允许调用方重新决策后再提交。
 *
 * 幂等键优先取 Agent 显式 `idempotency_key`；缺省时按操作与目标内容派生稳定哈希。
 * 只记录结果摘要（sha / branch 等），不保存文件全文；持久化可选（JSONL），进程重启后
 * 不自动恢复在途重试。
 */

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import type { AccessMode } from "../types.js";

export type WriteStatus = "in_flight" | "committed" | "failed";

export interface WriteMeta {
  operation: string;
  profile: string;
  owner?: string;
  repo?: string;
  branch?: string;
  access: AccessMode;
}

export interface WriteRecord {
  key: string;
  status: WriteStatus;
  requestId: string;
  meta: WriteMeta;
  /** 已提交结果摘要（不含文件全文 / 凭证） */
  result?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface BeginOutcome {
  status: WriteStatus;
  record?: WriteRecord;
  /** true = 本次新建在途；false = 复用已有在途 / 已提交记录 */
  fresh: boolean;
}

/** 由操作与目标内容派生稳定幂等键（不含 secret）。 */
export function deriveIdempotencyKey(parts: Record<string, unknown>): string {
  const normalized = Object.entries(parts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("&");
  return createHash("sha256").update(normalized).digest("hex").slice(0, 32);
}

export class WriteRegistry {
  private readonly records = new Map<string, WriteRecord>();
  private readonly persistFile?: string;

  constructor(persistFile?: string) {
    this.persistFile = persistFile ?? process.env.GHBROKER_REGISTRY_FILE;
    this.restore();
  }

  /**
   * 登记一次写调用。
   * - 已 committed → 返回 committed 记录（不重放）；
   * - 在途 → 返回 in_flight 记录（不重复提交）；
   * - 否则新建 in_flight 记录。
   */
  begin(key: string, meta: WriteMeta, requestId: string): BeginOutcome {
    const existing = this.records.get(key);
    if (existing) {
      if (existing.status === "committed" || existing.status === "in_flight") {
        return { status: existing.status, record: existing, fresh: false };
      }
    }
    const now = new Date().toISOString();
    const record: WriteRecord = {
      key,
      status: "in_flight",
      requestId,
      meta,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.records.set(key, record);
    this.persist(record);
    return { status: "in_flight", record, fresh: true };
  }

  /** 标记已提交并保存结果摘要。 */
  commit(key: string, result: Record<string, unknown>): void {
    const record = this.records.get(key);
    if (!record) return;
    record.status = "committed";
    record.result = result;
    record.updatedAt = new Date().toISOString();
    this.persist(record);
  }

  /** 标记失败（允许后续重新决策）。 */
  fail(key: string): void {
    const record = this.records.get(key);
    if (!record) return;
    record.status = "failed";
    record.updatedAt = new Date().toISOString();
    this.persist(record);
  }

  get(key: string): WriteRecord | undefined {
    return this.records.get(key);
  }

  /** 从持久化 JSONL 恢复 committed 去重记录；在途记录不自动恢复为可重试状态。 */
  private restore(): void {
    if (!this.persistFile || !existsSync(this.persistFile)) return;
    let lines: string[];
    try {
      lines = readFileSync(this.persistFile, "utf8").trim().split("\n");
    } catch {
      return;
    }
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line) as WriteRecord;
        if (record.status === "committed") {
          this.records.set(record.key, record);
        }
        // in_flight / failed 不跨进程恢复：重启后由调用方重新决策，不自动重发
      } catch {
        // 跳过损坏行
      }
    }
  }

  private persist(record: WriteRecord): void {
    if (!this.persistFile) return;
    try {
      appendFileSync(this.persistFile, JSON.stringify(record) + "\n", "utf8");
    } catch {
      // 持久化失败不阻断主流程；注册表仍在内存生效
    }
  }
}
