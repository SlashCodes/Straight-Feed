// Cloudflare Worker: asks GitHub to rebuild the headlines on a fixed timer.
// GitHub's own schedule often runs late; this keeps refreshes close to every 5 minutes.
// Needs one secret, GITHUB_TOKEN: a fine-grained token with "Actions: Read and write" on the repo below.
export default {
  async scheduled(event, env, ctx) {
    const res = await fetch(`https://api.github.com/repos/${env.REPO}/actions/workflows/publish.yml/dispatches`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.GITHUB_TOKEN}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'reelheadlines-refresh',
      },
      body: JSON.stringify({ ref: 'main' }),
    });
    if (!res.ok) throw new Error(`GitHub refused the rebuild request: ${res.status} ${await res.text()}`);
  },
};
