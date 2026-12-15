// 职责：构建期拉取源码仓库的 GitHub 星标数，供导航与首页展示。
// 边界：只读 lib/site.ts 的仓库配置；网络失败不阻断构建。
// 不变量：拿不到真实数字就返回 undefined 并隐藏展示，绝不渲染编造或占位的数字。
import { SITE } from "./site";

const formatStars = (stars: number) =>
  stars < 1000 ? String(stars) : `${Math.floor(stars / 1000)}k+`;

// Release builds may pass T4CODE_GITHUB_STARS because Vercel's shared IPs get rate limited.
async function fetchGithubStars(): Promise<string | undefined> {
  const releaseStars = Number(process.env.T4CODE_GITHUB_STARS);
  if (Number.isInteger(releaseStars) && releaseStars > 0) return formatStars(releaseStars);
  const token = process.env.GITHUB_TOKEN;
  try {
    const response = await fetch(`https://api.github.com/repos/${SITE.repository}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (!response.ok) throw new Error(`GitHub API responded ${response.status}`);
    const { stargazers_count: stars } = (await response.json()) as { stargazers_count: number };
    return formatStars(stars);
  } catch (error) {
    console.warn(`Could not fetch GitHub stars for ${SITE.repository}; hiding the count.`, error);
    return undefined;
  }
}

export const MARKETING_STATS = {
  githubStars: await fetchGithubStars(),
} as const;
