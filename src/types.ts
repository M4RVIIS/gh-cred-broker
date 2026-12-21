/**
 * 凭证 profile 与路由相关类型定义。
 * 配置中只允许出现 secret_ref / *_ref 引用，不得出现明文 secret。
 */

export type ProfileType = "pat" | "pat_classic" | "github_app" | "oauth";

export interface ProfileConfig {
  /** 唯一名称，路由显式指定时使用 */
  name: string;
  type: ProfileType;
  /** 绑定的 GitHub 实例：https://github.com / GHES / ghe.com */
  host: string;

  /** 单令牌引用（读写共用）；与 read/write_token_ref 二选一或组合 */
  secret_ref?: string;
  read_token_ref?: string;
  write_token_ref?: string;

  /** 路由优先级，降序；并列时视为歧义 */
  priority: number;

  allowed_owners: string[];
  allowed_repos: string[];

  /** Fine-grained / App / OAuth 能力白名单（代理侧声明，GitHub 二次校验） */
  capabilities?: string[];
  /** Classic PAT scope 列表 */
  scopes?: string[];

  /** 必须显式指定，不参与自动选号 */
  requires_explicit: boolean;
  /** 是否允许被自动选中（Classic 默认 false） */
  auto_selectable: boolean;
  /** 是否允许高风险管理操作（MVP 不暴露） */
  allow_admin_ops?: boolean;

  /** GitHub App 字段 */
  app_id?: number;
  private_key_ref?: string;
  installations?: Record<string, number>;

  /** OAuth App 字段 */
  client_id?: string;
  client_secret_ref?: string;
  access_token_ref?: string;
  refresh_token_ref?: string;

  /** 过期时间（RFC3339），缺省视为不过期 */
  expires_at?: string;
}

export interface BrokerConfig {
  profiles: ProfileConfig[];
  routing: {
    default: "deny";
  };
}

/** 支持的操作类型 */
export type Operation = "create_repo" | "git_push" | "modify_repo_settings";

export interface RouteRequest {
  operation: string;
  owner?: string;
  repo?: string;
  host?: string;
  /** 显式指定的 profile 名称 */
  credential_profile?: string;
}

export interface RouteResult {
  allowed: boolean;
  /** 选中的 profile 名称；拒绝时缺省 */
  profile?: string;
  required_capabilities: string[];
  required_scopes: string[];
  /** 拒绝原因错误码，见 DESIGN 第 10 节 */
  reason?: string;
}

/** 审计记录字段（DESIGN 第 9 节） */
export interface AuditEntry {
  ts: string;
  request_id: string;
  operation: string;
  profile?: string;
  profile_type?: ProfileType;
  selection?: "explicit" | "auto";
  host?: string;
  owner?: string;
  repo?: string;
  /** Classic 本次有效 scope 集合（双轨交集结果）；非 Classic 可缺省 */
  scope_set?: string[];
  subprocess_pid?: number;
  subprocess_restarted?: boolean;
  result: "success" | "denied" | "error";
  error_code?: string | null;
}
