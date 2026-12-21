import type { AccessMode } from "./types.js";

export interface PermissionRequirement {
  capabilities: string[];
  scopes: string[];
}

/**
 * operation → 最小权限映射（DESIGN 4.4）。
 * capabilities 面向 Fine-grained / App / OAuth；scopes 面向 Classic PAT。
 */
export const OPERATION_PERMISSIONS: Record<string, PermissionRequirement> = {
  create_repo: {
    capabilities: ["repository_creation:write"],
    scopes: ["repo"],
  },
  git_push: {
    capabilities: ["contents:write"],
    scopes: ["repo"],
  },
  modify_repo_settings: {
    capabilities: ["administration:write"],
    scopes: ["repo"],
  },
  // 只读操作（DESIGN 6.6 读类映射）：读仓库元数据 / 文件内容
  search_repos: {
    capabilities: ["contents:read"],
    scopes: ["repo"],
  },
  get_file: {
    capabilities: ["contents:read"],
    scopes: ["repo"],
  },
};

/** operation → 访问模式（读 / 写） */
const READ_OPERATIONS = new Set(["search_repos", "get_file"]);

export function accessModeOf(operation: string): AccessMode {
  return READ_OPERATIONS.has(operation) ? "read" : "write";
}

export function isWriteOperation(operation: string): boolean {
  return !READ_OPERATIONS.has(operation);
}

/** 追加 workflows 写入所需的能力 / scope */
const WORKFLOW_EXTRA: PermissionRequirement = {
  capabilities: ["workflows:write"],
  scopes: ["workflow"],
};

export interface ResolvePermissionOptions {
  /** git_push 是否涉及 .github/workflows/ 路径 */
  hasWorkflow?: boolean;
}

/** 解析某操作所需的能力与 scope；未知操作返回空（由路由层判为不允许） */
export function resolveRequirement(
  operation: string,
  opts: ResolvePermissionOptions = {},
): PermissionRequirement {
  const base = OPERATION_PERMISSIONS[operation];
  if (!base) {
    return { capabilities: [], scopes: [] };
  }
  if (operation === "git_push" && opts.hasWorkflow) {
    return {
      capabilities: [...base.capabilities, ...WORKFLOW_EXTRA.capabilities],
      scopes: [...base.scopes, ...WORKFLOW_EXTRA.scopes],
    };
  }
  return base;
}
