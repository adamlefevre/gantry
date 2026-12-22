# The GitHub App: label an issue, get a draft PR

Once this is set up, adding the `ready-for-agent` label to an open issue on gantry-lakehouse starts a Gantry task, and the task's changes come back as a **draft PR** on that repo. ADR 0007 records how it works and why.

It assumes the Worker is already deployed (`docs/deploy.md`) and you know its URL, `https://gantry-control-plane.<your-subdomain>.workers.dev`. Steps marked **(you)** need your GitHub account. It takes about 20 minutes.

## 1. Create the App (you)

On GitHub: your profile picture > **Settings > Developer settings > GitHub Apps > New GitHub App**.

| Field | Value |
|---|---|
| GitHub App name | Any name not taken on GitHub, such as `gantry-<your-username>`. It shows as the PR's author. |
| Homepage URL | `https://github.com/adamlefevre/gantry` |
| Callback URL, Setup URL, "Request user authorization" | Leave empty and unticked. |
| Webhook: Active | Ticked |
| Webhook URL | `<your Worker URL>/webhooks/github` |
| Webhook secret | A new long random value: `openssl rand -hex 32`, or a 40-character password from a password manager. Keep it for step 3. |
| SSL verification | Enabled |

**Repository permissions.** Set these four and leave every other one at **No access**:

| Permission | Access | Why |
|---|---|---|
| Contents | Read and write | Create the branch and the commit |
| Pull requests | Read and write | Open the draft PR |
| Issues | Read and write | Read the labeled issue; comment on it and relabel it when a change fails its check |
| Metadata | Read-only | Required by GitHub; it's set already |

Leave **Workflows** at No access: Gantry refuses to change `.github/workflows/`, and without it GitHub would refuse anyway. Organization and account permissions all stay at No access.

**Subscribe to events:** tick **Issues** only.

**Where can this GitHub App be installed?** **Only on this account.**

Press **Create GitHub App**. Then, on the App's page:

1. Copy the **App ID** near the top (a number).
2. Under **Private keys**, press **Generate a private key**. Your browser downloads a `.pem` file. Keep it somewhere safe and don't commit it; it's the App's password.

GitHub sends a `ping` as soon as the App is created. It fails until step 4, which is expected.

**If you created the App when Issues was read-only:** change it under the App's **Permissions & events**, then accept the new permission on the installation (**Settings > Applications > Installed GitHub Apps**). Until then everything else works, but a failed check can't update the issue, and `pr_error` says so.

## 2. Install it on gantry-lakehouse only (you)

On the App's page: **Install App** > **Install** next to your account > **Only select repositories** > `adamlefevre/gantry-lakehouse` > **Install**.

Gantry also checks its own allowlist (`GANTRY_ALLOWED_REPOS` in `wrangler.jsonc`), so a repo you install the App on later does nothing until it's on that list too.

## 3. Store the three secrets (you)

In the **gantry** repo: **Settings > Environments > production > Environment secrets > Add secret**. Add each of these (GitHub reserves names starting with `GITHUB_`, hence `GANTRY_`):

| Secret | Value |
|---|---|
| `GANTRY_APP_ID` | the App ID from step 1 |
| `GANTRY_APP_PRIVATE_KEY` | the whole `.pem` file, from `-----BEGIN RSA PRIVATE KEY-----` to `-----END RSA PRIVATE KEY-----` inclusive. Open it in a text editor and paste it all. |
| `GANTRY_WEBHOOK_SECRET` | the webhook secret from step 1 |

The Deploy workflow refuses to run with only one or two of them set.

Deploying from a terminal instead: from `apps/control-plane`, run `npx wrangler secret put GITHUB_APP_ID`, `npx wrangler secret put GITHUB_WEBHOOK_SECRET`, and `npx wrangler secret put GITHUB_APP_PRIVATE_KEY < path/to/key.pem`.

## 4. Deploy (you)

**Actions > Deploy > Run workflow** on `main`. The target can be `worker`. The run puts the three secrets on the Worker as `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` and `GITHUB_WEBHOOK_SECRET`, and checks that `/webhooks/github` refuses an unsigned delivery (401).

Then, on the App's page: **Advanced > Recent Deliveries**, open the failed `ping`, and press **Redeliver**. It should now show **200**.

## 5. Try it (you)

1. On gantry-lakehouse, make sure there's a label named `ready-for-agent` (**Issues > Labels > New label** if not).
2. Pick or open a small, clear issue, and add the label.
3. The App's **Recent Deliveries** shows the `issues` delivery with **202** (started). A 200 says why it was ignored, in its response body.
4. In a few minutes a draft PR from the App appears on gantry-lakehouse, on a branch `gantry/issue-<n>-<time>`, starting `Fixes #<n>`.

To follow the task, or see why there's no PR, read its row (the task ID is `gh-adamlefevre-gantry-lakehouse-<n>`):

```bash
curl -s -H "Authorization: Bearer $GANTRY_API_TOKEN" "$GANTRY_URL/api/tasks/gh-adamlefevre-gantry-lakehouse-<n>/status"
```

`pr_url` is the PR, and `pr_error` says why there isn't one. When the run itself stopped on an error (setup, the sandbox or the model call), `error` says what it was, and `pr_error` stays empty.

## How it behaves

- **Every PR is a draft,** whatever the red-green result at the top of its body says. `passed` means a new test failed before the change and passes after it, along with the full test command; Gantry can't tell whether that test reproduces the issue. Review it as you would a stranger's.
- **No PR when red-green failed.** Gantry comments on the issue with the reason, adds `ready-for-human` and removes the trigger label. The task is FAILED and `pr_error` has the reason. The patch stays in the task's telemetry record.
- **An issue labeled `bug` needs a red test.** The agent can't say no test applies; without a confirmed one, the check fails as above. This needs a `test:` in `.gantry.yml`: without one, every run is an unverified draft.
- **To try again,** remove the label if it's still there and add it back. Each run gets its own branch and PR; Gantry never moves a branch that already exists. Close the old PR yourself.
- **The same delivery twice** (GitHub's Redeliver button) starts nothing new, and neither does a label event that arrives while the issue's task is running. A delivery whose start failed (say, the App wasn't installed yet) does run when you redeliver it.
- **No PR, task FAILED:** `pr_error` lists what Gantry wouldn't commit. It refuses symlinks, binary files, files over 1 MiB, non-UTF-8 text, workflow files and anything in `.git/`, rather than leave part of the change out.
- **No PR, task FAILED, `pr_error` empty:** the run stopped before it got to the PR. `error` says why.
- **No PR, task RESOLVED:** the agent made no changes.
- **Anyone who can label issues on the repo can start a run,** and each run costs Claude tokens and sandbox time (see "Costs" in `docs/deploy.md`). On a public repo, labeling takes triage access or more.
- **The PR's code runs in gantry-lakehouse's CI,** since the branch is in that repo. Keep secrets out of its `pull_request` workflows; today its live R2 job runs only outside them, in the `r2-live` environment, which is right.

## If it fails

| Delivery response | Meaning |
|---|---|
| 503 `the GitHub App isn't configured` | The Worker doesn't have all three secrets. Check step 3 and redeploy. |
| 401 `bad or missing signature` | `GANTRY_WEBHOOK_SECRET` doesn't match the App's webhook secret. Set the same value in both and redeploy. |
| 403 `... is not in GANTRY_ALLOWED_REPOS` | The App is installed on a repo Gantry doesn't work on. |
| 404 or 422 `GitHub refused an installation token` | The App isn't installed on that repo, or lacks a permission from step 1. Fix it, then **Redeliver**. |
| 500 with `GITHUB_APP_PRIVATE_KEY` in the message | The key secret isn't the whole `.pem` file. Paste it again, with its BEGIN and END lines. |

To turn it off, uninstall the App from gantry-lakehouse, or delete the three secrets and redeploy.
