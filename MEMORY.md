# Cloud10 project memory

## AI-authored changes and human review

On November 26, 2026, the repository owner chose `github-actions[bot]` to open PRs for AI changes and `@zeroch` to review them. This lets the sole contributor approve changes even when Git pushes authenticate as `zeroch`. The PR author is the account that opens it.

The repository enables **Allow GitHub Actions to create and approve pull requests** with read-only default workflow permissions. The PR-opening job grants `contents: read` and `pull-requests: write` and requests the human reviewer. The main ruleset requires one approving review and a passing **Cloud10 CI** check.

Cloud10 CI runs automatically on each same-repository `codex/` push. The private **Cloud10 PR Merge** GitHub App enables native squash auto-merge for ready PRs into `main`. The sole contributor reviews the bot's PR. GitHub merges after approval and all branch rules pass, then the push to `main` starts the staging build. The App key belongs to the `main`-only `pr-auto-merge` environment. [Auto-merge workflow](.github/workflows/auto-merge.yml)

## Staging and production

Every merge that passes push CI on `main` publishes an exact Worker preview. The latest successful main build also updates the staging bookmark. Production traffic changes only when a maintainer selects a version and its traffic percentage in Cloudflare. [Staging forecast](https://staging-cloud10-forecast.chenze62.workers.dev/) · [Release procedure](docs/deployment/cloudflare-production.md)

Before each production promotion, verify that live production payloads meet the exact staged build’s data requirements. Check fields, types, units, and the required model and valid-time coverage in the saved forecasts for all four resorts. Confirm that new and changed forecast rows render using those payloads. For hourly snow level, check for matching `wetBulbF` values from HRRR and IFS at the displayed forecast times.

[Agent procedure](AGENTS.md) · [PR-opening workflow](.github/workflows/open-ai-pr.yml) · [Main ruleset](.github/rulesets/main.json)
