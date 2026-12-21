/**
 * 临时凭证探测：从环境变量读取令牌，调 GitHub API /user 核对归属与 scope。
 * 只输出 login / scopes / HTTP 状态，绝不回显令牌本身。
 * 用法：在同一条命令内设置 P1/P2/P3 后 `node scripts/probe-tokens.mjs`
 */
const entries = [
  { name: "M4RVIIS-fine-all", env: "P1" },
  { name: "LorA-dIx-classic", env: "P2" },
  { name: "M4RVIIS-fine-repo", env: "P3" },
];

async function probe(name, token) {
  if (!token) return { name, status: "missing" };
  try {
    const res = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    const scopes = res.headers.get("x-oauth-scopes");
    let login = null;
    if (res.ok) {
      const body = await res.json();
      login = body.login ?? null;
    }
    const summary = {
      name,
      status: res.status,
      login,
      scopes: scopes ? scopes.split(",").map((s) => s.trim()) : [],
    };
    if (res.ok) {
      const reposRes = await fetch(
        "https://api.github.com/user/repos?affiliation=owner&per_page=100",
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
          },
        },
      );
      if (reposRes.ok) {
        const repos = await reposRes.json();
        summary.repos = repos.map((r) => r.full_name);
        // 逐个探测仓库根目录读取权限
        summary.repoRead = {};
        for (const r of summary.repos) {
          const c = await fetch(`https://api.github.com/repos/${r}/contents/`, {
            headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
          });
          summary.repoRead[r] = c.status;
        }
      } else {
        summary.reposStatus = reposRes.status;
      }
    }
    return summary;
  } catch (err) {
    return { name, status: "network_error", message: String(err).slice(0, 120) };
  }
}

const out = [];
for (const e of entries) {
  out.push(await probe(e.name, process.env[e.env]));
}
console.log(JSON.stringify(out, null, 2));
