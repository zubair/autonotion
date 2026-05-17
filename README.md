<div align="center">

# AutoNotion

**The night shift for Notion. Turn any template into a populated, auto-synced workspace — without writing a line of per-template code.**

[![Built on Notion Workers](https://img.shields.io/badge/Built%20on-Notion%20Workers-000000?logo=notion&logoColor=white)](https://developers.notion.com)
[![API](https://img.shields.io/badge/Notion%20API-2026--03--11-blue)](https://developers.notion.com/reference/intro)
[![Claude](https://img.shields.io/badge/Powered%20by-Claude%20Sonnet%204.6-D97757)](https://www.anthropic.com/claude)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

[**Why AutoNotion**](#why-autonotion) · [**How it works**](#how-it-works) · [**Capabilities**](#capabilities) · [**Sources**](#source-registry) · [**Quickstart**](#quickstart) · [**Architecture**](#architecture)

</div>

---

## Why AutoNotion

Notion ships with **30,000+ public templates**. Every duplicate starts blank — the slowest, least rewarding part of adoption. Teams stare at empty CRMs, project plans, and tech specs that should have populated themselves.

AutoNotion closes that gap. It's a Notion Custom Agent + Worker that:

- **Generates** new databases and multi-database workspaces from one sentence
- **Hydrates** any duplicated template by introspecting its schema at runtime and filling embedded databases + prose blocks from real data
- **Syncs** registered templates on a 30-minute heartbeat, posting markdown summary comments with per-database counts and gap lists

One internal connection. **28 capabilities. 7 sources.** No per-template code. Built natively on Notion's new Workers + Custom Agents infrastructure — not a plugin.

---

## How it works

Three composable flows, all triggered by a single `@mention`:

### 1 · Generate

```text
@AutoNotion build me a freelance design studio
```

Claude designs a hub page plus 3–4 linked databases (Clients, Projects, Invoices, Time Tracking), each with Claude-authored schemas and 5–8 sample rows. The worker auto-creates **Board views** for status props, **Calendar views** for dates, and **Timeline views** when start/end-date pairs exist. Cover images and emoji icons are picked per database.

### 2 · Hydrate

```text
@AutoNotion fill this CRM from my Gmail
@AutoNotion populate this tech spec from exa:notion agents 2026
@AutoNotion pull last week's meetings into this action tracker
```

The worker introspects the target page (recursively walking columns, toggles, and synced blocks), infers the template's purpose via Claude, fetches from the chosen source, and writes schema-conformant rows. Prose-heavy templates (PRDs, design docs) are filled block-by-block via per-block contract extraction.

Re-runs are **idempotent** via a three-tier upsert: persisted page-id mapping → URL property fallback → exact title fallback.

### 3 · Sync

```text
@AutoNotion keep this synced
```

Registers the template in a sync-configs database. The worker's `hydrateAll` runs every 30 minutes, re-hydrating every active config against the latest source data. Each run posts a markdown summary comment that @-mentions the workspace owner with per-DB counts and property gaps.

---

## Capabilities

24 user-facing tools, 1 scheduled sync, 2 webhooks, 1 OAuth flow. All accessible via the Custom Agent's @-mention interface.

<table>
<tr>
<th align="left">Generative (5)</th>
<th align="left">Inspect / Read (10)</th>
</tr>
<tr>
<td>

- `generateDatabase`
- `generateWorkspace`
- `addDatabaseToPage`
- `applyTemplateToPage`
- `applyDatabaseTemplate`

</td>
<td>

- `inspectPage`
- `inspectPageBlocks`
- `extractTemplateSchema`
- `inferBlockContent`
- `readPageMarkdown`
- `listDatabaseTemplates`
- `listDatabaseViews`
- `queryView`
- `getWorkerInfo`
- *(plus source registry advertisement)*

</td>
</tr>
<tr>
<th align="left">Write (4)</th>
<th align="left">Sync lifecycle (6) + Scheduled / Event (4)</th>
</tr>
<tr>
<td>

- `hydrateTemplate`
- `hydratePageBody`
- `applyBlockContent`
- `editPageMarkdown`

</td>
<td>

- `setupConfigsDb`, `setupSync`, `runSyncNow`
- `pauseSync`, `resumeSync`, `deleteSync`
- `hydrateAll` *(30-min scheduled sync)*
- `onNotionEvent` *(HMAC-verified webhook)*
- `hydrateWebhook` *(external trigger)*
- `googleAuth` *(OAuth — Gmail)*

</td>
</tr>
</table>

---

## Source registry

| Source | Identifier | Auth | Best for |
|---|---|---|---|
| **Exa** web search | `exa:<query>` | `EXA_API_KEY` | Research, reading lists, competitor tracking |
| **Firecrawl** | `firecrawl:<url>` / `firecrawl-crawl:<url>` | `FIRECRAWL_API_KEY` | Tech specs, PRDs, documentation mirrors |
| **Docs crawler** | `docs:<root_url>` | none | Plain HTML site walks |
| **Gmail** (OAuth) | `gmail` / `gmail:<query>` | Google OAuth | CRMs, sales pipelines, contacts |
| **AI Meeting Notes** | `meeting-notes:<page_url>` | inherits connection | Action trackers, 1:1 logs, decision records |
| **Inline (MCP bridge)** | `inline:<labeled_records>` | none | Any source the agent can reach via Notion MCP — Slack, GitHub, Linear, HubSpot, Stripe, Sentry, etc. |
| **Mantics Core build graph** | `mantics-build-graph:<id>` | `MANTICS_API_TOKEN` | Engineering roadmaps, build plans |

Adding a new source is a single file in `src/lib/sources/` plus one `registerSource()` call.

---

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│  Notion Custom Agent (24/7 surface, @-mentioned by users)       │
│  • Routing playbook (CUSTOM_AGENT_SETUP.md §5)                  │
│  • Web search + Notion MCP for inline: bridge to any SaaS       │
└──────────────┬──────────────────────────────────────────────────┘
               │ tool calls
               ▼
┌─────────────────────────────────────────────────────────────────┐
│  core-worker (Notion Worker SDK, Node 22+, TypeScript)          │
│                                                                 │
│  Inspect      → recursive block walk, schema introspection      │
│  Purpose      → Claude tool-call → template-type + fill plan    │
│  Sources      → 7 pluggable adapters → labeled record streams   │
│  Generate     → Claude row generation per data-source schema    │
│  Write        → Notion API pass-through, parallel batches,      │
│                 3-tier idempotent upsert                        │
│  Sync         → setupSync → Sync Configs DB → hydrateAll cron   │
│  Comment      → markdown sidebar summary w/ @-mention           │
└──────────────┬──────────────────────────────────────────────────┘
               │ Notion REST API (version 2026-03-11)
               ▼
┌─────────────────────────────────────────────────────────────────┐
│  Notion workspace                                               │
└─────────────────────────────────────────────────────────────────┘
```

**Key invariants:**

- Worker holds zero per-template state. Schemas are introspected at runtime.
- Claude system prompts enforce: no invented data, no new select options, stable titles for cross-run upsert, source IDs copied verbatim.
- Writes are idempotent. Re-running a sync upserts via stored mapping → URL prop → exact title (in that order).
- Scheduled `hydrateAll` runs in-process without LLM. Tool-mediated hydration runs Claude.

---

## Quickstart

```bash
# Prerequisites: Node 22+, npm 10.9.2+, ntn CLI logged in, Anthropic API key

git clone https://github.com/zubair/autonotion.git
cd autonotion
npm install

# Configure env
cat > .env <<EOF
ANTHROPIC_API_KEY=sk-ant-...
NOTION_API_TOKEN=secret_...      # internal Notion connection
EXA_API_KEY=...
FIRECRAWL_API_KEY=...
GOOGLE_CLIENT_ID=...             # optional — Gmail source
GOOGLE_CLIENT_SECRET=...
OWNER_USER_ID=...                # optional — @-mentions you in sync comments
NOTION_WEBHOOK_SECRET=...        # optional — HMAC-verifies onNotionEvent
EOF

# Verify + deploy
npm run check
ntn workers deploy
ntn workers env push             # pushes .env to deployed worker

# (optional) authorize Gmail
ntn workers oauth start googleAuth

# Wire the agent (one-time Notion-UI paste)
# See CUSTOM_AGENT_SETUP.md for the full identity + instructions block.
```

Once the agent is wired, point it at any page you've shared with the **internal connection** and @-mention it.

---

## Demo paths

| Flow | Prompt | Outcome |
|---|---|---|
| **Cold generation** | `@AutoNotion make me a content calendar on this page` | New DB with 6 properties, Board+Calendar views, 5 sample rows in <30s |
| **Hub generation** | `@AutoNotion build a freelance business setup` | Hub page + 4 linked DBs, each with auto-views and seed data in <90s |
| **Source hydration** | `@AutoNotion fill this CRM from my Gmail` | Embedded DB(s) populate with real records, gap callout for missing props, sidebar comment |
| **Recurring sync** | `@AutoNotion keep this synced` | Sync Configs row written; 30-min `hydrateAll` keeps it fresh |
| **MCP bridge** | `@AutoNotion pull my GitHub issues and fill this engineering tracker` | Agent uses Notion MCP for GitHub, pipes records as `inline:` source, worker hydrates |
| **Template clone + fill** | `@AutoNotion duplicate this template and fill it from exa:<query>` | Agent uses MCP `notion-duplicate-page`, worker hydrates the clone |

End-to-end smoke: [`demo.sh`](./demo.sh) (preflight → inspect → markdown → generate → hydrate → sync).

---

## Custom Agent setup

Step-by-step wiring instructions, the full §5 routing block to paste into the agent's Instructions field, and the OUT OF SCOPE policy: [`CUSTOM_AGENT_SETUP.md`](./CUSTOM_AGENT_SETUP.md).

---

## Out of scope

Hard constraints (no workaround):

- File uploads via API — covers use external image URLs, icons use emoji
- Public-connection / Marketplace distribution — internal connection only
- Linked / wiki databases as data sources — Notion API limitation
- Resolved comments + starting new inline discussions — Notion API limitation
- Dashboard widget layout edits — config is read-only
- Inline binary editing of PDFs / images / file contents — no API surface
- True page duplication by the worker — agent uses Notion MCP's `notion-duplicate-page` then chains into AutoNotion's hydrate tools

Recoverable via the agent's Notion MCP (routed in the instructions playbook):

- Editing rows the user manually created (use `notion-update-page`)
- Combining records from multiple SaaS sources (concatenate into one `inline:` payload)
- Form view responses (query as regular database rows)
- AI Meeting Notes transcript edits (`notion-update-page` on the transcript block)

Full list: [`CUSTOM_AGENT_SETUP.md`](./CUSTOM_AGENT_SETUP.md) OUT OF SCOPE section.

---

## Project structure

```
.
├── src/
│   ├── index.ts                  ← worker entry, all capability registrations
│   └── lib/
│       ├── introspect.ts         ← recursive page walk, schema extraction
│       ├── purpose.ts            ← Claude purpose inference
│       ├── generateRows.ts       ← Claude row generation per DS schema
│       ├── generateDatabase.ts   ← schema design + sample-row gen + view creation
│       ├── createDefaultViews.ts ← Board / Calendar / Timeline auto-create
│       ├── writeRows.ts          ← pass-through writes + 3-tier upsert
│       ├── blockIdentify.ts      ← placeholder block walker
│       ├── blockExtractSchema.ts ← per-block contract extraction (Claude)
│       ├── blockInfer.ts         ← per-block content generation (Claude)
│       ├── blockApply.ts         ← pass-through block writes
│       ├── runComment.ts         ← markdown sync-summary comment poster
│       ├── syncConfigs.ts        ← Sync Configs DB auto-discovery + CRUD
│       ├── templateApply.ts      ← row-template listing + page creation
│       ├── schemaToJsonSchema.ts ← Notion-property → Claude-tool-schema
│       └── sources/              ← exa, firecrawl, docs, gmail, meeting-notes, inline, mantics
├── CUSTOM_AGENT_SETUP.md         ← Notion-UI wiring guide
├── SUBMISSION.md                 ← hackathon submission pitch + assets
├── demo.sh                       ← end-to-end smoke test script
├── workers.json                  ← deployed worker handle
├── package.json
└── README.md
```

---

## Tech stack

- **Notion Workers SDK** (`@notionhq/workers`, beta)
- **Notion API** `2026-03-11` via `@notionhq/client@5.21.0`
- **Claude Sonnet 4.6** via `@anthropic-ai/sdk@0.96`
- **TypeScript 5.8** strict, Node 22+
- **Sources:** Exa, Firecrawl, Notion AI, Google OAuth (Gmail)
- **Deployed via:** `ntn workers deploy`
- **Schedule:** server-side cron, 30-minute cadence

---

## Built by

**Aqsa Khan** and **Zubair Asgar** — [Bair Studio](mailto:zubair@bairisland.com). Small studio shipping AI-native productivity tooling for Notion.

Submission for the [Notion Developer Platform Hackathon](https://developers.notion.com) (May 16–17, 2026).

Contact: [zubair@bairisland.com](mailto:zubair@bairisland.com)

---

## License

MIT — see [LICENSE](LICENSE).
