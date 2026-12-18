# Spike #955: pull request artifacts as a Review Gate output

Question: can GitHub pull request artifacts (public preview since 2026-12-15) be an opt-in output of `.github/actions/graph-it-review-gate`, with the sticky comment kept as the fallback?

Status: measured (API run 50370985869 and browser checks, 2026-12-18). Decision (maintainer, 2026-12-18): **no-go** for 1.27.0. The Review Gate keeps the comment and the `upload-artifact` link.

## What the feature is

- Not `actions/upload-artifact`. It is a separate REST resource on the pull request: `PUT /repos/{owner}/{repo}/pulls/{pull_number}/artifacts/{name}` with JSON `{type, body, commit_oid}`, API version `2026-03-10` ([announcement](https://github.blog/changelog/2026-12-15-pull-request-artifacts-public-preview/), [REST reference](https://docs.github.com/en/rest/pulls/artifacts), [`github/gh-pr-artifact`](https://github.com/github/gh-pr-artifact) v0.5.1).
- `type` is `generic` (Markdown) or `embedded_html`. The body is non-blank UTF-8 text; binary content is refused. Name and type never change.
- A publish under an existing name of the same creator adds a version (HTTP 200). A new name creates the artifact (HTTP 201). Each version can carry a commit, and the default list shows the version of the current head commit.
- Shown in an **Artifacts** tab of the pull request. Each viewer turns on the feature preview "Pull Request Artifacts" for their own account.

## Measurements

Prototype: `.github/workflows/pr-artifacts-spike.yml` on draft PR #956, runs [50370985869](https://github.com/magic5644/Graph-It-Live/actions/runs/50370985869) (commit `4d72223f`), [50376262044](https://github.com/magic5644/Graph-It-Live/actions/runs/50376262044) (`55e798d5`, same probes, same results) and [50376821303](https://github.com/magic5644/Graph-It-Live/actions/runs/50376821303) (`6bbe48d7`, read-only probe), plus local `gh api` calls on 2026-12-18.

| Topic | Measured fact |
| --- | --- |
| Job permissions | `contents: read` + `pull-requests: write` (the Review Gate's current permissions) publish with the default `GITHUB_TOKEN`: HTTP 201, `X-Accepted-Github-Permissions: pull_requests=write`, creator `github-actions[bot]`. Nothing else is needed. |
| Read-only token | `pull-requests: read`: write (`PUT`) → HTTP 403 `Resource not accessible by integration`; list and get with versions → HTTP 200 (`X-Accepted-Github-Permissions: pull_requests=read`). A fork pull request under `pull_request` gets this read-only token class (documented behavior; no fork pull request was run), so it can read but not publish. |
| `pull_request_target` | Not a fallback: blocked by default in public repositories since 2026-12-02 ([changelog](https://github.blog/changelog/2026-12-02-github-actions-will-block-pull-request-target-by-default-in-affected-public-repo/)), and it would run fork code with a write token. |
| Size | 1, 5 and 10 MiB bodies → 201/200. 25 and 50 MiB → HTTP 422 `body exceeds the size limit`. The delta diagram page is 33,289 bytes. |
| Count and rate | Both runs: the first HTTP 429 `Artifact writes are temporarily throttled. Please retry later.` came after about 79 writes in about one minute from one job. The throttle is intermittent: later writes succeeded again (78 of 105 count probes created in run 2). Deletes are probably throttled too (inferred: run 1 deleted only 47 of 71). 75 artifacts coexisted on one pull request with no count error. The Review Gate needs one or two writes per run. |
| Ownership | Publish and delete **by name** touch only the caller's own artifacts: the maintainer's `DELETE .../count-001` on a bot artifact → 404, `DELETE .../5` (by number) → 204 (local `gh api` calls, not in the run logs). A same-named artifact by another user is never overwritten. |
| Read access | Authenticated read works without the feature preview (classic token, `repo` scope → 200). Anonymous REST → 401 `Requires authentication`, even on a public repository. Anonymous web page `.../pull/<n>/artifacts/<number>` → 302 to the pull request page. |
| Commit filter | The default list (`commit_oid=current`) returns only versions tied to the current head commit, then versions with no commit. After push `6bbe48d7`, the default list of PR #956 was empty, while `commit_oid=all` still returned the three artifacts tied to `55e798d5`. The Review Gate must republish on every push (it runs on `synchronize`); a skipped or failed run leaves the new head with no artifact. |
| Retention and cost | Not documented. Versions are "retained", with no expiry stated. The artifacts are not Actions artifacts, so they do not use the Actions storage quota of the `retention-days: 14` upload. |
| Preview status | Every endpoint is marked "public preview and subject to change". There is no official action, so nothing new to pin by SHA: a plain `gh api -X PUT` from the runner's `gh` publishes. It works on this public repository owned by a personal account. |
| Sample HTML | GitHub's sample "interactive" artifacts (`github/pr-artifacts-getting-started#1`, up to 1,066,770 bytes) use `<style>` and no `<script>`. |

## Rendering

Browser checks on 2026-12-18, on the three artifacts the run left on PR #956.

| Viewer or artifact | Measured result |
| --- | --- |
| Signed in, feature preview off | PR #956 shows Commits, Checks and Files changed, with no Artifacts tab. `.../pull/956/artifacts/1` redirects to the pull request page. |
| Feature preview on | The Artifacts tab lists the three artifacts with creator (`github-actions[bot]`), version and commit (`4d72223`). |
| `embedded_html` default view | Shown as **HTML source**. The viewer clicks the preview (eye) button, under the warning "Previewing runs this code, which may send its contents to external sites." A per-user setting "Show preview by default" is off by default. |
| Sandbox | An iframe on `viewscreen.githubusercontent.com` with `sandbox="allow-scripts"`, and every `allow` feature set to `'none'`. |
| **Architecture delta** (`embedded_html`) | The delta SVG renders correctly: `<style>`, CSS variables, dashed edges, arrow markers and labels. The diagram is wider than the inline frame; the viewer's full-screen button shows it whole. |
| **Sandbox probe** (`embedded_html`) | Inline `<style>` and `style=` work. `<script>` did not run, and `fetch()` never ran. The inline `onerror` handler ran. External image is blocked. Data URI SVG image shows. Same result on a reload. |
| **Review summary** (`generic` Markdown) | The table renders. The `data:image/svg+xml` image is stripped to a broken link. The inline `<svg>` is stripped to its text. Markdown cannot carry the diagram, except as an `--attach` upload (not measured: it needs `contents: write` and the extension's upload-grant flow). |

## Verdict

**Technically feasible, low reach. Decided no-go on 2026-12-18.**

What works: one `PUT` with the default `GITHUB_TOKEN` and the gate's current permissions publishes the delta diagram as an `embedded_html` page, tied to the head commit, that renders correctly. Cost and quotas are no concern for one or two writes per run.

What limits it:

1. Every reviewer must turn on the account feature preview, then click the preview button on each HTML artifact. A reviewer without the preview, or anonymous, sees nothing.
2. Fork pull requests cannot publish (HTTP 403 with the read-only token), and `pull_request_target` is blocked by default. Forks keep today's behavior.
3. Every endpoint is "public preview and subject to change". An opt-in input built on it can break without notice.

The comment and the `upload-artifact` link reach every reviewer today; an artifact reaches only preview users who click. Decision: **no-go for 1.27.0**. Revisit when the feature leaves preview and HTML renders without a click.

### Not built: opt-in input design, for a later revisit (integration cost S)

- `action.yml` input `pr-artifact`, default `"false"`. Description: publish the architecture delta as the pull request artifact "Graph-It-Live architecture delta" (public preview; reviewers need the feature preview). Needs `pull-requests: write`; skipped on fork pull requests.
- One composite step after "Upload architecture delta", when `inputs.pr-artifact == 'true'`, the delta file exists, the event is `pull_request` from the same repository, and `inputs.token` is set. It wraps the SVG in a minimal HTML page with no script and calls `gh api -X PUT repos/$REPO/pulls/$PR/artifacts/<name>` with `type: embedded_html` and `commit_oid` set to the head SHA.
- Failure (403, 422, 429, API change) writes a `::warning::` with the HTTP status and message, and never fails the job: the comment still posts with its `upload-artifact` link, so the fallback is visible, not silent.
- The comment links the Artifacts tab when the publish succeeded.
- Tests: unit test of the HTML wrapper and of the skip conditions; a workflow run on a draft pull request as the black-box check.

## Prototype disposal

Trap seen during the spike: a `pull_request` `paths` filter matches the whole pull request diff, not the last push. The push of this document re-ran every probe (run 50376262044). A probe workflow with heavy jobs gates them behind a repository variable.

Done before merge: the prototype workflow `.github/workflows/pr-artifacts-spike.yml` is removed from the branch (it stays in the PR history), and the three test artifacts on PR #956 are deleted. Only this document merges.
