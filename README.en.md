# magpie-page-team-pool (Team Quota Pool)

[简体中文](./README.md) | English

A **Magpie** (`yetone/magpie`) page plugin for **multi-pool team shared quota management** on shared gateways: guarantees every member a daily base quota, shares overflow capacity through a team pool, rolls unused budget over to the next day, and splits weekly budgets across actual workdays and holidays.

---

## Key Features

- **Multi-Pool Parallel Management**
  Create independent quota pools per provider or model pattern (e.g., ChatGPT `codex/*`, Zhipu GLM `zhipu/*`, DeepSeek `deepseek/*`, Qwen `qwen/*`, or All Models). Duplicate model patterns are blocked automatically, overlapping scopes show a clear warning, and restoring or deleting a pool only removes that pool's own rule without touching other pools or existing official limits.
- **3-Step Setup Wizard**
  Guides first-time setup and new pool creation: searchable Magpie-style model picker → automatic provider/account detection & weekly budget configuration → member selection (works seamlessly even for gateway keys with no prior official limits).
- **All-Provider Capacity Calibration**
  - **Subscription accounts** (ChatGPT Pro/ProLite/Plus, Claude, Zhipu GLM Plan, etc.): uses **pooled tier calibration** so accounts on the same plan share a stable, low-noise weekly USD estimate, with per-account manual override and one-click reset to auto.
  - **Pay-as-you-go / balance / API-key providers** (DeepSeek, Qwen, etc.): displays live balance reference (when available) and lets you set a weekly USD budget directly.
- **Reset-Aligned Live Remaining (Dual Budget Modes)**
  - **Reset-Aligned Mode (default for subscriptions)**: allocates daily budget directly from each selected subscription account's real upstream remaining quota (`100% - used%`) divided by remaining workdays until its own reset timestamp (reconstructing start-of-day remaining so today's budget never drifts mid-day) — stays accurate even for mid-week installs, staggered account reset dates, or external web usage.
  - **Calendar-Week Mode**: splits a fixed Monday–Sunday weekly budget with cumulative rollover, ideal for pay-as-you-go or manually budgeted pools.
- **Holiday-Aware Workweek Calendar**
  Splits the weekly budget across actual workdays (e.g., 4 workdays during a holiday week instead of 5). Click any Mon–Sun tile to toggle a holiday or makeup workday.
- **Guaranteed Daily Base + Shared Overflow Pool + Daily Rollover**
  - Every member receives a customizable daily guaranteed base quota that cannot be consumed by heavy users.
  - Spend above base draws automatically from today's **shared overflow pool** (with optional global or per-member daily max cap).
  - Unused base quotas and unused shared pool budget from earlier days automatically roll over into the next day's shared pool within the same week.
  - When the shared pool is exhausted, heavy users are locked immediately while light users keep full access to their guaranteed base quota.
- **Early Daily Release**
  Release an absent member's unused daily base quota (or batch-release all `$0` members) into today's shared pool; automatically resets tomorrow.
- **Weekly Safety Reserve & Alerts**
  Reserve a fixed USD amount (e.g., `$300`) or percentage (e.g., `10%`) from the weekly budget to avoid end-of-week depletion. Optional DingTalk / Feishu / Slack webhook alerts when pool usage reaches 85% or is exhausted.
- **Zero-Conflict Native Enforcement**
  - Starts in **Observe-Only (Dry Run)** mode by default so you can preview target limits before writing anything.
  - Syncs only each pool's configured `(day, modelPattern)` rule via Magpie's native `gateway-key limit` CLI, preserving weekly/monthly or other-model limits.
  - Automatically backs up each key's original limits before first write and supports **one-click restore**.
- **Zero Runtime Dependencies**
  Pure Node.js `>=22` built-in modules, bilingual UI (English / 简体中文), works in both Magpie Desktop and Docker (`magpie web`).

---

## Installation

```bash
# From npm
magpie plugin add npm:magpie-page-team-pool

# Or directly from GitHub
magpie plugin add github:wisenchen/magpie-page-team-pool

# Or from a local directory
magpie plugin add /path/to/magpie-page-team-pool
```

After installation, open **Team Pool** in Magpie's sidebar and follow the 3-step setup wizard.

---

## Development & Tests

```bash
npm test         # Run unit tests (node --test)
node index.mjs   # Standalone local preview on http://127.0.0.1:3466
```

Plugin state and original limit backups are stored locally with `0600` permissions under `<magpie-config-dir>/magpie-team-pool/state.json`.

## License

MIT © wisen
