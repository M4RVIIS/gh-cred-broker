/**
 * 子进程驻留内存（RSS）采样。
 *
 * 背景：SDK 的 StdioClientTransport 未暴露底层 ChildProcess 句柄，Node 也没有跨平台
 * 原生 RSS 读取 API。本模块按 pid 读取：
 * - POSIX（Linux / WSL / 容器）：`/proc/<pid>/status` 的 `VmRSS`（kB）；
 * - Windows：无可靠原生 pid RSS 来源，返回 null（不采样，硬限额交给容器 / 系统进程限额兜底）。
 *
 * 采样器返回 null 表示「取不到样本」，调用方应跳过本轮比较，不得误判为超限。
 */

import { readFileSync } from "node:fs";

/** 读取指定 pid 的 RSS（kB）；取不到 / 不支持时返回 null。 */
export function sampleRssKb(pid: number): number | null {
  if (process.platform === "win32") return null;
  if (!Number.isFinite(pid) || pid <= 0) return null;
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const line = status.split("\n").find((l) => l.startsWith("VmRSS:"));
    if (!line) return null;
    const match = /VmRSS:\s*(\d+)\s*kB/.exec(line);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

/** 连续超阈值多少次才触发处置，避免瞬时抖动误杀。 */
export const MEMORY_LIMIT_CONSECUTIVE = 3;

/**
 * 判断一次 RSS 样本是否超阈值。
 * @param rssKb 采样值（kB）；null 表示无样本
 * @param limitKb 阈值（kB）
 */
export function overLimit(rssKb: number | null, limitKb: number): boolean {
  if (rssKb === null || limitKb <= 0) return false;
  return rssKb > limitKb;
}
