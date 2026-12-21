/**
 * SecretProvider：代理读取凭证引用，永不把明文经 MCP 工具返回给 Agent。
 * 引用格式：
 *   env:VAR_NAME          从环境变量读取（MVP 可用实现）
 *   local://<key>         本地 0600 文件 secret store（本模块落地）
 *
 * 安全边界：
 * - 凭证明文只存在于代理内存与子进程环境之间，绝不经工具结果 / 日志回显；
 * - 本地文件存放目录不可在仓库内；POSIX 下目录 0700、文件 0600；
 * - 读取 / 写入失败统一抛 SecretUnavailableError（credential_unavailable），不回显值。
 */

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export class SecretUnavailableError extends Error {
  readonly code = "credential_unavailable";
  constructor(ref: string) {
    super("credential unavailable for ref");
    this.name = "SecretUnavailableError";
    // 不回显 ref 对应的任何值；ref 标识仅用于内部排查
    void ref;
  }
}

export interface SecretProvider {
  get(ref: string): Promise<string>;
  set(ref: string, value: string): Promise<void>;
}

/** 从环境变量解析凭证；env: 的 set 不支持进程内持久化。 */
export class EnvSecretProvider implements SecretProvider {
  async get(ref: string): Promise<string> {
    if (ref.startsWith("env:")) {
      const name = ref.slice("env:".length);
      const value = process.env[name];
      if (value === undefined || value === "") {
        throw new SecretUnavailableError(ref);
      }
      return value;
    }
    throw new SecretUnavailableError(ref);
  }

  async set(_ref: string, _value: string): Promise<void> {
    // 环境变量不可由进程内写入持久化；env: 凭证应通过部署环境注入
    throw new Error("secret write is not supported for env: refs");
  }
}

/**
 * 本地 0600 文件 secret store。
 * `local://<key>` 映射到 `<dir>/<encoded-key>`；key 经编码避免路径穿越。
 */
export class LocalFileSecretProvider implements SecretProvider {
  private readonly dir: string;

  constructor(dir?: string) {
    this.dir =
      dir ??
      process.env.GHBROKER_SECRET_DIR ??
      join(homedir(), ".gh-cred-broker", "secrets");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  async get(ref: string): Promise<string> {
    const file = this.resolveFile(ref);
    let value: string;
    try {
      value = readFileSync(file, "utf8").trim();
    } catch {
      throw new SecretUnavailableError(ref);
    }
    if (value === "") throw new SecretUnavailableError(ref);
    return value;
  }

  async set(ref: string, value: string): Promise<void> {
    if (value === "") {
      throw new SecretUnavailableError(ref);
    }
    const file = this.resolveFile(ref);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, value, { mode: 0o600, encoding: "utf8" });
    // POSIX 下显式收紧权限；Windows 上 chmod 为尽力而为，ACL 需由部署层约束
    try {
      chmodSync(file, 0o600);
    } catch {
      // 非 POSIX 文件系统忽略
    }
  }

  /** 解析 local:// 后的 key 到安全文件路径；拒绝路径穿越。 */
  private resolveFile(ref: string): string {
    const key = ref.slice("local://".length);
    if (key === "" || key.includes("..") || key.includes("\\")) {
      throw new SecretUnavailableError(ref);
    }
    const encoded = encodeURIComponent(key);
    const file = join(this.dir, encoded);
    // 兜底：解析后必须仍在 store 目录内
    if (resolve(this.dir) !== resolve(file, "..")) {
      throw new SecretUnavailableError(ref);
    }
    return file;
  }
}

/**
 * 按引用 scheme 分发到具体实现：
 * - `env:`    → EnvSecretProvider
 * - `local://` → LocalFileSecretProvider
 */
export class CompositeSecretProvider implements SecretProvider {
  constructor(
    private readonly env: EnvSecretProvider = new EnvSecretProvider(),
    private readonly local: LocalFileSecretProvider = new LocalFileSecretProvider(),
  ) {}

  async get(ref: string): Promise<string> {
    if (ref.startsWith("local://")) return this.local.get(ref);
    return this.env.get(ref);
  }

  async set(ref: string, value: string): Promise<void> {
    if (ref.startsWith("local://")) return this.local.set(ref, value);
    return this.env.set(ref, value);
  }
}
