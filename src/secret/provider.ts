/**
 * SecretProvider：代理读取凭证引用，永不把明文经 MCP 工具返回给 Agent。
 * 引用格式：
 *   env:VAR_NAME          从环境变量读取（MVP 可用实现）
 *   local://<key>         本地 0600 secret store（骨架阶段未落地，返回 credential_unavailable）
 */

export class SecretUnavailableError extends Error {
  readonly code = "credential_unavailable";
  constructor(ref: string) {
    super(`credential unavailable for ref`);
    // 不回显 ref 对应的任何值；ref 标识仅用于内部排查
    this.name = "SecretUnavailableError";
    void ref;
  }
}

export interface SecretProvider {
  get(ref: string): Promise<string>;
  set(ref: string, value: string): Promise<void>;
}

/** 从环境变量解析凭证；local:// scheme 预留，待本地 secret store 落地。 */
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
    if (ref.startsWith("local://")) {
      // TODO: 接入 0600 本地文件 / systemd-creds / KMS；骨架阶段拒绝读取
      throw new SecretUnavailableError(ref);
    }
    throw new SecretUnavailableError(ref);
  }

  async set(_ref: string, _value: string): Promise<void> {
    // MVP 不通过 MCP 工具写凭证；环境变量亦不可由进程内写入持久化
    throw new Error("secret write is not supported in MVP");
  }
}
