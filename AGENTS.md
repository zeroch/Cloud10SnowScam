# Cloud10 agent instructions

## Opening a pull request

1. Start from the current `main` and push changes to a same-repository `codex/<topic>` branch. Give the commit that first goes up a clear subject and a body explaining the change and its verification. The workflow uses them as the initial PR title and description.
2. Let **Open AI pull request** open the PR into `main` as `github-actions[bot]` and request `@zeroch`. For a branch that predates the workflow, run it from **Actions → Open AI pull request → Run workflow**, select `main`, and enter the full `codex/...` branch name.
3. Verify the PR author is `github-actions[bot]` and the requested reviewer is `@zeroch`. Push follow-up commits to the same branch. **Cloud10 CI** runs on each `codex/` push. Check the result for the latest commit under **Checks**. GitHub can also list a separate PR-event run awaiting approval.
4. **Enable PR auto-merge** enrolls ready PRs into `main` using the repository's **Cloud10 PR Merge** App. Leave **Files changed → Review changes → Approve** to `@zeroch`. GitHub squash-merges once the branch is up to date, the current review is approved and all required checks pass. A new commit dismisses stale approval. For an existing PR that needs enrollment, run **Actions → Enable PR auto-merge → Run workflow** on `main` with its PR number.

For an open PR already authored by `zeroch`, create a new `codex/` branch pointing to the exact head commit. Have the bot open its replacement and request `@zeroch`. Preserve the original PR's title, description and issue links. Verify the base, head SHA and changed files before closing the original. Keep the original branch and use the replacement head for subsequent commits.

## Staging and production

Each merged PR that passes CI on `main` gets a Cloudflare Version URL. Use the staging bookmark for the latest build and the exact Version URL to review a particular merge. The maintainer chooses the production version and traffic percentage manually in Cloudflare.

[Project memory](MEMORY.md) · [Cloudflare release procedure](docs/deployment/cloudflare-production.md)
