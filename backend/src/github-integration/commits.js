/** Message and author of a commit, for the history page. Null when GitHub does not tell, for example for a private repository. */
export async function describeCommit(fullName, sha) {
  try {
    const res = await fetch(`https://api.github.com/repos/${fullName}/commits/${sha}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'DeployHub' }, signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const { commit } = await res.json();
    return { message: commit.message?.split('\n')[0].slice(0, 200), author: commit.author?.name };
  } catch {
    return null;
  }
}
