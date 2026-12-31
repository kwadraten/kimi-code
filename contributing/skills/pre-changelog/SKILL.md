---
name: pre-changelog
description: Preview Chinese CLI release notes from the version blocks in an open release PR, without writing files.
---

# Pre-Changelog

Preview the user-facing **Chinese** changelogs of an open release PR **before** it is merged. Read-only: this skill writes no files and commits nothing.

A release PR (created by `scripts/version-release.mjs` on a `release/*` branch) can bump several products at once — the CLI and the VS Code extension — and pre-generates each bumped product's `CHANGELOG.md`. This skill renders a Chinese preview for the CLI:

- **CLI** (`apps/kimi-code/CHANGELOG.md`) → the docs-site changelog, using the [CLI curation workflow](../sync-changelog/references/cli.md).

The VS Code extension changelog is English-only (marketplace surface); when present in the diff, mention it but do not render a preview.

Use only the versions added by the release PR. Keep the preview in memory.

## Workflow

### 1. Locate the release PR

Select the open version PR for the intended `release/*` branch:

```bash
gh pr list --state open --search "ci: release packages in:title" \
  --json number,title,url,headRefName,baseRefName
```

Pick the one whose `baseRefName` is the intended `release/*` branch (its `headRefName` is `changeset-release/<that branch>`); record `number`, `url` as `<RELEASE>`. If none is open, nothing to preview — stop. Report the PR's latest head CI link and result alongside the preview.

### 2. Read the pre-generated changelog blocks

changesets already pre-generates each bumped product's `CHANGELOG.md` inside the release PR. Extract the new version block from each product's diff:

```bash
gh api repos/MoonshotAI/kimi-code/pulls/<RELEASE>/files \
  --jq '.[] | select(.filename | endswith("CHANGELOG.md")) | {filename, patch}'
```

For `apps/kimi-code/CHANGELOG.md`, take the added lines (`+`) from the top `## <version>` down to (but not including) the next `## `. That is the version block to preview for that product.

If it is not in the diff (for example a library-only release), stop and tell the user — there is no user-facing changelog to preview.

### 3. Render the Chinese previews

**CLI preview.** Apply the [CLI curation workflow](../sync-changelog/references/cli.md) to the added version block in memory. Use the published URLs for docs links in the review output.

### 4. Output

Print the previews directly, one per product, using `<product> <version>（预览）` as the heading because the version is not released yet. Leave out empty sections, as the published page does. Do not write any file.

For the CLI preview, rewrite every docs link to its absolute published URL: map `../<path>.md[#anchor]` to `https://moonshotai.github.io/kimi-code/zh/<path>.html[#anchor]` — for example `../configuration/config-files.md#loop-control` → `https://moonshotai.github.io/kimi-code/zh/configuration/config-files.html#loop-control`. Never emit raw relative paths, and never wrap a link in backticks; code-style the link text inside the brackets instead ([`loop_control`](...)).

After the previews, append a reviewer-only section titled `### 审稿参考（不进入文档）`: list every entry folded into the catch-all (short English title, one line each), and flag borderline calls. This breakdown is how reviewers see what was folded and what needs curation — before merge, the catch-all pointer's target does not yet contain the version's block. Never write this section into the docs pages or the release-notes files.

```
发版 PR: <url>

## kimi-code <version>（预览）

### 新功能
- ...

### 修复
- ...
```
