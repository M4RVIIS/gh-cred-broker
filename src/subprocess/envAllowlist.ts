/**
 * 子进程最小环境白名单（DESIGN 5.1 / 安全原则 5、第 14 节禁止事项）。
 *
 * 子进程只接收：本 profile 注入的令牌与 host + 少量运行时 / 网络 / TLS / 代理白名单变量；
 * 不继承代理进程的其他 secret。构造结果再经黑名单兜底断言，防止白名单疏漏导致 secret 外泄。
 */

/** 允许继承的系统运行时变量（跨平台：Windows / POSIX） */
const SYSTEM_RUNTIME_VARS: string[] = [
  "PATH",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "LANG",
  "LC_ALL",
  "PROCESSOR_ARCHITECTURE",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "WINDIR",
  "PROGRAMFILES",
  "PROGRAMDATA",
];

/** 允许继承的网络 / 代理 / TLS 变量 */
const NETWORK_VARS: string[] = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "REQUESTS_CA_BUNDLE",
];

/** 允许透传的额外变量前缀（部署级非 secret 配置） */
const EXTRA_ALLOWED_PREFIX = "GHBROKER_";

/**
 * 兜底拦截的 secret 类变量名模式。
 * 注入给子进程的本 profile 令牌（GITHUB_PERSONAL_ACCESS_TOKEN）除外。
 */
const SECRET_BLOCKLIST_PATTERNS: RegExp[] = [
  /SECRET/i,
  /PRIVATE[_-]?KEY/i,
  /CLIENT_SECRET/i,
  /PASSWORD/i,
  /PASSWD/i,
  /TOKEN$/i,
];

/** 官方 server 识别的注入变量名（集中在此，避免散落字面量） */
export const CHILD_ENV = {
  token: "GITHUB_PERSONAL_ACCESS_TOKEN",
  host: "GITHUB_HOST",
} as const;

const ALLOWED_ENV_VARS = new Set([...SYSTEM_RUNTIME_VARS, ...NETWORK_VARS]);

export interface BuildChildEnvInput {
  /** 已解析的本 profile 令牌（静态 PAT / 短期安装令牌均可） */
  token: string;
  /** 绑定的 GitHub 实例 host */
  host: string;
  /** 追加的非 secret 变量；仅白名单内或 GHBROKER_ 前缀会被采纳 */
  extra?: Record<string, string | undefined>;
}

/**
 * 构造子进程环境变量。
 * @param input 令牌、host 与可选追加项
 * @param sourceEnv 父进程环境（默认 process.env，便于测试注入）
 */
export function buildChildEnv(
  input: BuildChildEnvInput,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const name of ALLOWED_ENV_VARS) {
    const value = sourceEnv[name];
    if (value !== undefined && value !== "") {
      env[name] = value;
    }
  }

  // 本 profile 注入：只带自己的令牌与 host
  env[CHILD_ENV.token] = input.token;
  env[CHILD_ENV.host] = input.host;

  if (input.extra) {
    for (const [name, value] of Object.entries(input.extra)) {
      if (value === undefined) continue;
      const allowed =
        ALLOWED_ENV_VARS.has(name) || name.startsWith(EXTRA_ALLOWED_PREFIX);
      if (allowed) env[name] = value;
    }
  }

  assertNoSecretLeak(env);
  return env;
}

/**
 * 兜底断言：子进程环境中除本 profile 注入令牌外，不得出现 secret 类变量名。
 * 命中即抛错（默认拒绝），交由管理器按 subprocess_unavailable 处理。
 */
export function assertNoSecretLeak(env: Record<string, string>): void {
  for (const name of Object.keys(env)) {
    if (name === CHILD_ENV.token) continue;
    if (SECRET_BLOCKLIST_PATTERNS.some((re) => re.test(name))) {
      throw new Error(`env allowlist refused secret-ish variable: ${name}`);
    }
  }
}
