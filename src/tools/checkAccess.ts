import type { RouteRequest, RouteResult } from "../types.js";
import type { Router } from "../routing/router.js";

/**
 * 前置权限校验：只做路由与权限判断，不转发到任何执行引擎。
 */
export function checkAccess(router: Router, req: RouteRequest): RouteResult {
  return router.route(req);
}
