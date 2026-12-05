---
name: public-board-customization
description: Configure a project's public status board, author deterministic collector scripts for custom extension tabs, provision missing secret placeholders, validate outputs via dry_run, and publish safely. Use whenever an administrator asks to customize public board tabs, thresholds, branch lines, or external metric/test/coverage collectors.
---

# Public Board Customization

Project public boards in launchpad combine built-in repository tabs (`overview`, `issues`, `prs`, `ci`) with versioned custom extension tabs that run deterministically inside the project computer (zero LLM tokens per collection). All configuration lives in the control plane — never propose `.bot/` repository config overrides or external push endpoints.

See [references/board-tab-v1.md](references/board-tab-v1.md) for the complete `launchpad.board-tab/v1` JSON schema, field limits, trigger options, and incremental collector templates.

## Workflow

Follow these steps in order whenever customizing a repository's public board:

1. **Inspect current state first**
   - Call `management_query` with `get_board_config` to read public visibility (`board.enabled`, `board.state`), `board_origin.origin` (an independent public-board domain is **required** before any public board or extension can be enabled, collected, published, or served), current `config` (`branch_lines`, thresholds, `internal_contributors`, `builtin_tabs`), and the project `revision`.
   - Call `management_query` with `list_board_extensions` to inspect existing extension slugs, modes, triggers, and last run status.
   - If `board_origin.origin` is `null`, inform the administrator that a super administrator must first configure an independent HTTPS public-board domain under Global Settings → Public Access (`#/settings/access`) or via `BOT_PUBLIC_BOARD_ORIGIN` before public boards or extensions can be enabled or published (disabled drafts and `dry_run` without `pages/*.html` are still allowed).
   - If the collector needs external credentials (such as OBS/S3 read-only keys), call `list_project_secrets` to inspect available environments. Verified SSH target aliases are managed in the console under Project Settings → Machine (`#/projects/<id>/machine`) — confirm the target alias with the administrator before binding `runtime.ssh_target_aliases`.
2. **Provision missing credentials safely (never ask for raw secrets in chat)**
   - If a required secret environment (for example `board-obs`) or variable is missing, call `management_command` `project_secrets.add` with `value: null` (placeholder) and `is_secret: true` for sensitive keys (or plain value for non-secret endpoints/buckets).
   - Direct the administrator to the returned `configuration_url` (`#/projects/<id>/secrets`) to fill in secret values securely in the console, and pause before running live collection against that environment.
3. **Update basic board settings when requested**
   - Use `management_command` `board.settings.update` for `title_label`, `stale_days`, `review_sla_days`, `pr_idle_days`, `branch_lines`, `internal_contributors`, or `builtin_tabs`.
   - Note: enabling or disabling overall public visibility is a super-admin console action; `board.settings.update` never changes visibility.
4. **Author and save the versioned collector extension**
   - Prefer `render_mode: "declarative"` (`launchpad.board-tab/v1`) whenever the view fits KPI strips, time-series trends, scenario matrices, grouped tables, or directory breakdown trees — declarative tabs require zero custom JS.
   - Use `render_mode: "custom_app"` (or HTML reports under `$BOARD_OUT_DIR/pages/*.html`) when bespoke interactive UI or full HTML reports are needed. Mounted `custom_app` sub-apps run in a same-origin `<iframe>` on the independent board origin, fetch data via relative `../../data/ext/<slug>/...`, and can send `{ type: "board:resize", height }` (clamped `240..20000` px) and `{ type: "board:hash", hash }` to `window.parent.postMessage(..., location.origin)` (listening for parent `{ type: "board:hash", hash }` updates on browser navigation).
   - Both `declarative` and `custom_app` extensions require `board_origin.origin` to be configured before saving with `enabled: true` or running `mode: "publish"`; without an independent board origin, save with `enabled: false` and test with `mode: "dry_run"`.
   - Save via `management_command` `board.extension.save` with a clean slug (`^[a-z0-9][a-z0-9-]{0,31}$`, never `overview`/`issues`/`prs`/`ci`), `entry_command`, multi-file `files[]`, narrow `runtime` bindings, `triggers`, and a concise `summary`.
5. **Always verify with `dry_run` before publishing**
   - Call `management_command` `board.extension.run` with `mode: "dry_run"`.
   - `dry_run` runs in an isolated project-computer workspace and returns redacted logs, output file sizes, fail-closed security scan status, and `launchpad.board-tab/v1` schema diagnostics without modifying the live board snapshot or `$BOARD_STATE_DIR`.
   - If `dry_run` fails or is `rejected`, inspect `run.error_code`, `run.error_message`, `run.preview.schema_errors`, and `run.log_excerpt`, fix the script via `board.extension.save` (or test via `draft`), and re-run `dry_run` until `status === "succeeded"`.
6. **Publish and report direct links**
   - Once `dry_run` succeeds and the project's public board is enabled, call `management_command` `board.extension.run` with `mode: "publish"`.
   - Report the published version, trigger schedule/webhooks, and the direct board link (`board_url`) plus console editor link (`#/projects/<id>/board`).
   - If a regression occurs later, roll back via `management_command` `board.extension.rollback` to any earlier immutable version.

## Project Computer Execution Contract

Collector scripts run in an isolated per-run workspace under `/workspace/tasks/<workspace_id>` (always read and write via the standard `BOARD_*` environment variables below rather than hardcoding workspace paths):

- `BOARD_REPO`: `owner/repo`
- `BOARD_EXT_SLUG`: extension slug
- `BOARD_RUN_MODE`: `publish` or `dry_run`
- `BOARD_TRIGGER_JSON`: JSON metadata (`kind`, `event`, `workflow`, `branch`, `run_id`, `sha`, etc.)
- `BOARD_PREV_DIR`: read-only copy of the previous published public outputs for this extension
- `BOARD_STATE_DIR`: persistent private incremental state directory (never served over HTTP; persisted only on `publish`)
- `BOARD_OUT_DIR`: public output directory (must contain `tab.json` in `declarative` mode; optional `pages/*.html` when an independent board origin is configured)
- `BOARD_REPO_DIR`: read-only default-branch checkout (only populated when `runtime.checkout_default_branch: true`)

Narrow runtime grants:

- **Secret environment** (`runtime.secret_environment`): single read-only environment via short-lived `rsec_…` token. Inside the script, invoke helpers with `bot-secret run <env> -- python3 ...` or read one key via `bot-secret get <env> <VAR>`. Never hardcode secrets in scripts.
- **SSH targets** (`runtime.ssh_target_aliases`): explicit list of verified SSH aliases via short-lived `rsg_…` grant.
- **GitHub read** (`runtime.github_read: true`): short-lived read-only installation token injected as `GITHUB_TOKEN` (with `GITHUB_API_URL`) on GitHub App repositories only; revoked immediately when the run finishes.

## Security Rules (Fail-Closed)

- **Never embed secrets, tokens, or private keys** in extension source files, `entry_command`, or `$BOARD_OUT_DIR` outputs.
- **Never write presigned cloud URLs** (`AWSAccessKeyId`, `Signature`, `X-Amz-Signature`, `X-Obs-Signature`, `OSSAccessKeyId`, `q-signature`, Azure SAS `sv`+`sig`) into public outputs — download and aggregate data inside the collector instead, and link only to safe public URLs (such as GitHub Actions runs) or relative `./apps/<slug>/pages/*.html` reports.
- **Keep active web documents out of `$BOARD_OUT_DIR` root**: `.html`, `.js`, `.svg`, `.xml` under `$BOARD_OUT_DIR` root are blocked; static sub-app files belong under `app/` in the extension bundle and generated HTML reports belong under `$BOARD_OUT_DIR/pages/` (independent board origin required).
- **Respect permissions**: only a project administrator's or super administrator's personal management assistant (`config.write`) can run public-board management queries or `board.*` write commands; collaborators without `config.write` and Feishu group assistants are always denied.
