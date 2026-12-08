# Rollback

Status: written from `fly.toml`, `release.yml`, and `deploy.yml`, **not yet rehearsed**. Do one dry run before relying on it.

## How production gets a version

`release.yml` runs on every merged PR with a `major`, `minor`, or `patch` label and creates a SemVer git tag (`vX.Y.Z`) and GitHub Release.

Production runs on Fly.io (`app = 'bender-bot'`, region `iad`, persistent volume `bender_data` mounted at `/data`, see `fly.toml`). `.github/workflows/deploy.yml` deploys automatically on every push to `master` once the `Tests` workflow (`lint` and `test`) succeeds — regardless of whether the PR had a release label — passing the commit SHA as `GIT_SHA` so `/bender status` shows what is live. It also supports manual redeploys via `workflow_dispatch` (requires the `FLY_API_TOKEN` repository secret).

Manual `fly deploy` remains available as a local fallback:

```sh
git checkout master && git pull
fly deploy --remote-only -a bender-bot --build-arg "GIT_SHA=$(git rev-parse HEAD)"
```

## Roll back a bad release

Pick one.

**A. Revert (normal path).** Revert the bad PR on `master` through a normal PR. Once merged and `Tests` pass on `master`, `.github/workflows/deploy.yml` redeploys automatically.

Use this when the bad change is understood so `master` stays in sync with production. If GitHub Actions is unavailable, pull `master` and run `fly deploy --remote-only -a bender-bot --build-arg "GIT_SHA=$(git rev-parse HEAD)"` locally as a fallback.

**B. Redeploy the previous Fly release image (fastest fallback).** List recent Fly releases and redeploy the last known-good image reference:

```sh
fly releases --image -a bender-bot
fly deploy --image <last-good-image-ref> -a bender-bot
```

Then follow up with option A so `master` matches what is running; otherwise the next automatic deploy ships the bad change again.

## Confirm it worked

Because Bender Bot is currently a Discord gateway bot with no public HTTP `/health` port (`fly.toml` has `ports = []`), confirm the running bot directly:

1. Check machine state and startup logs on Fly:
   ```sh
   fly status -a bender-bot
   fly logs -a bender-bot
   ```
   Confirm the bot logs `Bot has started` and `Successfully registered application commands.` without uncaught errors.
2. In Discord, run `/bender status` (ephemeral bot-owner command) to confirm the deployed commit SHA (`GIT_SHA`), and `/status` (ephemeral admin health check) to confirm uptime, slash-command registration, context-pack freshness, and image-gen health.

## What rollback does not undo

Data. A migration or schema change is not reversed by running an older image. Per-guild SQLite DBs (`<guildId>.sqlite`) and Enmap stores live on the `bender_data` Fly volume (`/data`). Migrations must preserve old rows as backups ([ADR 0001](../adr/0001-data-scope-changes-need-migration.md)); restore from those, not from the image.

## Feature flags

There is no production feature-flag system today. `QA_UNLOCK_ADMIN_COMMANDS` is strictly a local/QA test-bot override and must never be enabled in production ([ADR 0003](../adr/0003-agent-defaults-to-no.md)).

## Not covered yet

Automated backups and a tested restore of `/data` (`bender_data`) are out of scope for now (rung 9 in the autopilot audit).
