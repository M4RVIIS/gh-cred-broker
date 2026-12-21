/**
 * PAT 能力边界只读探测（无任何写副作用）。
 * 从环境变量 P1/P2/P3 读取令牌，只调用 GET 端点，输出 login / scope / 可见仓 /
 * 角色权限 / 各只读端点状态码；绝不回显令牌本身。
 * 状态码含义：200 可读；403/404 代表令牌未被授予该资源权限或资源不可见。
 */
const entries = [
  { name: "fine-all", env: "P1" },
  { name: "classic", env: "P2" },
  { name: "fine-repo", env: "P3" },
];

async function get(token, url) {
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
  });
  return res;
}

async function probeRepo(token, full) {
  const probes = {};
  const endpoints = {
    contents: `/repos/${full}/contents/`,
    issues: `/repos/${full}/issues?state=open&per_page=1`,
    pulls: `/repos/${full}/pulls?state=open&per_page=1`,
    workflows: `/repos/${full}/actions/workflows`,
  };
  for (const [key, path] of Object.entries(endpoints)) {
    const r = await get(token, `https://api.github.com${path}`);
    probes[key] = r.status;
  }
  return probes;
}

async function probe(name, token) {
  if (!token) return { name, status: "missing" };
  try {
    const me = await get(token, "https://api.github.com/user");
    const scopes = me.headers.get("x-oauth-scopes");
    if (!me.ok) return { name, status: me.status };
    const login = (await me.json()).login;

    const reposRes = await get(
      token,
      "https://api.github.com/user/repos?affiliation=owner,collaborator&per_page=100",
    );
    const repos = reposRes.ok ? await reposRes.json() : [];
    const repoSummary = [];
    for (const r of repos) {
      const row = {
        full: r.full_name,
        private: r.private,
        perms: r.permissions
          ? { pull: r.permissions.pull, push: r.permissions.push, admin: r.permissions.admin }
          : null,
        probes: await probeRepo(token, r.full_name),
      };
      repoSummary.push(row);
    }
    return {
      name,
      login,
      scopes: scopes ? scopes.split(",").map((s) => s.trim()) : [],
      repo_count: repoSummary.length,
      repos: repoSummary,
    };
  } catch (err) {
    return { name, status: "network_error", message: String(err).slice(0, 120) };
  }
}

const out = [];
for (const e of entries) out.push(await probe(e.name, process.env[e.env]));
console.log(JSON.stringify(out, null, 2));
