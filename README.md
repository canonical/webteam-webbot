# Canonical Webteam Bot

A Mattermost bot for the Canonical webteam.

## Installation

1. Install dependencies:

```bash
bun install
```

2. Set up configuration:
   - Copy `config.json` to `config.local.json`
   - Configure credentials (prod credentials in bitwarden)
   - When running locally with the production token, set `mattermost.websocket_enabled` to `false`. Otherwise your copy listens for chat commands next to the deployed bot and both answer. Webhooks, DMs and posts don't need the websocket.

## Development

Start the development server with hot reload:

```bash
bun run dev
```

Run in production:

```bash
bun run start
```

Build for deployment:

```bash
bun run build
```

## API Endpoints

### Health Check

- `GET /_status/check`: Returns "OK" for health monitoring

### Webhooks

- `POST /webhooks/alertmanager`: Receives Alertmanager notifications and send on COS alerts channel
- `POST /webhooks/gh-action-fail`: GitHub Actions failure notifications
- `POST /webhooks/release`: Release event notifications (notify IS of new deployments)
- `POST /webhooks/acronym`: /acronym command
- `POST /webhooks/explain`: /explain command
- `POST /webhooks/dir`: /directory command
- `POST /webhooks/meet`: /meet command
- `POST /webhooks/github-app`: Events from the webbot GitHub App, for pull request reviews (see below)
- `POST /webhooks/jira`: Jira automations starting a skill, with the `X-Webbot-Token` header (see below)
- `POST /webhooks/agent-jobs`: The agents' worker saying a job ended, signed with the shared secret
- `POST /webhooks/dead-links`: Link checker report. Direct messages the page owner listed in each page's copydoc, and posts to the given room who was messaged about which pages and links, and the copydocs without a findable owner (see below)

These endpoints are also available under `/hubot` for backwards compatibility

### Dead links

`POST /webhooks/dead-links` requires an `Authorization: Bearer <dead_links.token>` header and a JSON body:

```json
{
  "room": "web-alerts",
  "run_url": "https://github.com/canonical/ubuntu.com/actions/runs/1",
  "pages": [
    {
      "page_url": "https://ubuntu.com/example",
      "copydoc_url": "https://docs.google.com/document/d/<id>/edit",
      "broken_links": [
        { "url": "https://example.com/gone", "result": "404 Not Found" }
      ]
    }
  ]
}
```

The owner is read from the "Page owner" row of the copydoc: either a person chip, or a name optionally followed by `/` or `,` and a department. The name is matched to a Mattermost user, and only an exact single match gets a DM.

Optional body fields:

- `dry_run` (boolean) skips the DMs for this request even if they are enabled in the config
- `omitted_pages` / `omitted_links` (integers) tell the bot how much the sender left out to keep the request under the 100 kB body limit
- `fetch_failed` (boolean, on a page) says the page could not be fetched, so `copydoc_url` is `null` because it is unknown rather than missing. Such pages are reported in `room` with that reason
- `widespread_links` (array of `{ "url", "result", "page_count" }`, at most 100) are links broken on so many pages (a footer link, for example) that listing them per page would drown the real findings. They are posted once in `room` and are never part of an owner's DM

`room` also gets a list of the owners who were sent a DM, with the pages and broken links each was told about (as `username` in backticks, so nobody is pinged). The bot's posts carry an empty `attachments` prop, which makes Mattermost skip link previews.

Copydocs whose owner could not be found or matched (a folder instead of a document, an unreadable doc, no owner row, a deactivated or bot account, no or several Mattermost matches) are listed in `room`, together with the widespread links. This also happens when DMs are off. When DMs are off, nobody is messaged and nothing is said about who would have been.

Mattermost rejects posts over 16,383 characters, so a longer DM or channel message is split into several posts.

The endpoint answers `200` with a JSON summary. It answers `502` with the same summary when something was meant for `room` and the post failed, so that the caller can tell part of the report reached nobody. A DM that fails does not cause a `502` as long as the owner's copydoc is then reported in `room`.

Config keys (all optional, the endpoint answers 503 without a token):

- `dead_links.token`: shared secret for the endpoint
- `dead_links.send_direct_messages`: DMs are only sent when this is `true`. It defaults to off, so the endpoint is safe to deploy first
- `google_docs`: the service account key fields (`type`, `project_id`, `private_key`, `client_email`, `client_id`, `token_uri`) of an account that can read the copydocs, stored like `google_sheets`

Run the tests with `bun test`.

## Pull request reviews

Webbot reviews pull requests with several models through [OpenRouter](https://openrouter.ai), as a GitHub App. It runs inside webbot: models read the diff and the changed files through the GitHub API, and nothing from the pull request is executed. Fixes are committed through the API, so the repository's own CI tests them.

### Starting a review

- **The menu.** On each new pull request (or when a draft is marked ready) webbot posts a comment with a checkbox for each preset and option. Tick a preset to start it.
- **A comment.** `/webbot review` with a preset, models and options, for example:
  - `/webbot review thorough`
  - `/webbot review chain --fix-each --fix-all`
  - `/webbot review opus gpt effort=low` (these models at once; add `sequential` for one after another)
  - `/webbot help` lists the presets, models and options, and `/webbot menu` posts the menu again
- **Mattermost.** `!review <pull request URL> [preset or models]`. Webbot answers in the thread. From Mattermost it only reviews: it cannot check the person's GitHub access, so it does not commit.
- **Automatically.** A repository can start a preset on every new pull request from someone with write access, with a `.github/webbot.yml` on its default branch:

  ```yaml
  reviews:
    menu: true      # post the menu (the default)
    auto: quick     # start this preset (off by default)
  ```

Only people with write access to the repository can start reviews. A comment command starts with `/webbot` rather than an @ mention, so no GitHub user is pinged.

### Presets and options

| Preset | Models | How |
| --- | --- | --- |
| `quick` | sonnet | one model, low effort |
| `thorough` | opus, gpt, grok | at once, then haiku merges them into one summary |
| `chain` | sonnet → gpt → grok | one after another: each model reads the reviews before it, and the code as earlier steps left it |

- `--fix-each` (chains only): commit each model's suggestions before the next model reviews.
- `--fix-all`: commit every suggestion still open before handing back to the author.
- `effort=low|medium|high`: how hard the models think.

Each model posts its own review, with inline comments. A suggestion that covers whole changed lines comes as a GitHub suggestion, with a **Commit suggestion** button. One status comment says how far the review has got, and becomes the summary at the end: findings and cost per model, what was committed, and the suggestions that could not be committed and why. When the review ends, webbot messages the pull request author on Mattermost.

### Limits

- **Commits:** webbot only commits to a branch of the same repository, never to a fork or the default branch. It never commits to CI, deployment, lockfile or `.env` files. A suggestion is only applied if the text it replaces is in the file exactly once. The branch update is not forced, so if someone pushes during a review the commit fails rather than overwriting their work.
- **Cost:** a review stops before the next model once it has cost `max_cost_usd_per_review`. It refuses diffs over `max_diff_chars`.
- **Concurrency and restarts:** one review per pull request at a time, and `max_concurrent_reviews` in total. Reviews run in memory, so a restart drops the ones in flight.
- **Prompt injection:** pull request content is treated as data. Models are told not to follow instructions in it, and what they return is checked before anything is posted or committed.

### Setting it up

1. **Create the GitHub App** (an organisation owner does this):
   - Repository permissions:
     - Contents: read and write
     - Pull requests: read and write
     - Issues: read and write (pull request conversation comments are issue comments)
     - Metadata: read
   - Events: Issue comment, Pull request.
   - Webhook URL: `https://<webbot host>/webhooks/github-app`, with a webhook secret.
   - Install it only on the repositories that should get reviews.
2. **Get an OpenRouter API key** for the team account. The spend is in its dashboard, and each review reports its own cost.
3. **Add an `agents` section** to the config. Reviews stay off until `enabled` is `true`, and in dry run (logging instead of posting, pushing or messaging) until `dry_run` is `false`:

   ```json
   "agents": {
     "enabled": true,
     "dry_run": true,
     "github_app": {
       "app_id": "123456",
       "private_key": "-----BEGIN RSA PRIVATE KEY-----\n...",
       "webhook_secret": "..."
     },
     "openrouter": { "api_key": "sk-or-..." },
     "max_cost_usd_per_review": 3,
     "github_to_mattermost": { "some-github-login": "mattermost.username" }
   }
   ```

   Models, presets, the default preset, limits and the command prefix can all be changed: see `services/agents/config.ts`. Webbot finds a pull request author on Mattermost by the `@canonical.com` email on their commits. `github_to_mattermost` covers people whose commit email is private.

To try a review locally, without the app, run this. It prints what would be posted and posts nothing:

```bash
GITHUB_TOKEN=$(gh auth token) OPENROUTER_API_KEY=... \
  bun run scripts/review-pr.ts https://github.com/canonical/<repo>/pull/<number> thorough
```

## Skills: from a ticket to a draft PR

Skills are folders in a skills repository (web-eng-skills): the `SKILL.md` people use with their own agent, and a `skill.yaml` that says how webbot runs it. A skill either changes code (`kind: change`) or answers (`kind: answer`).

### Running one

- **Mattermost:** each skill brings its own command, e.g. `!ticket-pr WD-12345` or `!find-repo WD-12345`. Add `repo=canonical/ubuntu.com` to choose the repository yourself. `!help` lists them.
- **Jira automation:** a "Send web request" action:
  - URL `https://<webbot host>/webhooks/jira`, method POST
  - Header `X-Webbot-Token` set to `agents.jira.webhook_token`
  - Body, as custom data: `{"skill": "create-ticket-pr", "issue": "{{issue.key}}", "requester": "{{initiator.accountId}}"}`

  Webbot messages the person who triggered it, found by their Jira email or `jira_to_mattermost`.

### What happens

1. Webbot reads the ticket, and stops on what create-ticket-pr's intake stops on: vulnerability reports, restricted security levels, epics, done or blocked tickets, design and copy work, and tickets assigned to someone else.
2. It picks the repository with the graph from webteam-agents' indexer: links, hostnames, paths, package and macro names in the ticket. When two repositories are close, a cheap model picks between them; when nothing fits, it says so and asks for `repo=`.
3. A worker clones the repository with a read-only token, and the skill's model makes the change in a sandbox. It can only run the checks the skill allows, without network, and it can't commit or push.
4. The requester gets a direct message with everything to approve: the summary, the diff, the checks the worker reran, the commit message, the PR text, and where it will go. Changes to CI, deployment and dependency files are flagged and left out unless approved with `--include-protected`.
5. `!approve <job>` makes a new `<ticket>-<slug>` branch from the commit the change was made on, commits it through the API, opens a **draft** PR, and can start a review preset on it. `!reject <job>` drops it. Only the requester can approve, and a change expires after `approval_hours`.

### Oversight

- `!agents` shows what's running, the day's spend and what's loaded. `!agents pause` stops new reviews and skills; anyone can pause, and only `admins` can `!agents resume` or `!agents reload`.
- `max_daily_cost_usd` caps model spend across reviews and skills. Each skill also has its own step, time and cost limits.
- `audit_channel_id` gets a line for every job, approval and review.
- Webbot never changes Jira tickets, merges, or pushes to a default branch.

### Adding a skill

```bash
bun run new-skill tidy-links --dir ../web-eng-skills/general --kind change --summary "Tidy broken links" --mattermost tidy
bun run check-skills ../web-eng-skills
```

The first writes `SKILL.md`, `skill.yaml`, `README.md` and `worker.md` (or `answer.md`) to fill in. The second checks every `skill.yaml`: names, triggers that clash with each other or with webbot's commands, files that don't exist, models and presets webbot doesn't have, and limits. Webbot reloads skills every `refresh_minutes`, or on `!agents reload`.

### Setting it up

Add these to the `agents` section. Each part is optional: without `worker`, only answer skills run; without `graph`, people choose the repository with `repo=`.

```json
"graph": { "repo": "canonical/webteam-agents", "path": "data" },
"skills": { "repo": "canonical/web-eng-skills" },
"worker": {
  "url": "http://<worker host>:8090",
  "secret": "...",
  "callback_url": "https://<webbot host>/webhooks/agent-jobs"
},
"jira": {
  "site": "https://<site>.atlassian.net",
  "email": "<service account email>",
  "api_token": "...",
  "webhook_token": "..."
},
"admins": ["mattermost.username"],
"audit_channel_id": "<channel id>",
"max_daily_cost_usd": 25
```

`graph` and `skills` can be local folders instead, with `"dir": "../webteam-agents/data"`. The GitHub App needs read access to both repositories, and to the repositories skills work on. The worker is in webteam-agents.

To try a skill on this machine, with no Mattermost, Jira or GitHub, start a worker from webteam-agents (see its README) and run:

```bash
WEBBOT_WORKER_SECRET=... bun run scripts/trial-skill.ts \
  --graph ../../webteam-agents/data --skills ../../web-eng-skills \
  --ticket ../../webteam-agents/trial/discourse-readme.ticket.json --approve
```

It prints the proposal the requester would get, and what approving would push, in dry run. `bun run scripts/route-ticket.ts --graph ../../webteam-agents/data "ticket text"` shows which repository a ticket routes to.

## Adding New Commands

See the [commands README](./commands/README.md) for detailed instructions on adding new chat commands.
