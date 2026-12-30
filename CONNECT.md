# Connect Your AI to Mycelial Brain

## How It Works

Mycelial Brain gives your AI agent persistent memory via the Model Context Protocol (MCP). When connected, the AI can:

- Search your knowledge base before answering
- Recall your preferences, projects, and history
- Maintain context across sessions and agents
- Write new memories back to the brain

## Self-Hosted Setup

### 1. Deploy the Server

```bash
git clone https://github.com/STIM-Protocol/mycelial-brain-mcp.git
cd mycelial-brain-mcp
npm install

export GCS_BUCKET_NAME=your-brain-bucket
export MCP_AUTH_TOKEN=generate-a-secure-token

npm start
```

Or deploy to Cloud Run:

```bash
npm run deploy
```

### 2. Connect Claude Desktop

Add to your Claude Desktop config (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS):

```json
{
  "mcpServers": {
    "mycelial-brain": {
      "url": "http://localhost:8080/mcp",
      "headers": {
        "Authorization": "Bearer your-token-here"
      }
    }
  }
}
```

### 3. Connect Other MCP-Compatible Agents

Any agent that supports MCP HTTP transport can connect:

```json
{
  "mcpServers": {
    "mycelial-brain": {
      "url": "https://your-deployment-url/mcp",
      "headers": {
        "Authorization": "Bearer your-token-here"
      }
    }
  }
}
```

## Hosted Option

Prefer a managed endpoint? [myceliate.cv](https://myceliate.cv) provides:

- Per-user MCP endpoint at `https://myceliate.cv/mcp/your-username`
- One-click .mcpb bundle download for Claude Desktop
- Dashboard with full-text search
- No infrastructure to manage

Sign up at [myceliate.cv/onboarding](https://myceliate.cv/onboarding).

## Available Tools (v3.7.0)

| Tool | Input | Output |
|------|-------|--------|
| `brain_ping` | `check_storage` (boolean, optional) | Server liveness, cache size, GCS latency |
| `brain_search` | `query` (string), `limit` (number) | Scored results with path, tags, status, preview, metadata (excludes hidden and reserved) |
| `brain_read` | `path` (string, e.g. `doc-42`, `canon/start-here`) | Document text in `content[0].text` plus `meta` and `resolved_from` (follows `moved_to` up to 5 hops and `bodhi/` read alias) |
| `brain_write` | `content` (string), `tags` (array), `path` (optional), `title`, `summary`, `status`, `superseded_by`, `pinned`, `visibility`, `starter_order`, `moved_to`, `hidden`, `overwrite` | Confirmation with saved path and metadata |
| `brain_update` | `path` (string), optional `content`, `title`, `summary`, `tags`, `status`, `superseded_by`, `pinned`, `visibility`, `starter_order`, `expected_updated`, `revision_summary` | Saves hidden pre-write revision snapshot under `_revisions/`, then overwrites with optimistic concurrency |
| `brain_revisions` | `path` (string), optional `revision_id` | Lists revision metadata newest first, or returns one full revision snapshot |
| `brain_restore_revision` | `path` (string), `revision_id` (string) | Saves current state as a new revision, then restores the target revision without deleting history |
| `brain_rename` | `old_path` (string), `new_path` (string) | Refuses target collisions, writes active `new_path`, archives `old_path` with `superseded_by` and `moved_to` |
| `brain_list` | `limit` (max 500 or `'all'`), `offset`, `page`, `prefix`, `status`, `pinned`, `include_hidden`, `sort` (`pinned`, `updated`, `path`), `flat` | Paginated metadata list with `total_count`, `active_count`, `has_more` (no full content) |
| `brain_verify` | none | Sequential counter health, max doc id, orphans, reserved slots, drift flag |
| `stim_write` | `content`, `namespace`, `author` | Confirmation with saved path |
| `log_outcome` | `action_doc`, `action_summary`, `outcome`, `outcome_type`, `date`, optional metadata | Appends outcome entry to action doc |
| `brain_vault_write` | `vault`, `path`, `content`, `tags` (requires `X-Guardian-Source`) | Writes guardian-synced vault doc |

## Environment Variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `GCS_BUCKET_NAME` | Yes | `mycelial-brain-storage` | Google Cloud Storage bucket for documents |
| `MCP_AUTH_TOKEN` | Yes | (unset fails closed with HTTP 503) | Bearer token required for authentication |
| `PORT` | No | `8080` | Server port |

## Troubleshooting

**"Connection refused"**
- Ensure the server is running: `npm start`
- Check the port: `curl http://localhost:8080/health`

**"Unauthorized"**
- Verify your `MCP_AUTH_TOKEN` matches the Bearer token in your agent config

**"No results found"**
- The brain is empty. Use `brain_write` to seed documents first.

**"bucket not found"**
- Verify `GCS_BUCKET_NAME` and that your service account has access.
