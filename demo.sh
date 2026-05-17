#!/usr/bin/env bash
# AutoNotion end-to-end smoke test.
#
# Usage:
#   PARENT_PAGE_URL="https://www.notion.so/Your-Sandbox-Page-abc123" ./demo.sh
#   PARENT_PAGE_URL="..." SKIP_HYDRATE=1 ./demo.sh          # generate only
#   PARENT_PAGE_URL="..." SKIP_GENERATE=1 ./demo.sh         # hydrate existing template
#   PARENT_PAGE_URL="..." HYDRATE_TEMPLATE_URL="..." HYDRATE_SOURCE="exa:climate tech" ./demo.sh
#
# Requires:
# - `ntn` CLI logged in
# - core-worker deployed (run `ntn workers deploy` first)
# - PARENT_PAGE_URL: a real Notion page URL the integration has access to

set -euo pipefail

# --- config ---
PARENT_PAGE_URL="${PARENT_PAGE_URL:-}"
HYDRATE_TEMPLATE_URL="${HYDRATE_TEMPLATE_URL:-}"
HYDRATE_SOURCE="${HYDRATE_SOURCE:-exa:notion productivity 2026}"
SKIP_GENERATE="${SKIP_GENERATE:-0}"
SKIP_HYDRATE="${SKIP_HYDRATE:-0}"

if [ -z "$PARENT_PAGE_URL" ]; then
	echo "ERROR: PARENT_PAGE_URL not set."
	echo "Usage: PARENT_PAGE_URL='https://www.notion.so/Your-Page-abc123' ./demo.sh"
	exit 1
fi

step() {
	echo
	echo "─── $1 ───"
}

run_tool() {
	local tool="$1"
	local payload="$2"
	echo "→ $tool"
	if ! ntn workers exec "$tool" -d "$payload"; then
		echo "× $tool failed"
		return 1
	fi
}

# --- 0. preflight ---

step "0. Preflight: getWorkerInfo"
run_tool getWorkerInfo '{}'

# --- 1. Generate a workspace ---

if [ "$SKIP_GENERATE" != "1" ]; then
	step "1. Generate workspace under $PARENT_PAGE_URL"
	run_tool generateWorkspace "$(jq -c -n \
		--arg url "$PARENT_PAGE_URL" \
		'{parent_page_url: $url, description: "freelance design studio with clients, projects, invoices, and time tracking"}')"
else
	echo "(skipped generate)"
fi

# --- 2. Inspect an existing template (or the one we just generated, if provided) ---

if [ -n "$HYDRATE_TEMPLATE_URL" ]; then
	step "2. Inspect target template"
	run_tool inspectPage "$(jq -c -n --arg url "$HYDRATE_TEMPLATE_URL" '{template_url: $url}')"
else
	step "2. Inspect parent page (no HYDRATE_TEMPLATE_URL provided)"
	run_tool inspectPage "$(jq -c -n --arg url "$PARENT_PAGE_URL" '{template_url: $url}')"
fi

# --- 3. Read parent page as markdown (sanity check) ---

step "3. Read parent page as markdown"
run_tool readPageMarkdown "$(jq -c -n --arg url "$PARENT_PAGE_URL" \
	'{page_url: $url, include_transcript: null}')"

# --- 4. Hydrate (only if we have a template URL with embedded databases) ---

if [ "$SKIP_HYDRATE" != "1" ] && [ -n "$HYDRATE_TEMPLATE_URL" ]; then
	step "4. Hydrate $HYDRATE_TEMPLATE_URL from $HYDRATE_SOURCE"
	run_tool hydrateTemplate "$(jq -c -n \
		--arg url "$HYDRATE_TEMPLATE_URL" \
		--arg src "$HYDRATE_SOURCE" \
		'{template_url: $url, source: $src, dry_run: false}')"

	step "5. Set up scheduled sync for this template"
	run_tool setupSync "$(jq -c -n \
		--arg url "$HYDRATE_TEMPLATE_URL" \
		--arg src "$HYDRATE_SOURCE" \
		'{template_url: $url, source: $src}')"

	step "6. Trigger sync once more (idempotent — should mostly update, not create)"
	run_tool runSyncNow "$(jq -c -n --arg url "$HYDRATE_TEMPLATE_URL" '{template_url: $url}')"
else
	echo "(skipped hydrate: HYDRATE_TEMPLATE_URL not set or SKIP_HYDRATE=1)"
fi

# --- 7. Show recent runs ---

step "7. Recent worker runs"
ntn workers runs list --plain | head -10

step "DONE"
echo "Inspect logs: ntn workers runs logs <run-id>"
echo "Sync health: ntn workers sync status"
