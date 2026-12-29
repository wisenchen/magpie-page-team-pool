// Read-only Magpie data collector: quotas.json, caller-keys.json (sanitized), and `magpie usage --csv`.
// Uses a two-tier strategy: past days (< todayIso) are cached once per day, while periodic
// polling queries only `magpie usage --csv today` for minimal CPU & latency.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getLocalDateInfo, round2 } from "./pool-math.mjs";

const execFileAsync = promisify(execFile);

export function resolveConfigDir(explicitDir) {
  if (explicitDir && fs.existsSync(explicitDir)) return explicitDir;
  if (process.env.MAGPIE_CONFIG_DIR) return process.env.MAGPIE_CONFIG_DIR;
  if (process.env.XDG_CONFIG_HOME) return path.join(process.env.XDG_CONFIG_HOME, "magpie");
  return path.join(os.homedir(), ".config", "magpie");
}

export function resolveMagpieBin() {
  if (process.env.MAGPIE_BIN) return process.env.MAGPIE_BIN;
  const candidates = ["/usr/local/bin/magpie", "/magpie", "/opt/homebrew/bin/magpie"];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "magpie";
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

/**
 * Read sanitized gateway keys from caller-keys.json (NEVER exposes secrets/hashes).
 */
export function readGatewayKeys(configDir) {
  const raw = readJsonSafe(path.join(configDir, "caller-keys.json"), []);
  const arr = Array.isArray(raw) ? raw : Array.isArray(raw?.keys) ? raw.keys : [];
  return arr.map((k) => ({
    id: String(k.id || ""),
    name: String(k.name || k.id || "unnamed"),
    disabled: Boolean(k.disabled),
    readOnly: Boolean(k.readOnly || k.read_only),
    limit: k.limit ? structuredClone(k.limit) : null,
    limits: Array.isArray(k.limits) ? structuredClone(k.limits) : [],
    models: Array.isArray(k.models) ? [...k.models] : null,
    accounts: Array.isArray(k.accounts) ? [...k.accounts] : null,
  }));
}

const PROVIDER_DISPLAY_NAMES = {
  codex: "ChatGPT (Codex)",
  claude: "Claude",
  openai: "OpenAI",
  anthropic: "Anthropic",
  deepseek: "DeepSeek",
  zhipu: "Zhipu GLM",
  qwen: "Qwen",
  gemini: "Gemini",
  google: "Google Gemini",
  copilot: "GitHub Copilot",
  antigravity: "Antigravity",
  grok: "Grok",
};

/**
 * Read available providers and models from providers.json + quotas.json (plus optional local gateway /v1/models)
 * to populate a Magpie-style searchable model pattern dropdown.
 */
export async function readModelOptions(configDir) {
  const providersRaw = readJsonSafe(path.join(configDir, "providers.json"), {});
  const provList = Array.isArray(providersRaw?.providers)
    ? providersRaw.providers
    : Array.isArray(providersRaw)
      ? providersRaw
      : [];
  const quotas = readJsonSafe(path.join(configDir, "quotas.json"), {});

  const provMap = new Map(); // id -> { id, name, models: Set<string> }
  const ensureProv = (id, name) => {
    const cleanId = String(id || "").trim();
    if (!cleanId) return null;
    if (!provMap.has(cleanId)) {
      provMap.set(cleanId, {
        id: cleanId,
        name: String(name || "").trim() || PROVIDER_DISPLAY_NAMES[cleanId] || cleanId,
        models: new Set(),
      });
    } else if (name && !provMap.get(cleanId).name) {
      provMap.get(cleanId).name = String(name).trim();
    }
    return provMap.get(cleanId);
  };

  for (const p of provList) {
    const entry = ensureProv(p.id, p.name);
    if (!entry) continue;
    if (Array.isArray(p.models)) {
      for (const m of p.models) if (m) entry.models.add(String(m));
    }
    if (p.contexts && typeof p.contexts === "object") {
      for (const m of Object.keys(p.contexts)) if (m) entry.models.add(String(m));
    }
  }

  for (const qKey of Object.keys(quotas)) {
    const slash = qKey.indexOf("/");
    if (slash > 0) {
      const pid = qKey.slice(0, slash);
      const qName = quotas[qKey]?.quota?.name || "";
      ensureProv(pid, qName);
    }
  }

  // Best-effort live model list from local Magpie gateway (fast 800ms timeout)
  try {
    const gwUrl = process.env.MAGPIE_GATEWAY_URL || "http://127.0.0.1:3425";
    const r = await fetch(`${gwUrl}/v1/models`, { signal: AbortSignal.timeout(800) });
    if (r.ok) {
      const j = await r.json();
      const items = Array.isArray(j?.data) ? j.data : [];
      for (const it of items) {
        const fullId = String(it?.id || "");
        const idx = fullId.indexOf("/");
        if (idx > 0) {
          const pid = fullId.slice(0, idx);
          const mid = fullId.slice(idx + 1);
          const entry = ensureProv(pid, "");
          if (entry && mid) entry.models.add(mid);
        }
      }
    }
  } catch {
    // Fallback cleanly to providers.json + quotas.json
  }

  const options = [{ value: "", labelZh: "全部模型", labelEn: "All Models", sub: "all", provider: "", isAll: true }];
  for (const p of provMap.values()) {
    options.push({
      value: `${p.id}/*`,
      labelZh: `${p.name} 的全部模型`,
      labelEn: `All ${p.name} models`,
      sub: `${p.id}/*`,
      provider: p.id,
      isProviderAll: true,
    });
    const sortedModels = [...p.models].sort((a, b) => a.localeCompare(b));
    for (const m of sortedModels) {
      options.push({
        value: `${p.id}/${m}`,
        labelZh: m,
        labelEn: m,
        sub: `${p.id}/${m}`,
        provider: p.id,
        isProviderAll: false,
      });
    }
  }
  return options;
}

/**
 * Derive provider filter from a modelPattern like "codex/*" or "codex/gpt-6.3-astra" or "".
 */
export function inferProviderFromPattern(modelPattern) {
  const s = String(modelPattern || "").trim();
  if (!s || s === "*") return "";
  const idx = s.indexOf("/");
  if (idx > 0) return s.slice(0, idx);
  return s;
}

/**
 * Check if a usage CSV row matches `modelPattern` (e.g. "", "codex/*", "codex/gpt-6.3-astra").
 */
function matchesModelPattern(modelPattern, provider, modelName, reqModel) {
  const pat = String(modelPattern || "").trim();
  if (!pat || pat === "*") return true;
  const full = modelName && !modelName.includes("/") && provider ? `${provider}/${modelName}` : modelName;
  if (pat.endsWith("/*")) {
    const prefix = pat.slice(0, -1); // e.g. "codex/"
    return (
      String(full || "").startsWith(prefix) ||
      String(reqModel || "").startsWith(prefix) ||
      `${provider}/` === prefix
    );
  }
  return full === pat || reqModel === pat || modelName === pat;
}

/**
 * Read accounts for a provider (or all providers when provider === "") from quotas.json + providers.json.
 * Supports three account types:
 *   - "subscription": has quota windows (e.g. ChatGPT prolite/pro, Zhipu GLM coding plan, Claude Max)
 *   - "balance": pay-as-you-go balance entry (e.g. deepseek/balance, zhipu/balance)
 *   - "api_key": provider configured in providers.json with no quota/balance entry (e.g. qwen)
 */
export function readSubscriptionAccounts(configDir, provider = "") {
  const quotas = readJsonSafe(path.join(configDir, "quotas.json"), {});
  const providersRaw = readJsonSafe(path.join(configDir, "providers.json"), {});
  const provList = Array.isArray(providersRaw?.providers)
    ? providersRaw.providers
    : Array.isArray(providersRaw)
      ? providersRaw
      : [];
  const provNameById = new Map();
  for (const p of provList) {
    if (p?.id) provNameById.set(String(p.id), String(p.name || "").trim() || PROVIDER_DISPLAY_NAMES[p.id] || String(p.id));
  }

  const filterProv = String(provider || "").trim();
  const accounts = [];
  const seenProviders = new Set();

  for (const [key, entry] of Object.entries(quotas)) {
    if (!key.includes("/")) continue;
    const slash = key.indexOf("/");
    const prov = key.slice(0, slash);
    if (filterProv && prov !== filterProv) continue;

    seenProviders.add(prov);
    const suffix = key.slice(slash + 1);
    const q = entry?.quota || {};
    const windows = Array.isArray(q.windows) ? q.windows : [];
    const provLabel = provNameById.get(prov) || PROVIDER_DISPLAY_NAMES[prov] || prov;

    if (windows.length > 0) {
      // Subscription account with quota windows
      let email = q.user || "";
      if (!email) {
        const shortHash = suffix.length > 16 ? `${suffix.slice(0, 10)}…${suffix.slice(-4)}` : suffix;
        email = `${provLabel} (${shortHash})`;
      }
      const spans = Array.isArray(entry?.spans) ? entry.spans : [];
      let winIdx = windows.findIndex((w) => /7\s*day|week/i.test(String(w.name || "")));
      if (winIdx < 0) winIdx = 0;
      const win = windows[winIdx] || null;

      let windowSpanMs = 7 * 24 * 3600 * 1000;
      if (spans[winIdx]?.span && Number(spans[winIdx].span) > 0) {
        windowSpanMs = Math.round(Number(spans[winIdx].span) / 1e6);
      } else if (win && /30\s*day|month/i.test(String(win.name || ""))) {
        windowSpanMs = 30 * 24 * 3600 * 1000;
      } else if (win && /5\s*hour/i.test(String(win.name || ""))) {
        windowSpanMs = 5 * 3600 * 1000;
      }

      let windowStartIso = null;
      if (win?.resetsAt) {
        const resetMs = Date.parse(win.resetsAt);
        if (Number.isFinite(resetMs)) {
          windowStartIso = new Date(resetMs - windowSpanMs).toISOString();
        }
      }

      accounts.push({
        id: key,
        email,
        provider: prov,
        providerName: provLabel,
        accountType: "subscription",
        plan: String(q.plan || "subscription"),
        balanceText: null,
        windowName: win?.name || "",
        usedPct: win && Number.isFinite(Number(win.used)) ? Number(win.used) : null,
        resetsAt: win?.resetsAt || null,
        windowStartIso,
        windowSpanMs,
        until: q.until || null,
        readAt: q.readAt || entry?.at || null,
      });
    } else if (q.balance !== undefined && q.balance !== null) {
      // Pay-as-you-go balance account (e.g. deepseek/balance ..., zhipu/balance ...)
      const shortId = suffix.replace(/^balance\s*/i, "").trim();
      const shortTag = shortId.length > 10 ? `${shortId.slice(0, 6)}…${shortId.slice(-4)}` : shortId;
      accounts.push({
        id: key,
        email: shortTag ? `${provLabel} 余额账号 (${shortTag})` : `${provLabel} 余额账号`,
        provider: prov,
        providerName: provLabel,
        accountType: "balance",
        plan: "balance",
        balanceText: String(q.balance),
        windowName: "",
        usedPct: null,
        resetsAt: null,
        windowStartIso: null,
        windowSpanMs: 0,
        until: null,
        readAt: q.readAt || entry?.at || null,
      });
    }
  }

  // Include configured API-key providers that have no entry in quotas.json (e.g. qwen)
  for (const p of provList) {
    const pid = String(p?.id || "").trim();
    if (!pid || p.disabled) continue;
    if (filterProv && pid !== filterProv) continue;
    if (!seenProviders.has(pid)) {
      const provLabel = provNameById.get(pid) || pid;
      accounts.push({
        id: `${pid}/api`,
        email: `${provLabel} (API Key)`,
        provider: pid,
        providerName: provLabel,
        accountType: "api_key",
        plan: "payg",
        balanceText: null,
        windowName: "",
        usedPct: null,
        resetsAt: null,
        windowStartIso: null,
        windowSpanMs: 0,
        until: null,
        readAt: null,
      });
    }
  }

  const typeOrder = { subscription: 0, balance: 1, api_key: 2 };
  return accounts.sort((a, b) => {
    const td = (typeOrder[a.accountType] ?? 9) - (typeOrder[b.accountType] ?? 9);
    if (td !== 0) return td;
    const pd = String(a.provider).localeCompare(String(b.provider));
    if (pd !== 0) return pd;
    return String(a.email).localeCompare(String(b.email));
  });
}

/**
 * Simple RFC4180 CSV parser (zero dependencies).
 */
export function parseCsvLine(line) {
  const out = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function buildAccountWindowMap(accounts) {
  const map = new Map();
  for (const a of accounts) {
    if (a.windowStartIso) {
      const ms = Date.parse(a.windowStartIso);
      if (Number.isFinite(ms)) map.set(a.email, { id: a.id, startMs: ms });
    }
  }
  return map;
}

function parseUsageCsv(stdout, { timeZone, accounts, weekStartIso, todayIso, modelPattern = "", filterMode = "all" }) {
  const lines = stdout.split(/\r?\n/);
  const result = {
    dailyTotalSpend: {},
    todaySpendByKeyId: {},
    todaySpendByKeyName: {},
    prevDaysSpendUsd: 0,
    accountWindowSpend: {},
    rowCount: 0,
  };
  if (lines.length < 2) return result;

  const header = parseCsvLine(lines[0]);
  const idx = {
    time: header.indexOf("time"),
    cost: header.indexOf("cost_usd"),
    prov: header.indexOf("provider"),
    model: header.indexOf("model"),
    reqModel: header.indexOf("requested_model"),
    acct: header.indexOf("provider_account"),
    keyId: header.indexOf("caller_key_id"),
    keyName: header.indexOf("caller_key_name"),
  };

  const acctStartMs = buildAccountWindowMap(accounts);

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = parseCsvLine(line);
    const tStr = cols[idx.time] || "";
    if (!tStr) continue;
    const costRaw = cols[idx.cost] || "0";
    const cost = Number(costRaw.replace(/^\$/, "")) || 0;
    if (cost <= 0) continue;

    const tsMs = Date.parse(tStr);
    if (!Number.isFinite(tsMs)) continue;

    const { isoDate } = getLocalDateInfo(new Date(tsMs), timeZone);
    if (filterMode === "past" && isoDate >= todayIso) continue;
    if (filterMode === "today" && isoDate !== todayIso) continue;

    const rowProv = cols[idx.prov] || "";
    const rowModel = cols[idx.model] || "";
    const rowReq = cols[idx.reqModel] || "";
    const acctEmail = cols[idx.acct] || "";

    // Always count account window spend for subscription calibration
    const winInfo = acctStartMs.get(acctEmail);
    if (winInfo && tsMs >= winInfo.startMs) {
      result.accountWindowSpend[winInfo.id] = (result.accountWindowSpend[winInfo.id] || 0) + cost;
    }

    // Filter member/team spend by selected modelPattern
    if (!matchesModelPattern(modelPattern, rowProv, rowModel, rowReq)) continue;

    result.rowCount++;
    const keyId = cols[idx.keyId] || "";
    const keyName = cols[idx.keyName] || "";

    result.dailyTotalSpend[isoDate] = (result.dailyTotalSpend[isoDate] || 0) + cost;

    if (isoDate === todayIso) {
      if (keyId) result.todaySpendByKeyId[keyId] = (result.todaySpendByKeyId[keyId] || 0) + cost;
      if (keyName) result.todaySpendByKeyName[keyName] = (result.todaySpendByKeyName[keyName] || 0) + cost;
    } else if (weekStartIso && todayIso && isoDate >= weekStartIso && isoDate < todayIso) {
      result.prevDaysSpendUsd += cost;
    }
  }

  for (const d of Object.keys(result.dailyTotalSpend)) {
    result.dailyTotalSpend[d] = round2(result.dailyTotalSpend[d]);
  }
  for (const a of Object.keys(result.accountWindowSpend)) {
    result.accountWindowSpend[a] = round2(result.accountWindowSpend[a]);
  }
  result.prevDaysSpendUsd = round2(result.prevDaysSpendUsd);
  return result;
}

/**
 * Fetch strictly historical days (< todayIso) over the last 9 days.
 * Called once per day (or when account reset windows change).
 */
export async function fetchPastDaysUsage({
  provider = "codex",
  modelPattern = "",
  timeZone = "Asia/Shanghai",
  accounts = [],
  weekStartIso,
  todayIso,
}) {
  const bin = resolveMagpieBin();
  const args = ["usage", "--csv", "--last", "9d"];
  if (provider) args.push("--provider", provider);
  const { stdout } = await execFileAsync(bin, args, { maxBuffer: 64 * 1024 * 1024, timeout: 25000 });
  return parseUsageCsv(stdout, { timeZone, accounts, weekStartIso, todayIso, modelPattern, filterMode: "past" });
}

/**
 * Fast incremental query for TODAY ONLY (`magpie usage --csv today`).
 */
export async function fetchTodayUsage({
  provider = "codex",
  modelPattern = "",
  timeZone = "Asia/Shanghai",
  accounts = [],
  weekStartIso,
  todayIso,
}) {
  const bin = resolveMagpieBin();
  const args = ["usage", "--csv", "today"];
  if (provider) args.push("--provider", provider);
  const { stdout } = await execFileAsync(bin, args, { maxBuffer: 32 * 1024 * 1024, timeout: 15000 });
  return parseUsageCsv(stdout, { timeZone, accounts, weekStartIso, todayIso, modelPattern, filterMode: "today" });
}

/**
 * Merge cached past-days usage with fresh today-only usage.
 */
export function mergePastAndTodayUsage(past, today, todayIso) {
  const dailyTotalSpend = { ...(past?.dailyTotalSpend || {}) };
  if (today?.dailyTotalSpend?.[todayIso] !== undefined) {
    dailyTotalSpend[todayIso] = today.dailyTotalSpend[todayIso];
  } else {
    dailyTotalSpend[todayIso] = 0;
  }

  const accountWindowSpend = { ...(past?.accountWindowSpend || {}) };
  for (const [acctId, usd] of Object.entries(today?.accountWindowSpend || {})) {
    accountWindowSpend[acctId] = round2((accountWindowSpend[acctId] || 0) + usd);
  }

  return {
    dailyTotalSpend,
    prevDaysSpendUsd: round2(past?.prevDaysSpendUsd || 0),
    todaySpendByKeyId: today?.todaySpendByKeyId || {},
    todaySpendByKeyName: today?.todaySpendByKeyName || {},
    accountWindowSpend,
    todayAccountWindowSpend: today?.accountWindowSpend || {},
    rowCount: (past?.rowCount || 0) + (today?.rowCount || 0),
    todayRowCount: today?.rowCount || 0,
  };
}
