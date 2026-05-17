# AutoNotion — Notion Developer Platform Hackathon submission

Built by [Bair Studio](mailto:zubair@bairisland.com) · May 16–17, 2026

---

## Pitch (one-liner)

**AutoNotion turns any of Notion's 30,000+ templates into a populated, auto-synced workspace. No per-template code. No manual data entry. The night shift for template adoption.**

## Pitch (paragraph)

Notion's template ecosystem is enormous, but every duplicate starts blank — the slowest, least-rewarding part of adoption. AutoNotion is a Custom Agent + Worker that introspects any template's schema at runtime, infers its purpose via Claude, and populates it from real data sources (Gmail, web search, Firecrawl, docs crawl, Notion AI meeting notes, MCP-piped sources via inline). One internal connection, 28 capabilities, 7 sources. The same worker hydrates a CRM from Gmail, a tech design doc from Exa, and a project plan from your meeting notes — without a line of per-template code. A 30-minute scheduled `hydrateAll` keeps every workspace continuously current.

## Differentiation (vs Notion-native MCP)

| Capability | Notion MCP | AutoNotion |
|---|---|---|
| Create database | ✅ | ✅ + Claude-designed schema + auto-views (Board/Calendar/Timeline) |
| Populate rows | ✅ manual | ✅ source-aware, schema-conformant, Claude-generated |
| Hydrate prose blocks | ❌ | ✅ per-block contracts via extractTemplateSchema → inferBlockContent |
| Recurring sync | ❌ | ✅ 30-min `hydrateAll` against registered configs |
| Source registry | ❌ | ✅ 7 sources, pluggable; agent can pipe MCP data via `inline:` |
| Idempotent upsert | ❌ | ✅ persisted page-id mappings + URL-prop fallback |
| Sync summary comments | ❌ | ✅ markdown comment with @-mention after each run |
| Duplicate template (REST) | ❌ | ❌ — agent uses Notion MCP `notion-duplicate-page`, then chains into our hydrate tools |

## 60-second demo script

```
[0:00–0:08]  Open a fresh page in Notion.
             @AutoNotion make me a job search workspace on this page.
[0:08–0:20]  Hub + 4 databases appear, each with Board, Calendar, Timeline views + 5 sample rows.
             Pan over the auto-views.
[0:20–0:30]  Switch to a duplicated public template (Tech Design Doc / Weekly Planner).
             @AutoNotion fill this from exa:notion agents 2026.
[0:30–0:45]  Embedded databases populate live. Sidebar comment appears with
             per-DB counts and an @-mention to you.
[0:45–0:55]  @AutoNotion keep this synced.
             Sync Configs row created. ntn workers sync status — HEALTHY.
[0:55–1:00]  Tag: "One worker. Every template. Forever fresh."
```

## Screenshot list (for gallery)

1. **Empty page → @-mention prompt** (intent)
2. **Generated workspace** — hub + 4 dbs with auto-views visible (Board tab highlighted)
3. **Hydrated CRM/TDD** — embedded database rows populated with real source data
4. **Sync summary comment** — sidebar markdown comment with @-mention, per-DB counts, gap list
5. **`ntn workers sync status`** terminal — HEALTHY status, last-run timestamps
6. **inspectPage output** — installed_sources block showing 6 OK / 1 env-gated

## Loom outline (2 min)

1. **Cold open (10s):** "Notion has 30,000 templates. Every duplicate starts empty. That's the gap."
2. **Generate (30s):** voice-over the workspace creation flow. Show auto-views.
3. **Hydrate (40s):** show the CRM filling from Gmail or Exa. Pan to sidebar comment.
4. **Sync (20s):** schedule + comment + healthy status.
5. **Architecture (15s):** 28 capabilities, 7 sources, pluggable, zero per-template code.
6. **Close (5s):** "One worker. Every template. Forever fresh."

## Tag-lines (drop-in for marketplace listing)

- "Any template. Any source. Any schedule. No code per template."
- "From blank duplicate to populated workspace in one @mention."
- "Notion's 30,000 templates × your real data, on a 30-minute heartbeat."

## Capabilities (28 total)

**Generative (5):** generateDatabase, generateWorkspace, addDatabaseToPage, applyTemplateToPage, applyDatabaseTemplate

**Read / Inspect (10):** inspectPage, inspectPageBlocks, extractTemplateSchema, inferBlockContent, readPageMarkdown, listDatabaseTemplates, listDatabaseViews, queryView, getWorkerInfo, (+source registry advertisement via inspectPage)

**Write (4):** hydrateTemplate, hydratePageBody, applyBlockContent, editPageMarkdown

**Sync lifecycle (5):** setupConfigsDb, setupSync, runSyncNow, pauseSync, resumeSync, deleteSync

**Scheduled + Event (4):** hydrateAll (sync, 30m), onNotionEvent (webhook, sig-verified), hydrateWebhook (external trigger), googleAuth (oauth)

## Source registry (7 sources)

| Source | Identifier | Auth | Status |
|---|---|---|---|
| Exa web search | `exa:<query>` | EXA_API_KEY | ✅ live |
| Firecrawl | `firecrawl:<url>` / `firecrawl-crawl:<url>` | FIRECRAWL_API_KEY | ✅ live |
| Docs crawler | `docs:<root_url>` | none | ✅ live |
| Gmail | `gmail` / `gmail:<query>` | Google OAuth | ✅ live (just authorized) |
| Notion AI Meeting Notes | `meeting-notes:<page_url>` | inherits connection access | ✅ live |
| Inline (MCP bridge) | `inline:<labeled_records>` | none | ✅ live |
| Mantics Core build graph | `mantics-build-graph:<id>` | MANTICS_API_TOKEN | ⏸️ env-gated (intentional skip — extensibility proof) |

## Tech stack

- Notion Workers SDK (`@notionhq/workers`)
- `@notionhq/client` 5.21.0
- Notion API version `2026-03-11`
- Claude Sonnet 4.6 (`@anthropic-ai/sdk`)
- TypeScript strict, Node 22+
- Deployment: `ntn workers deploy`
- Schedule: `hydrateAll` every 30 minutes
- Internal connection scoped to Bair Island workspace

## What's OUT OF SCOPE

13-item list in [`CUSTOM_AGENT_SETUP.md`](./CUSTOM_AGENT_SETUP.md). Highlights:

- File uploads (covers use Unsplash externals; icons use emoji)
- Public connection / Marketplace distribution (internal connection only)
- Linked / wiki databases (Notion API limitation)
- Resolved comments + new inline discussions (Notion API limitation)
- Dashboard widget layout edits (config is read-only)
- True page duplication via worker (Notion REST has no endpoint — agent uses MCP)

## Contact

- **Builders:** Aqsa Khan + Zubair Asgar — Bair Studio
- **Email:** zubair@bairisland.com
- **Notion workspace:** Bair Island
- **Repo:** this directory
