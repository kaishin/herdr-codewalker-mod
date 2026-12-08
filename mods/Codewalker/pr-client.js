import { PR_FIELDS, slimPR, githubMarkdown, normalizePRComments, prLocation, prProblem } from "./pr-model.js";
import { worktreeRoot } from "./git-worktree.js";

// Emit one compact JSON object per line across all pages. Do not send large
// diff hunks or entire GitHub user objects across Herdr's process bridge.
const COMMENT_FIELDS = 'id, author:.user.login, body:(.body // "" | .[:12001]), url:.html_url, createdAt:(.submitted_at // .created_at)';
const INLINE_FIELDS = 'path, line, side, start_line, original_line, original_start_line, in_reply_to_id, subject_type';

// Read-only GitHub access, on the checkout's machine. Never checks out or fetches.
export class PullRequestClient {
  constructor(execute, where) { this.execute = execute; this.where = { ...where }; }

  async command(program, args) {
    let result;
    try { result = await this.execute(program, args, this.where); }
    catch (error) { throw new Error(`${program} could not finish: ${error.message || error}`); }
    if (result.code !== 0) throw new Error(result.stderr || result.stdout || `${program} exited ${result.code}`);
    return result.stdout;
  }

  async branch() {
    // Detached HEAD has no current branch and therefore no current PR.
    const result = await this.execute("git", ["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"], this.where);
    if (result.code === 1) return null;
    if (result.code !== 0) throw new Error(result.stderr || "Cannot read the current branch.");
    return result.stdout.trim();
  }

  // A merged or closed PR's head is fixed, but its branch can get more commits.
  // headMoved: the checkout's HEAD is not that head. Open PRs are not checked.
  async withHead(result) {
    if (!result.pr || result.pr.state === "OPEN") return result;
    const head = await this.execute("git", ["--no-optional-locks", "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], this.where);
    const moved = head.code !== 0 || head.stdout.trim() !== result.pr.headRefOid;
    return moved === result.pr.headMoved ? result : { ...result, pr: { ...result.pr, headMoved: moved } };
  }

  async comments(url) {
    const target = prLocation(url);
    if (!target) throw new Error("GitHub did not return a valid pull request address.");
    const { host, owner, name, number } = target;
    const list = async (endpoint, extra = "") => {
      const output = await this.command("gh", ["api", `repos/${owner}/${name}/${endpoint}?per_page=100`, "--hostname", host,
        "--method", "GET", "--paginate", "--jq", `.[] | {${COMMENT_FIELDS}${extra}} | @json`]);
      return output.split("\n").filter(Boolean).map(line => JSON.parse(line));
    };
    const [conversation, reviews, inline] = await Promise.all([
      list(`issues/${number}/comments`), list(`pulls/${number}/reviews`, ", state"), list(`pulls/${number}/comments`, `, ${INLINE_FIELDS}`),
    ]);
    return normalizePRComments(conversation, reviews, inline);
  }

  async current(previous, refresh = false, stage = () => {}) {
    // symbolic-ref also succeeds in a bare repo, including one with no commits.
    stage("Checking the Git worktree");
    await worktreeRoot(this.execute, this.where);
    stage("Reading the current branch");
    const branch = await this.branch();
    if (!branch) return { branch, pr: null };
    // Check the branch on watch/timer events; network reads only on entry,
    // explicit Refresh, or a branch change. A missing PR is cached as well.
    if (!refresh && previous?.branch === branch) return this.withHead(previous);
    let remotes;
    try {
      stage("Reading Git remotes");
      remotes = (await this.command("git", ["--no-optional-locks", "remote"])).trim().split("\n").filter(Boolean);
      if (!remotes.length) return { branch, pr: null, reason: "no-remote" };
      let pr = null;
      try {
        // No argument: gh uses the current branch and its tracking remote.
        stage("Waiting for GitHub CLI (gh pr view)");
        pr = JSON.parse(await this.command("gh", ["pr", "view", "--json", `${PR_FIELDS},state,body,mergeable,mergeStateStatus,additions,deletions,changedFiles`]));
      } catch (error) {
        if (!/no pull requests? (?:found|associated)|no pull request for branch/i.test(error.message)) throw error;
      }
      stage("Verifying the branch after the GitHub lookup");
      if (await this.branch() !== branch) throw new Error("The branch changed while reading its pull request. Refresh to try again.");
      // gh prefers the branch's open PR, else its latest merged or closed one.
      if (!pr) return { branch, pr: null };
      if (!prLocation(pr.url) || ![pr.baseRefOid, pr.headRefOid].every(oid => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid || ""))) throw new Error("GitHub did not return a PR address and full base/head commit IDs.");
      const body = githubMarkdown(pr.body);
      return await this.withHead({ branch, pr: { ...slimPR(pr), body: body.slice(0, 12000), bodyTruncated: body.length > 12000,
        checksList: (pr.statusCheckRollup || []).map(c => ({ name: c.name || c.context || "Check", state: c.conclusion || c.state || c.status || "UNKNOWN", url: c.detailsUrl || c.targetUrl })) } });
    } catch (error) {
      error.problem = remotes ? prProblem(error.message, remotes, this.where.on) : { title: "Could not read this checkout", detail: error.message };
      throw error;
    }
  }
}
