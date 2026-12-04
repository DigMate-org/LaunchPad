# `launchpad.board-tab/v1` Reference

In `declarative` mode, the collector script writes `$BOARD_OUT_DIR/tab.json` conforming strictly to `launchpad.board-tab/v1`. Invalid documents are rejected fail-closed before publication.

## Top-Level Document

```json
{
  "schema": "launchpad.board-tab/v1",
  "generated_at": "2026-12-04T04:00:00Z",
  "summary": "Optional summary text (<= 2000 chars)",
  "filters": [
    {
      "id": "branch",
      "label": "Branch",
      "options": ["main", "release/1.2"],
      "default": "main"
    }
  ],
  "sections": []
}
```

- `schema`: required literal `"launchpad.board-tab/v1"`.
- `generated_at`: required valid ISO-8601 timestamp string.
- `summary`: optional string (`<= 2000` chars).
- `filters`: optional array of `0..20` filter definitions (`id` matches `^[a-z0-9][a-z0-9_-]{0,31}$`, `label` `1..80` chars, `options` `1..100` non-empty strings, optional `default` included in `options`).
- `sections`: required array of `0..50` section objects. Each section requires:
  - `id`: unique within the document, matches `^[a-z0-9][a-z0-9_-]{0,63}$`.
  - `type`: one of `kpi_strip`, `timeseries`, `matrix`, `grouped_table`, `breakdown_tree`.
  - `title`: `1..160` chars.
  - `description`: optional, `<= 1000` chars.
  - `filter_values`: optional object mapping filter IDs to a matching option string or array of option strings. Sections without `filter_values` are always shown.

## Section Types

### 1. `kpi_strip`

- `items`: `1..24` objects:
  - `label` (required, `1..80` chars)
  - `value` (required, string `<= 80` chars or finite number)
  - `unit` (optional, `<= 24` chars, e.g. `"%"`, `"/5"`, `"ms"`)
  - `delta` (optional, `<= 48` chars, e.g. `"+2.8%"`)
  - `tone` (optional: `"good" | "warn" | "bad" | "neutral"`)
  - `detail` (optional, `<= 500` chars)
  - `url` (optional safe public URL)

### 2. `timeseries`

- `x_labels`: `0..366` strings (`1..64` chars each).
- `series`: `1..16` objects:
  - `name` (required, `1..80` chars)
  - `values` (required array of finite numbers or `null`, exact length equal to `x_labels.length`)
  - `unit` (optional, `<= 24` chars)
  - `tone` (optional: `"good" | "warn" | "bad" | "neutral"`)
- `runs`: optional array (exact length equal to `x_labels.length`) of `null` or `{ conclusion?, sha?, detail?, url? }`.

### 3. `matrix`

- `columns`: `0..120` column header strings (`1..64` chars each).
- `rows`: `0..500` objects:
  - `group` (optional, `<= 120` chars)
  - `name` (required, `1..200` chars)
  - `meta` (optional, `<= 200` chars)
  - `cells`: array (exact length equal to `columns.length`) of `null` or `{ status?, text?, detail?, url? }`:
    - `status`: `"pass" | "fail" | "warn" | "skip" | "unknown" | "neutral"`
    - `text`: optional `<= 64` chars
    - `detail`: optional `<= 1000` chars (shown in hover tooltip and click-to-open detail drawer)
    - `url`: optional safe public URL

### 4. `grouped_table`

- `groups`: `0..50` objects:
  - `name` (required, `1..120` chars)
  - `tone` (optional: `"good" | "warn" | "bad" | "neutral"`)
  - `columns`: `1..20` column header strings (`1..80` chars each)
  - `rows`: `0..1000` arrays of length `columns.length`; each cell is `null`, boolean, finite number, string (`<= 500` chars), or `{ text, url?, tone?, detail? }`.

### 5. `breakdown_tree`

- `metrics`: `1..12` metric definitions, each either a string ID (`1..48` chars) or `{ id, label, unit? }` (setting `unit: "%"` renders percentage progress bars for `0..100` numeric values).
- `entries`: recursive array (max depth `12`, max `5000` total nodes) of:
  - `path` (required, `1..300` chars)
  - `label` (optional, `<= 160` chars)
  - `tone` (optional)
  - `url` (optional safe public URL)
  - `values`: object mapping declared metric IDs to finite number, string (`<= 64` chars), or `null`
  - `children`: optional nested array of entry objects

## Triggers & Limits

- **Webhooks** (`triggers.webhooks`, up to 10 rules):
  - `{ "event": "workflow_run", "action": "completed", "workflow": "nightly-e2e.yml", "branch": "main", "conclusions": ["success", "failure"] }`
  - `{ "event": "push", "branch": "main" }`
  - `{ "event": "release", "action": "published" }`
- **Schedule** (`triggers.schedule`): `{ "cron": "30 2 * * *", "timezone": "Asia/Shanghai" }` or `null`.
- **Cooldown** (`triggers.cooldown_ms`): `0..86400000` ms (default `300000` ms).
- **Runtime limits**:
  - `timeout_seconds`: `10..900` (default `180`).
  - `max_output_bytes`: default `20 MiB` (project admin max `20 MiB`, super admin max `100 MiB`); max `500` output files.
  - Extension source bundle: `1..128` files, single file `<= 1 MiB`, total bundle `<= 8 MiB`.

## Incremental Collection Pattern

Store cursors or raw run history in `$BOARD_STATE_DIR/cursor.json` (private, never served) or read the previous published summary from `$BOARD_PREV_DIR/tab.json`, fetch only newly completed runs/objects, and write the complete fresh `$BOARD_OUT_DIR/tab.json` atomically.
