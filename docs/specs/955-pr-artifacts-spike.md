# Spike #955: pull request artifacts as a Review Gate output

Question: can GitHub pull request artifacts (public preview since 2026-12-15) be an opt-in output of `.github/actions/graph-it-review-gate`, with the sticky comment kept as the fallback?

Status: measuring. Verdict pending.

## What the feature is

- Not `actions/upload-artifact`. It is a separate REST resource on the pull request: `PUT /repos/{owner}/{repo}/pulls/{pull_number}/artifacts/{name}` with JSON `{type, body, commit_oid}` ([announcement](https://github.blog/changelog/2026-12-15-pull-request-artifacts-public-preview/), [reference](https://docs.github.com/en/pull-requests/reference/pull-request-artifacts), [`github/gh-pr-artifact` client](https://github.com/github/gh-pr-artifact)).
- `type` is `generic` (Markdown) or `embedded_html`. The body is non-blank UTF-8 text; binary content is refused. The type of a name cannot change.
- Publishing an existing name creates a new version (HTTP 200), and a new name creates the artifact (HTTP 201). Each version can carry a commit.
- Shown in a new **Artifacts** tab of the pull request. Each viewer must turn on the feature preview ("Pull Request Artifacts") for the account.

## Measurements

| Topic | Fact | Source |
| --- | --- | --- |
| Read access, authenticated | `GET .../pulls/954/artifacts` → 200 with a classic token (`repo` scope) on this repo, without the feature preview turned on. | local `gh api`, 2026-12-18 |
| Read access, anonymous | REST → 401 `Requires authentication`, on a public repo. Web artifact page → 302 to the pull request page. | `curl`, 2026-12-18 |
| Size accepted | An `embedded_html` artifact of 1,066,770 bytes exists on GitHub's sample pull request. | `github/pr-artifacts-getting-started#1` |
| HTML in GitHub's samples | Interactive samples hold `<style>` and no `<script>`. | same |
| No action needed | A plain `gh api -X PUT` call publishes. Nothing to pin besides the existing actions. | client source |

Pending, from the prototype workflow `.github/workflows/pr-artifacts-spike.yml`: job permissions, read-only token (fork class), size and count limits, rendering of the delta SVG and of the sandbox probe.
