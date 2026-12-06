---
name: public-board-customization
description: Configure a project's public status board, maintain project-level independent board scripts ($BOARD_SCRIPTS_DIR), configure custom static-site tabs (hosted on the independent public-board origin), provision missing secret placeholders, validate builds via dry_run, and publish safely. Use whenever an administrator asks to customize public board tabs, thresholds, branch lines, static documentation/report sites, or external metric collectors.
---

# Public Board Customization

Project public boards in launchpad use a single hybrid model: the 4 built-in repository tabs (`overview`, `issues`, `prs`, `ci`) plus any number of custom static-site tabs (`slug`, up to 24 per project) built deterministically inside the project computer (zero LLM tokens per build) and hosted at `/boards/<owner>/<repo>/apps/<slug>/` on the independent public-board origin. All configuration lives in the control plane — never propose `.bot/` repository config overrides or external push endpoints.

## Workflow

Follow these steps in order whenever customizing a repository's public board:

1. **Inspect current state first**
   - Call `management_query` with `get_board_config` to read public visibility (`board.enabled`, `board.state`), `board_origin.origin` (an independent public-board domain is **required** before any public board or static tab can be enabled, collected, published, or served), current `config` (`branch_lines`, thresholds, `internal_contributors`, `builtin_tabs`), and the project `revision`.
   - Call `management_query` with `list_board_scripts` to inspect files in the project-level independent board scripts directory (`$BOARD_SCRIPTS_DIR`), `read_board_script` (`path`) to read any existing script, `list_board_data` / `read_board_data` to inspect project board data files (`$BOARD_DATA_DIR`), and `list_board_oidc_rules` / `list_board_oidc_uploads` to inspect GitHub Actions OIDC upload rules and recent CI uploads.
   - Call `management_query` with `list_board_extensions` (and `get_board_extension` for a specific `slug`) to inspect existing custom static-site tabs, build commands, output dirs, routing modes, triggers, and last run status.
   - If `board_origin.origin` is `null`, inform the administrator that a super administrator must first configure an independent HTTPS public-board domain under Global Settings → Public Access (`#/settings/access`) or via `BOT_PUBLIC_BOARD_ORIGIN` before public boards or custom static-site tabs can be enabled or published (maintaining scripts, disabled drafts, and `dry_run` are still allowed).
   - If the build needs external credentials (such as OBS/S3 read-only keys), call `list_project_secrets` to inspect available environments. Verified SSH target aliases are managed in the console under Project Settings → Machine (`#/projects/<id>/machine`) — confirm the alias with the administrator before binding `runtime.ssh_target_aliases`.
2. **Provision missing credentials safely (never ask for raw secrets in chat)**
   - If a required secret environment (for example `board-obs`) or variable is missing, call `management_command` `project_secrets.add` with `value: null` (placeholder) and `is_secret: true` for sensitive keys (or plain value for non-secret endpoints/buckets).
   - Direct the administrator to the returned `configuration_url` (`#/projects/<id>/secrets`) to fill in secret values securely in the console, and pause before running live builds against that environment.
3. **Update basic board settings when requested**
   - Use `management_command` `board.settings.update` for `title_label`, `stale_days`, `review_sla_days`, `pr_idle_days`, `branch_lines`, `internal_contributors`, or `builtin_tabs`.
   - Note: enabling or disabling overall public visibility is an explicit console action with a confirmation dialog for human project administrators (`config.write`) and super administrators under Project Settings → Members & Integrations → Public Board (`#/projects/<id>/members?tab=board`, legacy `#/projects/<id>/board`); `board.settings.update` never changes visibility. Configuring the independent public-board domain itself remains super-admin only.
4. **Maintain independent board scripts when build logic should stay outside the Git repository**
   - Scripts that should not be committed into the code repository (e.g., private OBS/S3 collectors, HTML/chart report generators, or wrapper scripts) belong in the project's independent board scripts directory via `board.script.save` (`path`, `content`, optional `encoding: "utf8" | "base64"`, optional `executable: true`) and `board.script.delete` (`path`).
   - Limits: up to 200 files, 1 MiB per file, 16 MiB total per project. The directory is stored on the control plane, never mounted into daily project computers, and never mixed into `../notes/`. During a static-tab build, it is injected read-only as `$BOARD_SCRIPTS_DIR`.
   - When the static site already lives in the repository (e.g., Vite, VitePress, Docusaurus, MkDocs, Sphinx, or a repo build script), invoke the repo's own build command directly (working directory is `$BOARD_REPO_DIR`) and point `output_dir` to the relative build output folder (for example `dist` or `docs/.vitepress/dist`).
   - When data originates from GitHub Actions workflows (e.g., E2E, benchmarks, nightly metrics), prefer configuring a scoped **GitHub Actions OIDC upload rule** via `board.oidc_rule.save` (binding exact `workflow`, trusted `refs`, non-PR `events`, optional `environment`, `path_prefix`, and `trigger_extensions`) instead of storing long-lived credentials in GitHub Secrets. Workflows push data to `PUT /api/board-ingest/v1/files/<path>` or `POST /api/board-ingest/v1/uploads` using a short-lived OIDC JWT (`id-token: write`), landing in `$BOARD_DATA_DIR` (up to 2,000 files, 10 MiB/file, 100 MiB total; fail-closed scanned, never executable). Admins can also seed or clean up files via `board.data.save` / `board.data.delete`.
5. **Create or update the custom static-site tab**
   - Confirm `board_origin.origin` is configured before setting `enabled: true`. If not configured yet, guide the super admin to configure an independent public-board domain first or save the tab with `enabled: false` so you can validate it with `dry_run`.
   - Save via `management_command` `board.extension.save` with:
     - `slug`: `^[a-z0-9][a-z0-9-]{0,31}$` (never `overview`/`issues`/`prs`/`ci`)
     - `title`: 1–64 chars
     - `command`: deterministic shell command executed with `cwd = $BOARD_REPO_DIR` (e.g., `python3 "$BOARD_SCRIPTS_DIR/build.py"` or `npm ci && npm run build -- --base="$BOARD_BASE_PATH"`)
     - `output_dir`: optional relative directory inside `$BOARD_REPO_DIR` (e.g., `dist`); omit or set `null` to collect from `$BOARD_OUT_DIR`
     - `routing_mode`: `"static"` (default; serves directory `index.html` and root `404.html` with HTTP 404) or `"spa"` (extensionless missing paths fall back to root `index.html`)
     - `triggers`: optional `webhooks` (`workflow_run`, `push` with optional `paths` glob filters like `["docs/**", "web/**"]`, `release`), optional `schedule` (`cron` + `timezone`), and `cooldown_ms`
     - `runtime`: `timeout_seconds` (10–900), optional `secret_environment`, `ssh_target_aliases`, `github_read`, and `max_output_bytes` (up to 50 MiB for project admins, 200 MiB for super admins)
6. **Always verify with `dry_run` before publishing**
   - Call `management_command` `board.extension.run` with `mode: "dry_run"` (optionally passing `draft: { command, output_dir, routing_mode, runtime }` to test edits before saving).
   - `dry_run` checks out the trusted default branch, mounts `$BOARD_SCRIPTS_DIR` read-only, runs the command in an isolated project-computer workspace, verifies root `index.html`, file count (≤ 5,000), size limit, allowed static extensions, and fail-closed secret/presigned-URL scanning, and returns redacted logs plus a file manifest preview without touching the live site or `$BOARD_STATE_DIR`.
   - If `dry_run` fails or is `rejected`, inspect `run.error_code`, `run.error_message`, and `run.log_excerpt`, fix the script or tab config, and re-run `dry_run` until `status === "succeeded"`.
7. **Publish and report direct links**
   - Once `dry_run` succeeds, `board_origin.origin` is configured, and the project's public board is enabled, call `management_command` `board.extension.run` with `mode: "publish"`.
   - Report the published file count, trigger configuration, direct board link (`board_url`), and console link (`#/projects/<id>/board`).

## Build Execution Contract

Every build runs inside an isolated per-run workspace on the project computer with `cwd = $BOARD_REPO_DIR` (clean checkout of the repository's trusted default branch). Always use the standard `BOARD_*` environment variables instead of hardcoding paths:

- `BOARD_REPO_DIR`: clean checkout of the repository's trusted default branch (also the initial `cwd`)
- `BOARD_SCRIPTS_DIR`: read-only copy of the project's independent board scripts directory (executable bits preserved)
- `BOARD_DATA_DIR`: read-only, non-executable copy of the project's board data storage directory (populated via GitHub Actions OIDC ingest or admin uploads; up to 2,000 files / 100 MiB total)
- `BOARD_OUT_DIR`: default output directory collected when `output_dir` is omitted (must contain `index.html` at its root)
- `BOARD_BASE_PATH`: hosted base path `/boards/<owner>/<repo>/apps/<slug>/` (use for Vite/SPA `base` or relative asset URLs)
- `BOARD_CACHE_DIR`: persistent per-project build cache directory (`/workspace/.board-build-cache/<repo_id>`) reused across runs (e.g., npm/pnpm/pip/vite caches)
- `BOARD_STATE_DIR`: persistent private incremental state directory (never served over HTTP; persisted only on `publish`)
- `BOARD_PREV_DIR`: read-only snapshot of the previously published static site for this tab
- `BOARD_REPO`: `owner/repo`
- `BOARD_EXT_SLUG`: tab slug
- `BOARD_RUN_MODE`: `publish` or `dry_run`
- `BOARD_TRIGGER_JSON` / `BOARD_TRIGGER_FILE`: trigger context JSON (`kind`, `event`, `workflow`, `branch`, `changed_files`, `run_id`, `sha`, etc.)

Narrow runtime grants:

- **Secret environment** (`runtime.secret_environment`): single read-only environment via short-lived `rsec_…` token. Invoke helpers via `bot-secret run <env> -- python3 ...` or read a key via `bot-secret get <env> <VAR>`. Never hardcode secrets in scripts or commands.
- **SSH targets** (`runtime.ssh_target_aliases`): explicit list of verified SSH aliases via short-lived `rsg_…` grant.
- **GitHub read** (`runtime.github_read: true`): routes read-only repository API calls through the control plane's **unified GitHub gateway & quota pool** on GitHub App repositories only. Inside the build script, **always** send GitHub API requests to `$GITHUB_API_URL` (alias `$BOT_GITHUB_API_URL`) with `Authorization: Bearer $GITHUB_TOKEN` (also exported as `GH_TOKEN`) instead of hardcoding `https://api.github.com` — the real installation token never enters the container, all requests share platform pacing & rate-limit protection, and calls work even when container egress is disabled. To conserve the shared GitHub quota pool, prefer `$BOARD_DATA_DIR` (GitHub Actions OIDC ingest) and `$BOARD_STATE_DIR` incremental caching whenever they satisfy the requirement, and only enable `runtime.github_read: true` when live GitHub API reads are genuinely needed.

## Static Site Hosting & Embedding Notes

- Custom static-site tabs are hosted at `/boards/<owner>/<repo>/apps/<slug>/` on the independent public-board origin and embedded in a same-origin adaptive `<iframe>` inside the single-repo board shell.
- **Zero-intrusive height sync**: the parent shell automatically observes the iframe's `document.body` via `ResizeObserver` and resizes the iframe (`240..20000` px). Static sites built by Vite, Docs generators, or plain HTML/JS require no special bridge code.
- **Optional postMessage bridge**: interactive apps that want explicit height or URL hash sync may post `{ type: "board:resize", slug, height }` or `{ type: "board:hash", slug, hash, push?: boolean }` to `window.parent.postMessage(..., location.origin)`, and listen for parent `{ type: "board:hash", hash }` messages.
- **Allowed static asset extensions**: `.html`, `.htm`, `.css`, `.js`, `.mjs`, `.json`, `.txt`, `.csv`, `.md`, `.xml`, `.webmanifest`, `.svg`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.ico`, `.avif`, `.woff`, `.woff2`, `.ttf`, `.otf`, `.wasm`. Source maps (`.map`), archives (`.zip`, `.tar`, `.gz`), and opaque binaries are rejected.

## Security Rules (Fail-Closed)

- **Never embed secrets, tokens, or private keys** in board scripts, `command`, or build outputs.
- **Never write presigned cloud URLs** (`AWSAccessKeyId`, `Signature`, `X-Amz-Signature`, `X-Obs-Signature`, `OSSAccessKeyId`, `q-signature`, Azure SAS `sv`+`sig`) into static outputs — download and aggregate data during build instead, and link only to safe public URLs or relative assets inside the static site.
- **Keep `output_dir` inside `$BOARD_REPO_DIR`**: relative paths with `..` or symlinks escaping the checkout are rejected.
- **Respect permissions**: only a project administrator's or super administrator's personal management assistant (`config.write`) can run public-board management queries or `board.*` write commands; collaborators without `config.write` and Feishu group assistants are always denied.
