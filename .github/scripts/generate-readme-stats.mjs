import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const username = process.env.GITHUB_REPOSITORY_OWNER || "insistanan";
const token = process.env.GITHUB_TOKEN;
const outDir = process.env.OUTPUT_DIR || "dist";

if (!token) {
  throw new Error("GITHUB_TOKEN is required");
}

const apiHeaders = {
  Accept: "application/vnd.github+json",
  Authorization: `Bearer ${token}`,
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "profile-readme-static-stats",
};

// 卡片配色：浅色用于默认展示，深色在 prefers-color-scheme: dark 下切换
const themes = {
  light: {
    bg: "#ffffff",
    border: "#d0d7de",
    track: "#eaeef2",
    title: "#0969da",
    label: "#57606a",
    value: "#1a7f37",
  },
  dark: {
    bg: "#1a1b27",
    border: "#2f334d",
    track: "#2f334d",
    title: "#70a5fd",
    label: "#c3c6d1",
    value: "#38bdae",
  },
};

const languageColors = {
  JavaScript: "#f1e05a",
  TypeScript: "#3178c6",
  Python: "#3572A5",
  Java: "#b07219",
  HTML: "#e34c26",
  CSS: "#563d7c",
  SCSS: "#c6538c",
  Vue: "#41b883",
  Go: "#00ADD8",
  Rust: "#dea584",
  "C++": "#f34b7d",
  C: "#555555",
  "C#": "#178600",
  PHP: "#4F5D95",
  Shell: "#89e051",
  PowerShell: "#012456",
  Kotlin: "#A97BFF",
  Swift: "#F05138",
  Ruby: "#701516",
  Dart: "#00B4AB",
  Svelte: "#ff3e00",
  Astro: "#ff5d01",
  Lua: "#000080",
  Zig: "#ec915c",
  Elixir: "#6e4a7e",
  Haskell: "#5e5086",
  Scala: "#c22d40",
  R: "#198CE7",
  Julia: "#a270ba",
  "Jupyter Notebook": "#DA5B0B",
  Dockerfile: "#384d54",
  MDX: "#fcb32c",
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function retryDelay(response, baseDelay, attempt) {
  const retryAfter = Number(response?.headers?.get("retry-after"));

  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(retryAfter * 1000, 30_000);
  }

  return Math.min(baseDelay * 2 ** attempt, 10_000);
}

// 仅对限流、网关错误与网络抖动重试，其余错误直接抛出，避免掩盖真实失败
async function fetchWithRetry(url, init = {}, { retries = 3, baseDelay = 800 } = {}) {
  let lastError;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetch(url, init);
      const retryable =
        response.status === 403 ||
        response.status === 429 ||
        response.status >= 500;

      if (!retryable || attempt === retries) {
        return response;
      }

      await sleep(retryDelay(response, baseDelay, attempt));
    } catch (error) {
      lastError = error;

      if (attempt === retries) {
        throw error;
      }

      await sleep(Math.min(baseDelay * 2 ** attempt, 10_000));
    }
  }

  throw lastError;
}

async function githubJson(url) {
  const endpoint = url.startsWith("https://")
    ? url
    : `https://api.github.com${url}`;
  const response = await fetchWithRetry(endpoint, { headers: apiHeaders });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`${response.status} ${response.statusText}: ${body}`);
  }

  return response.json();
}

async function githubGraphql(query, variables) {
  const response = await fetchWithRetry("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      ...apiHeaders,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables }),
  });

  const payload = await response.json();

  if (!response.ok || payload.errors) {
    throw new Error(JSON.stringify(payload.errors || payload, null, 2));
  }

  return payload.data;
}

async function getAllOwnerRepos(login) {
  const repos = [];

  for (let page = 1; ; page += 1) {
    const batch = await githubJson(
      `/users/${encodeURIComponent(login)}/repos?type=owner&sort=pushed&per_page=100&page=${page}`
    );

    if (batch.length === 0) {
      break;
    }

    repos.push(...batch.filter((repo) => !repo.fork));
  }

  return repos;
}

async function mapLimit(items, limit, task) {
  const results = [];
  let cursor = 0;

  async function worker() {
    for (;;) {
      const index = cursor;
      cursor += 1;

      if (index >= items.length) {
        return;
      }

      results[index] = await task(items[index], index);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker())
  );

  return results;
}

async function getContributionCount(login) {
  const now = new Date();
  const from = new Date(Date.UTC(now.getUTCFullYear(), 0, 1)).toISOString();

  try {
    const data = await githubGraphql(
      `
        query($login: String!, $from: DateTime!, $to: DateTime!) {
          user(login: $login) {
            contributionsCollection(from: $from, to: $to) {
              contributionCalendar {
                totalContributions
              }
            }
          }
        }
      `,
      { login, from, to: now.toISOString() }
    );

    const total =
      data.user?.contributionsCollection?.contributionCalendar?.totalContributions;

    if (typeof total !== "number") {
      console.warn("Contribution calendar returned no total");
      return null;
    }

    return total;
  } catch (error) {
    // 不做 0 兜底：读不到时卡片显示 N/A，避免把失败伪装成真实数据
    console.warn(`Could not read contribution count: ${error.message}`);
    return null;
  }
}

async function collectLanguageTotals(repos) {
  const totals = new Map();

  await mapLimit(repos, 6, async (repo) => {
    const languages = await githubJson(repo.languages_url);

    for (const [name, bytes] of Object.entries(languages)) {
      totals.set(name, (totals.get(name) || 0) + bytes);
    }
  });

  return [...totals.entries()]
    .map(([name, bytes]) => ({
      name,
      bytes,
      color: languageColors[name] || "#8b949e",
    }))
    .sort((a, b) => b.bytes - a.bytes);
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatNumber(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "N/A";
  }

  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1)}M`;
  }

  if (value >= 1_000) {
    return `${(value / 1_000).toFixed(1)}k`;
  }

  return String(value);
}

function renderCard({ theme, title, ariaLabel, body }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg width="495" height="195" viewBox="0 0 495 195" fill="none" xmlns="http://www.w3.org/2000/svg" role="img" aria-labelledby="title desc">
  <title id="title">${escapeXml(ariaLabel)}</title>
  <desc id="desc">Static GitHub profile card generated by GitHub Actions.</desc>
  <style>
    .title { fill: ${theme.title}; font: 600 19px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    .label { fill: ${theme.label}; font: 500 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    .value { fill: ${theme.value}; font: 700 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  </style>
  <rect width="495" height="195" rx="6" fill="${theme.bg}"/>
  <rect x="1" y="1" width="493" height="193" rx="5" stroke="${theme.border}" stroke-width="1"/>
  <text x="24" y="36" class="title">${escapeXml(title)}</text>
  ${body}
</svg>
`;
}

function renderStatsCard({ user, repos, totalStars, totalForks, contributions }, theme) {
  const rows = [
    ["Total Stars Earned", totalStars],
    ["Total Forks", totalForks],
    ["Contributions This Year", contributions],
    ["Public Repos", repos.length],
    ["Followers", user.followers],
  ];

  const body = rows
    .map(([label, value], index) => {
      const y = 69 + index * 24;

      return `<text x="34" y="${y}" class="label">${escapeXml(label)}</text>
  <text x="458" y="${y}" class="value" text-anchor="end">${formatNumber(value)}</text>`;
    })
    .join("\n  ");

  return renderCard({
    theme,
    title: `${username}'s GitHub Stats`,
    ariaLabel: `${username}'s GitHub Stats`,
    body,
  });
}

function renderTopLanguagesCard(languages, theme) {
  const barWidth = 445;
  const totalBytes = languages.reduce((sum, item) => sum + item.bytes, 0);
  const topLanguages = languages.slice(0, 6);
  const otherBytes = languages
    .slice(6)
    .reduce((sum, item) => sum + item.bytes, 0);

  // 超出前 6 名的语言合并为 Other，保证色条总和为 100%
  const segments = [...topLanguages];

  if (otherBytes > 0) {
    segments.push({ name: "Other", bytes: otherBytes, color: "#8b949e" });
  }

  let offset = 0;
  const barSegments = segments
    .map((language) => {
      const width =
        totalBytes === 0
          ? 0
          : Math.max(2, (language.bytes / totalBytes) * barWidth);
      const segment = `<rect x="${(25 + offset).toFixed(
        2
      )}" y="58" width="${width.toFixed(2)}" height="10" fill="${language.color}"/>`;
      offset += width;
      return segment;
    })
    .join("");

  const languageRows =
    topLanguages.length === 0
      ? `<text x="25" y="95" class="label">No language data yet</text>`
      : topLanguages
          .map((language, index) => {
            const percent =
              totalBytes === 0 ? 0 : (language.bytes / totalBytes) * 100;
            const colX = index % 2 === 0 ? 25 : 260;
            const y = 95 + Math.floor(index / 2) * 32;

            return `<circle cx="${colX + 6}" cy="${y - 5}" r="6" fill="${language.color}"/>
  <text x="${colX + 20}" y="${y}" class="label">${escapeXml(language.name)}</text>
  <text x="${colX + 205}" y="${y}" class="value" text-anchor="end">${percent.toFixed(1)}%</text>`;
          })
          .join("\n  ");

  const body = `<rect x="25" y="58" width="${barWidth}" height="10" rx="5" fill="${theme.track}"/>
  <clipPath id="barClip"><rect x="25" y="58" width="${barWidth}" height="10" rx="5"/></clipPath>
  <g clip-path="url(#barClip)">${barSegments}</g>
  ${languageRows}`;

  return renderCard({
    theme,
    title: "Top Languages",
    ariaLabel: `${username} Top Languages`,
    body,
  });
}

const user = await githubJson(`/users/${encodeURIComponent(username)}`);
const repos = await getAllOwnerRepos(username);
const contributions = await getContributionCount(username);
const totalStars = repos.reduce((sum, repo) => sum + repo.stargazers_count, 0);
const totalForks = repos.reduce((sum, repo) => sum + repo.forks_count, 0);
const languages = await collectLanguageTotals(repos);

await mkdir(outDir, { recursive: true });

const outputs = {
  "github-stats.svg": renderStatsCard(
    { user, repos, totalStars, totalForks, contributions },
    themes.light
  ),
  "github-stats-dark.svg": renderStatsCard(
    { user, repos, totalStars, totalForks, contributions },
    themes.dark
  ),
  "top-langs.svg": renderTopLanguagesCard(languages, themes.light),
  "top-langs-dark.svg": renderTopLanguagesCard(languages, themes.dark),
};

for (const [file, svg] of Object.entries(outputs)) {
  await writeFile(path.join(outDir, file), svg);
}

console.log(
  `Generated ${Object.keys(outputs).length} static cards for ${username} (${repos.length} repos, ${languages.length} languages)`
);
