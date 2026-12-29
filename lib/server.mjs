// Zero-dependency local HTTP server + multi-pool background sync scheduler for magpie-page-team-pool.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  buildWeekCalendar,
  calibrateAccounts,
  computeTeamPoolPlan,
  countRemainingWorkdaysUntilReset,
  getLocalDateInfo,
  round2,
} from "./pool-math.mjs";
import {
  fetchPastDaysUsage,
  fetchTodayUsage,
  inferProviderFromPattern,
  mergePastAndTodayUsage,
  readGatewayKeys,
  readModelOptions,
  readSubscriptionAccounts,
  resolveConfigDir,
} from "./magpie-data.mjs";
import { findManagedRuleInfo, restoreOriginalLimits, syncManagedLimits } from "./enforcer.mjs";
import { normalizeModelPattern, StateStore } from "./store.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = path.join(here, "..", "ui", "app.html");
const DEFAULT_PORT = 3466;
const USAGE_CACHE_TTL_MS = 20_000;
const ENFORCE_DEBOUNCE_MS = 400;

async function sendWebhookAlert(url, poolName, text) {
  if (!url || !/^https?:\/\//.test(url)) return;
  try {
    const prefix = `[Magpie Team Pool · ${poolName}] `;
    const isDingTalk = url.includes("oapi.dingtalk.com");
    const isFeishu = url.includes("feishu.cn") || url.includes("larksuite.com");
    const payload = isDingTalk
      ? { msgtype: "text", text: { content: `${prefix}${text}` } }
      : isFeishu
        ? { msg_type: "text", content: { text: `${prefix}${text}` } }
        : { text: `${prefix}${text}` };

    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
  } catch (err) {
    console.error("[magpie-page-team-pool] webhook failed:", err?.message || err);
  }
}

function readBodyJson(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function corsHeaders(req) {
  const origin = req?.headers?.origin;
  const h = {
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, x-team-pool-key",
  };
  if (origin === "null") {
    h["Access-Control-Allow-Origin"] = "null";
  } else if (origin && /^https?:\/\//i.test(origin)) {
    h["Access-Control-Allow-Origin"] = origin;
  }
  return h;
}

function sendJson(req, res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...corsHeaders(req),
  });
  res.end(body);
}

function summarizeGatewayKeys(gatewayKeys, modelPattern = "") {
  return gatewayKeys
    .filter((k) => !k.readOnly)
    .map((k) => {
      const info = findManagedRuleInfo(k, modelPattern);
      const allRulesText = info.allRules.map((r) => {
        const p = r.rule.period || "?";
        const amt = r.rule.cost ? `$${r.rule.cost}` : "token";
        const mod = Array.isArray(r.rule.models) && r.rule.models.length > 0 ? r.rule.models.join(",") : "全部模型";
        return `${p} ${amt} (${mod})`;
      });
      return {
        id: k.id,
        name: k.name,
        disabled: k.disabled,
        hasAnyLimit: info.allRules.length > 0,
        currentPatternLimitUsd: info.currentCostUsd,
        existingRulesSummary: allRulesText,
      };
    });
}

export async function startServer(opts = {}) {
  const port =
    Number.isInteger(opts.port) && opts.port > 0
      ? opts.port
      : Number(process.env.TEAM_POOL_PORT) || DEFAULT_PORT;
  const configDir = resolveConfigDir(opts.configDir);
  const store = new StateStore(configDir);
  const apiToken = crypto.randomBytes(24).toString("hex");

  // Per-scope two-tier usage cache keyed by `${provider}|${modelPattern}`
  const usageCacheMap = new Map();
  // Per-pool latest computed snapshot & sync status
  const latestSnapshots = new Map();
  const syncingPools = new Set();
  const syncQueuedForce = new Map();
  const debounceTimers = new Map();

  // Read UI HTML once (re-read only if mtime changed)
  let uiHtmlCache = "";
  let uiHtmlMtime = 0;
  function getInjectedHtml() {
    const st = fs.statSync(UI_HTML_PATH);
    if (!uiHtmlCache || st.mtimeMs !== uiHtmlMtime) {
      uiHtmlCache = fs.readFileSync(UI_HTML_PATH, "utf8");
      uiHtmlMtime = st.mtimeMs;
    }
    return uiHtmlCache.replace(
      "/*__TEAM_POOL_BOOT__*/",
      `window.__TEAM_POOL_KEY__ = ${JSON.stringify(apiToken)};`
    );
  }

  async function getUsage({ forceFresh = false, forcePast = false, provider, modelPattern = "", timeZone, accounts, weekStartIso, todayIso }) {
    const scopeKey = `${provider}|${modelPattern}`;
    let slot = usageCacheMap.get(scopeKey);
    if (!slot) {
      slot = {
        cachedPast: null,
        cachedPastKey: "",
        cachedUsage: null,
        cachedUsageAt: 0,
        cachedUsageError: null,
        usageFetching: null,
      };
      usageCacheMap.set(scopeKey, slot);
    }

    const nowMs = Date.now();
    const acctSig = accounts
      .filter((a) => !a.accountType || a.accountType === "subscription")
      .map((a) => `${a.id}=${a.windowStartIso || ""}`)
      .join("|");
    const pastKey = `${scopeKey}|${timeZone}|${weekStartIso}|${todayIso}|${acctSig}`;

    const cacheValid =
      !forceFresh &&
      !forcePast &&
      slot.cachedUsage &&
      slot.cachedPastKey === pastKey &&
      nowMs - slot.cachedUsageAt < USAGE_CACHE_TTL_MS;
    if (cacheValid) {
      return { usage: slot.cachedUsage, usageError: slot.cachedUsageError };
    }
    if (slot.usageFetching) return slot.usageFetching;

    slot.usageFetching = (async () => {
      try {
        const subAccounts = accounts.filter((a) => !a.accountType || a.accountType === "subscription");
        if (!slot.cachedPast || slot.cachedPastKey !== pastKey || forcePast) {
          slot.cachedPast = await fetchPastDaysUsage({
            provider,
            modelPattern,
            timeZone,
            accounts: subAccounts,
            weekStartIso,
            todayIso,
          });
          slot.cachedPastKey = pastKey;
        }
        const todayData = await fetchTodayUsage({
          provider,
          modelPattern,
          timeZone,
          accounts: subAccounts,
          weekStartIso,
          todayIso,
        });
        const merged = mergePastAndTodayUsage(slot.cachedPast, todayData, todayIso);
        slot.cachedUsage = merged;
        slot.cachedUsageAt = Date.now();
        slot.cachedUsageError = null;
        return { usage: merged, usageError: null };
      } catch (err) {
        const msg = err?.message || String(err);
        slot.cachedUsageError = msg;
        const fallback = slot.cachedUsage || {
          dailyTotalSpend: {},
          prevDaysSpendUsd: 0,
          todaySpendByKeyId: {},
          todaySpendByKeyName: {},
          accountWindowSpend: {},
          rowCount: 0,
        };
        return { usage: fallback, usageError: msg };
      }
    })().finally(() => {
      slot.usageFetching = null;
    });

    return slot.usageFetching;
  }

  /**
   * Compute snapshot for a single pool (<10ms when usage is cached). Never blocks on CLI enforcement.
   */
  async function computePoolSnapshot(pool, { forceUsage = false, gatewayKeys = null } = {}) {
    const cfg = pool.config;
    const now = new Date();
    const localNow = getLocalDateInfo(now, cfg.timeZone);
    const weekCalendar = buildWeekCalendar(
      localNow.isoDate,
      localNow.weekday,
      cfg.holidays,
      cfg.extraWorkdays
    );

    const keys = gatewayKeys || readGatewayKeys(configDir);
    const activeProvider = inferProviderFromPattern(cfg.modelPattern);
    const rawAccounts = readSubscriptionAccounts(configDir, activeProvider);

    const { usage, usageError } = await getUsage({
      forceFresh: forceUsage,
      provider: activeProvider,
      modelPattern: cfg.modelPattern || "",
      timeZone: cfg.timeZone,
      accounts: rawAccounts,
      weekStartIso: weekCalendar.weekStart,
      todayIso: localNow.isoDate,
    });

    const enrichedAccounts = rawAccounts.map((a) => {
      const resetInfo =
        (!a.accountType || a.accountType === "subscription") && a.resetsAt
          ? countRemainingWorkdaysUntilReset({
              todayIso: localNow.isoDate,
              resetsAt: a.resetsAt,
              timeZone: cfg.timeZone,
              holidays: cfg.holidays,
              extraWorkdays: cfg.extraWorkdays,
            })
          : null;
      return {
        ...a,
        spentInWindow: round2(usage.accountWindowSpend[a.id] || 0),
        todaySpentInWindow: round2(usage.todayAccountWindowSpend?.[a.id] || 0),
        remainingWorkdaysUntilReset: resetInfo ? resetInfo.remainingWorkdays : null,
      };
    });

    const calibrated = calibrateAccounts(enrichedAccounts, {
      selectedAccounts: cfg.selectedAccounts,
      accountCapacityOverrides: cfg.accountCapacityOverrides,
      cachedCalibrations: store.state.calibrationCache,
    });

    if (JSON.stringify(calibrated.updatedCache) !== JSON.stringify(store.state.calibrationCache)) {
      store.setCalibrationCache(calibrated.updatedCache);
    }

    const hasManualWeekly =
      cfg.manualWeeklyBudgetUsd !== null &&
      cfg.manualWeeklyBudgetUsd !== undefined &&
      cfg.manualWeeklyBudgetUsd !== "" &&
      Number(cfg.manualWeeklyBudgetUsd) > 0;
    const weeklyBudgetUsd = hasManualWeekly
      ? Number(cfg.manualWeeklyBudgetUsd)
      : calibrated.autoWeeklyBudgetUsd;

    const releasedSet = new Set(store.getReleasedForDate(pool.id, localNow.isoDate));

    const membersInput = keys
      .filter((k) => !k.readOnly)
      .map((k) => {
        const ms = cfg.memberSettings[k.id] || {};
        const ruleInfo = findManagedRuleInfo(k, cfg.modelPattern);
        const todaySpend = round2(
          usage.todaySpendByKeyId[k.id] ?? usage.todaySpendByKeyName[k.name] ?? 0
        );
        return {
          id: k.id,
          name: k.name,
          disabled: k.disabled,
          managed: ms.managed !== undefined ? Boolean(ms.managed) : true,
          releasedToday: releasedSet.has(k.id),
          baseQuotaUsd:
            ms.baseQuotaUsd !== undefined && ms.baseQuotaUsd !== null && ms.baseQuotaUsd !== ""
              ? Number(ms.baseQuotaUsd)
              : Number(cfg.defaultBaseQuotaUsd) || 40,
          maxCapUsd:
            ms.maxCapUsd !== undefined && ms.maxCapUsd !== "" && ms.maxCapUsd !== null
              ? Number(ms.maxCapUsd)
              : null,
          todaySpendUsd: todaySpend,
          currentMagpieLimitUsd: ruleInfo.currentCostUsd,
          hasOtherOfficialRules: ruleInfo.hasOtherRules,
          otherRulesSummary: ruleInfo.allRules
            .filter((r) => !ruleInfo.matched || r.index !== ruleInfo.matched.index)
            .map((r) => {
              const mod = Array.isArray(r.rule.models) && r.rule.models[0] ? ` ${r.rule.models[0]}` : "";
              return `${r.rule.period || "?"}:${r.rule.cost ? "$" + r.rule.cost : "tok"}${mod}`;
            }),
        };
      });

    const plan = computeTeamPoolPlan({
      weekCalendar,
      weeklyBudgetUsd,
      prevDaysSpendUsd: usage.prevDaysSpendUsd,
      members: membersInput,
      accounts: calibrated.accounts,
      budgetMode: cfg.budgetMode || "reset_aligned",
      hasManualWeeklyBudget: hasManualWeekly,
      timeZone: cfg.timeZone,
      holidays: cfg.holidays,
      extraWorkdays: cfg.extraWorkdays,
      reserveBaseOnOffDays: cfg.reserveBaseOnOffDays,
      globalMaxCapUsd: cfg.globalMaxCapUsd,
      safetyMarginMode: cfg.safetyMarginMode,
      safetyMarginUsd: cfg.safetyMarginUsd,
      safetyMarginPct: cfg.safetyMarginPct,
    });

    const calendarDays = weekCalendar.days.map((d) => ({
      ...d,
      spendUsd: round2(usage.dailyTotalSpend[d.iso] || 0),
    }));

    // Optional webhook alert
    if (cfg.webhookUrl && plan.sharedPoolInit > 0) {
      const dayKey = localNow.isoDate;
      const notif = pool.lastNotified[dayKey] || { warn: false, empty: false };
      const usedPct = (plan.sharedPoolUsed / plan.sharedPoolInit) * 100;
      if (plan.poolExhausted && !notif.empty) {
        notif.empty = true;
        pool.lastNotified[dayKey] = notif;
        store.save();
        sendWebhookAlert(
          cfg.webhookUrl,
          pool.name,
          `今日 (${dayKey}) 公共弹性池 ($${plan.sharedPoolInit}) 已耗尽！超额成员已锁定，未用满基础保底额度的成员仍可正常使用基础额度。`
        );
      } else if (!notif.warn && usedPct >= (Number(cfg.notifyAtPoolPct) || 85)) {
        notif.warn = true;
        pool.lastNotified[dayKey] = notif;
        store.save();
        sendWebhookAlert(
          cfg.webhookUrl,
          pool.name,
          `今日 (${dayKey}) 公共弹性池已消耗 ${Math.round(usedPct)}%（剩余 $${plan.sharedPoolRemaining} / $${plan.sharedPoolInit}）。`
        );
      }
    }

    const conflict = store.checkPatternConflict(cfg.modelPattern, pool.id);
    const snap = {
      poolId: pool.id,
      poolName: pool.name,
      updatedAt: now.toISOString(),
      localTime: `${localNow.isoDate} ${localNow.hhmm} (${cfg.timeZone})`,
      usageError,
      syncing: syncingPools.has(pool.id),
      config: pool.config,
      overlaps: conflict.overlaps,
      accounts: calibrated.accounts,
      hasSubscriptionAccounts: calibrated.accounts.some((a) => a.accountType === "subscription"),
      autoWeeklyBudgetUsd: calibrated.autoWeeklyBudgetUsd,
      plan: {
        ...plan,
        weekCalendar: {
          ...plan.weekCalendar,
          days: calendarDays,
        },
      },
      backupCount: Object.keys(pool.backups || {}).length,
      lastSync: pool.lastSync,
    };
    latestSnapshots.set(pool.id, snap);
    return { snapshot: snap, gatewayKeys: keys };
  }

  async function buildFullResponse(requestedPoolId = null, { forceUsage = false } = {}) {
    const gatewayKeys = readGatewayKeys(configDir);
    const modelOptions = await readModelOptions(configDir);
    const pools = store.getPools();
    const targetPool = store.getPool(requestedPoolId);

    let activeSnap = null;
    if (targetPool) {
      const cached = latestSnapshots.get(targetPool.id);
      if (!forceUsage && cached) {
        // Ensure syncing flag & config/overlaps are always fresh
        const { snapshot } = await computePoolSnapshot(targetPool, { forceUsage: false, gatewayKeys });
        activeSnap = snapshot;
      } else {
        const { snapshot } = await computePoolSnapshot(targetPool, { forceUsage, gatewayKeys });
        activeSnap = snapshot;
      }
    }

    const poolSummaries = pools.map((p) => {
      const s = latestSnapshots.get(p.id);
      return {
        id: p.id,
        name: p.name,
        modelPattern: p.config.modelPattern,
        provider: p.config.provider,
        enabled: Boolean(p.config.enabled),
        syncing: syncingPools.has(p.id),
        usableWeeklyBudget: s?.plan?.usableWeeklyBudget ?? null,
        todayTeamSpend: s?.plan?.todayTeamSpend ?? null,
        sharedPoolRemaining: s?.plan?.sharedPoolRemaining ?? null,
        poolExhausted: Boolean(s?.plan?.poolExhausted),
        backupCount: Object.keys(p.backups || {}).length,
      };
    });

    const now = new Date();
    const localNow = getLocalDateInfo(now, targetPool?.config?.timeZone || "Asia/Shanghai");

    return {
      version: 2,
      needsSetup: pools.length === 0,
      activePoolId: targetPool?.id || null,
      pools: poolSummaries,
      configDir,
      modelOptions,
      gatewayKeysSummary: summarizeGatewayKeys(gatewayKeys, targetPool?.config?.modelPattern || ""),
      localTime: activeSnap?.localTime || `${localNow.isoDate} ${localNow.hhmm} (Asia/Shanghai)`,
      updatedAt: activeSnap?.updatedAt || now.toISOString(),
      // Active pool fields (null when needsSetup === true)
      ...(activeSnap || {
        poolId: null,
        poolName: "",
        usageError: null,
        syncing: false,
        config: null,
        overlaps: [],
        accounts: [],
        hasSubscriptionAccounts: false,
        autoWeeklyBudgetUsd: 0,
        plan: null,
        backupCount: 0,
        lastSync: null,
      }),
    };
  }

  /**
   * Background debounced enforcement runner per pool so rapid UI clicks coalesce
   * into a single CLI sync and NEVER block HTTP responses.
   */
  async function runBackgroundSync(poolId, force = false) {
    const pool = store.getPool(poolId);
    if (!pool) return;
    if (syncingPools.has(pool.id)) {
      if (force) syncQueuedForce.set(pool.id, true);
      return;
    }
    syncingPools.add(pool.id);
    const curSnap = latestSnapshots.get(pool.id);
    if (curSnap) curSnap.syncing = true;
    try {
      const { snapshot, gatewayKeys } = await computePoolSnapshot(pool, { forceUsage: false });
      if (!snapshot.usageError && pool.config.enabled) {
        const res = await syncManagedLimits({
          plan: snapshot.plan,
          gatewayKeys,
          store: store.forPool(pool.id),
          force,
        });
        if (res.updated.length > 0 || force) {
          store.setLastSync(pool.id, {
            at: new Date().toISOString(),
            mode: res.mode,
            updatedCount: res.updated.length,
            updated: res.updated,
            errors: res.errors,
          });
        }
        await computePoolSnapshot(pool, { forceUsage: false });
      }
    } catch (err) {
      console.error(`[magpie-page-team-pool] background sync (${pool.id}) error:`, err?.message || err);
    } finally {
      syncingPools.delete(pool.id);
      const afterSnap = latestSnapshots.get(pool.id);
      if (afterSnap) afterSnap.syncing = false;
      if (syncQueuedForce.get(pool.id)) {
        syncQueuedForce.delete(pool.id);
        setTimeout(() => runBackgroundSync(pool.id, true), 100);
      }
    }
  }

  function scheduleDebouncedSync(poolId, force = false) {
    const pool = store.getPool(poolId);
    if (!pool || !pool.config.enabled) return;
    const prev = debounceTimers.get(pool.id);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      debounceTimers.delete(pool.id);
      runBackgroundSync(pool.id, force);
    }, ENFORCE_DEBOUNCE_MS);
    if (t.unref) t.unref();
    debounceTimers.set(pool.id, t);
  }

  // Initial warm-up across all existing pools
  (async () => {
    for (const pool of store.getPools()) {
      try {
        await computePoolSnapshot(pool, { forceUsage: true });
        if (pool.config.enabled) await runBackgroundSync(pool.id, false);
      } catch (err) {
        console.error(`[magpie-page-team-pool] initial warmup (${pool.id}) error:`, err?.message || err);
      }
    }
  })();

  // Periodic background loop across all enabled pools + active pool
  let timer = null;
  function scheduleLoop() {
    if (timer) clearInterval(timer);
    const intervals = store
      .getPools()
      .map((p) => Number(p.config.syncIntervalSec) || 30)
      .filter((n) => Number.isFinite(n) && n > 0);
    const sec = Math.max(10, Math.min(600, intervals.length ? Math.min(...intervals) : 30));
    timer = setInterval(async () => {
      const pools = store.getPools();
      for (const pool of pools) {
        if (!pool.config.enabled && pool.id !== store.state.activePoolId) continue;
        try {
          await computePoolSnapshot(pool, { forceUsage: true });
          if (pool.config.enabled) await runBackgroundSync(pool.id, false);
        } catch (err) {
          console.error(`[magpie-page-team-pool] scheduled tick (${pool.id}) error:`, err?.message || err);
        }
      }
    }, sec * 1000);
    if (timer.unref) timer.unref();
  }
  scheduleLoop();

  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url || "/", `http://127.0.0.1:${port}`);
      const pathname = u.pathname;

      if (req.method === "OPTIONS") {
        res.writeHead(204, corsHeaders(req));
        res.end();
        return;
      }

      if (pathname === "/api/health") {
        sendJson(req, res, 200, {
          ok: true,
          port,
          poolCount: store.getPools().length,
          syncing: syncingPools.size > 0,
          activePoolId: store.state.activePoolId,
        });
        return;
      }

      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          ...corsHeaders(req),
        });
        res.end(getInjectedHtml());
        return;
      }

      if (pathname.startsWith("/api/")) {
        const provided = req.headers["x-team-pool-key"];
        if (provided !== apiToken) {
          sendJson(req, res, 401, { error: "Unauthorized: missing or invalid session token. Please reload the page." });
          return;
        }

        if (req.method === "GET" && pathname === "/api/state") {
          const fresh = u.searchParams.get("refresh") === "1";
          const poolId = u.searchParams.get("poolId") || store.state.activePoolId;
          const data = await buildFullResponse(poolId, { forceUsage: fresh });
          sendJson(req, res, 200, data);
          return;
        }

        if (req.method === "GET" && pathname === "/api/wizard/preview") {
          const pat = normalizeModelPattern(u.searchParams.get("modelPattern") ?? "");
          const excludePoolId = u.searchParams.get("excludePoolId") || null;
          const provider = inferProviderFromPattern(pat);
          const conflict = store.checkPatternConflict(pat, excludePoolId);
          const rawAccounts = readSubscriptionAccounts(configDir, provider);
          // Use cached window spend if we already fetched this scope recently; otherwise calibrate from cache/plan defaults immediately
          const scopeSlot = usageCacheMap.get(`${provider}|${pat}`);
          const enriched = rawAccounts.map((a) => ({
            ...a,
            spentInWindow: round2(scopeSlot?.cachedUsage?.accountWindowSpend?.[a.id] || 0),
          }));
          const calibrated = calibrateAccounts(enriched, {
            cachedCalibrations: store.state.calibrationCache,
          });
          const keys = readGatewayKeys(configDir);
          sendJson(req, res, 200, {
            modelPattern: pat,
            provider,
            conflict,
            accounts: calibrated.accounts,
            hasSubscriptionAccounts: calibrated.accounts.some((a) => a.accountType === "subscription"),
            autoWeeklyBudgetUsd: calibrated.autoWeeklyBudgetUsd,
            gatewayKeysSummary: summarizeGatewayKeys(keys, pat),
          });
          return;
        }

        if (req.method === "POST" && pathname === "/api/pools") {
          const body = await readBodyJson(req);
          const pat = normalizeModelPattern(body.modelPattern ?? "");
          const provider = inferProviderFromPattern(pat);
          const keys = readGatewayKeys(configDir).filter((k) => !k.readOnly);
          const defaultBase = Math.max(0, Number(body.defaultBaseQuotaUsd ?? 40) || 0);
          const managedSet = Array.isArray(body.managedKeyIds) ? new Set(body.managedKeyIds.map(String)) : null;

          const memberSettings = {};
          for (const k of keys) {
            memberSettings[k.id] = {
              managed: managedSet ? managedSet.has(k.id) : true,
              baseQuotaUsd: defaultBase,
              maxCapUsd: null,
            };
          }

          const manualWeekly =
            body.manualWeeklyBudgetUsd !== undefined &&
            body.manualWeeklyBudgetUsd !== null &&
            body.manualWeeklyBudgetUsd !== "" &&
            Number(body.manualWeeklyBudgetUsd) > 0
              ? Number(body.manualWeeklyBudgetUsd)
              : null;

          const pool = store.createPool({
            name: body.name,
            config: {
              enabled: Boolean(body.enabled),
              provider,
              modelPattern: pat,
              budgetMode: body.budgetMode === "calendar_week" ? "calendar_week" : "reset_aligned",
              manualWeeklyBudgetUsd: manualWeekly,
              selectedAccounts: Array.isArray(body.selectedAccounts) ? body.selectedAccounts : [],
              defaultBaseQuotaUsd: defaultBase,
              memberSettings,
            },
          });
          scheduleLoop();
          const data = await buildFullResponse(pool.id, { forceUsage: true });
          if (pool.config.enabled) {
            scheduleDebouncedSync(pool.id, true);
            data.syncing = true;
          }
          sendJson(req, res, 200, data);
          return;
        }

        if (req.method === "POST" && pathname === "/api/pools/select") {
          const body = await readBodyJson(req);
          const pool = store.setActivePool(String(body.poolId || ""));
          const data = await buildFullResponse(pool.id, { forceUsage: false });
          sendJson(req, res, 200, data);
          return;
        }

        if (req.method === "POST" && pathname === "/api/pools/rename") {
          const body = await readBodyJson(req);
          const pool = store.renamePool(String(body.poolId || store.state.activePoolId || ""), body.name);
          const data = await buildFullResponse(pool.id, { forceUsage: false });
          sendJson(req, res, 200, data);
          return;
        }

        if (req.method === "POST" && pathname === "/api/pools/delete") {
          const body = await readBodyJson(req);
          const poolId = String(body.poolId || store.state.activePoolId || "");
          const pool = store.getPool(poolId);
          if (!pool) {
            sendJson(req, res, 404, { error: "Pool not found" });
            return;
          }
          // Safely restore/remove ONLY this pool's managed limits before deleting
          const keys = readGatewayKeys(configDir);
          const restoreResult = await restoreOriginalLimits({ gatewayKeys: keys, store: store.forPool(pool.id) });
          store.deletePool(pool.id);
          latestSnapshots.delete(pool.id);
          const prevTimer = debounceTimers.get(pool.id);
          if (prevTimer) {
            clearTimeout(prevTimer);
            debounceTimers.delete(pool.id);
          }
          scheduleLoop();
          const data = await buildFullResponse(store.state.activePoolId, { forceUsage: false });
          sendJson(req, res, 200, { ...data, restoreResult });
          return;
        }

        // --- Active/target pool operations ---
        const body = req.method === "POST" ? await readBodyJson(req) : {};
        const pool = store.getPool(body.poolId || store.state.activePoolId);
        if (!pool) {
          sendJson(req, res, 400, { error: "请先创建一个额度池" });
          return;
        }

        if (req.method === "POST" && pathname === "/api/config") {
          const patch = { ...body };
          delete patch.poolId;
          const oldPattern = pool.config.modelPattern;
          const wasEnabled = pool.config.enabled;

          if (patch.modelPattern !== undefined) {
            const nextPat = normalizeModelPattern(patch.modelPattern);
            patch.modelPattern = nextPat;
            patch.provider = inferProviderFromPattern(nextPat);
            // Validate conflict before mutating Magpie keys
            const conflict = store.checkPatternConflict(nextPat, pool.id);
            if (conflict.exact) {
              sendJson(req, res, 400, {
                error: `模型规则「${nextPat || "全部模型"}」已被池子「${conflict.exact.name}」使用，不可重复配置。`,
              });
              return;
            }
            // If pattern changed while we held backups on the old pattern, cleanly release old pattern rules first
            if (nextPat !== oldPattern && Object.keys(pool.backups || {}).length > 0) {
              const keys = readGatewayKeys(configDir);
              await restoreOriginalLimits({ gatewayKeys: keys, store: store.forPool(pool.id) });
              if (patch.enabled === undefined) patch.enabled = wasEnabled;
            }
          }

          store.updatePoolConfig(pool.id, patch);
          scheduleLoop();
          const data = await buildFullResponse(pool.id, { forceUsage: false });
          if (pool.config.enabled) {
            scheduleDebouncedSync(pool.id, Boolean((patch.enabled && !wasEnabled) || patch.modelPattern !== undefined));
            data.syncing = true;
          }
          sendJson(req, res, 200, data);
          return;
        }

        if (req.method === "POST" && pathname === "/api/member") {
          if (!body.keyId) {
            sendJson(req, res, 400, { error: "keyId is required" });
            return;
          }
          const patch = {};
          if (body.managed !== undefined) patch.managed = Boolean(body.managed);
          if (body.baseQuotaUsd !== undefined) {
            patch.baseQuotaUsd =
              body.baseQuotaUsd === "" || body.baseQuotaUsd === null ? null : Number(body.baseQuotaUsd);
          }
          if (body.maxCapUsd !== undefined) {
            patch.maxCapUsd =
              body.maxCapUsd === "" || body.maxCapUsd === null ? null : Number(body.maxCapUsd);
          }
          store.updateMemberSetting(pool.id, String(body.keyId), patch);
          const data = await buildFullResponse(pool.id, { forceUsage: false });
          if (pool.config.enabled) {
            scheduleDebouncedSync(pool.id, true);
            data.syncing = true;
          }
          sendJson(req, res, 200, data);
          return;
        }

        if (req.method === "POST" && pathname === "/api/members/batch") {
          const keys = readGatewayKeys(configDir).filter((k) => !k.readOnly);
          if (body.defaultBaseQuotaUsd !== undefined) {
            const val = Number(body.defaultBaseQuotaUsd);
            if (Number.isFinite(val) && val >= 0) {
              store.updatePoolConfig(pool.id, { defaultBaseQuotaUsd: val });
              for (const k of keys) {
                store.updateMemberSetting(pool.id, k.id, { baseQuotaUsd: val });
              }
            }
          }
          if (body.globalMaxCapUsd !== undefined) {
            const val =
              body.globalMaxCapUsd === "" || body.globalMaxCapUsd === null ? null : Number(body.globalMaxCapUsd);
            store.updatePoolConfig(pool.id, { globalMaxCapUsd: val });
            if (body.clearPersonalCaps) {
              for (const k of keys) {
                store.updateMemberSetting(pool.id, k.id, { maxCapUsd: null });
              }
            }
          }
          const data = await buildFullResponse(pool.id, { forceUsage: false });
          if (pool.config.enabled) {
            scheduleDebouncedSync(pool.id, true);
            data.syncing = true;
          }
          sendJson(req, res, 200, data);
          return;
        }

        if (req.method === "POST" && pathname === "/api/member/release-today") {
          if (!body.keyId) {
            sendJson(req, res, 400, { error: "keyId is required" });
            return;
          }
          const { isoDate } = getLocalDateInfo(new Date(), pool.config.timeZone);
          store.toggleReleasedForDate(pool.id, isoDate, String(body.keyId), Boolean(body.released));
          const data = await buildFullResponse(pool.id, { forceUsage: false });
          if (pool.config.enabled) {
            scheduleDebouncedSync(pool.id, true);
            data.syncing = true;
          }
          sendJson(req, res, 200, data);
          return;
        }

        if (req.method === "POST" && pathname === "/api/members/release-zero") {
          const { isoDate } = getLocalDateInfo(new Date(), pool.config.timeZone);
          const current = latestSnapshots.get(pool.id) || (await computePoolSnapshot(pool, { forceUsage: false })).snapshot;
          const released = new Set(store.getReleasedForDate(pool.id, isoDate));
          for (const m of current.plan.members) {
            if (m.managed !== false && !m.disabled && m.todaySpendUsd <= 0.005 && (m.baseQuotaUsd || 0) > 0) {
              released.add(m.id);
            }
          }
          store.setReleasedForDate(pool.id, isoDate, [...released]);
          const data = await buildFullResponse(pool.id, { forceUsage: false });
          if (pool.config.enabled) {
            scheduleDebouncedSync(pool.id, true);
            data.syncing = true;
          }
          sendJson(req, res, 200, data);
          return;
        }

        if (req.method === "POST" && pathname === "/api/sync") {
          const data = await buildFullResponse(pool.id, { forceUsage: true });
          if (pool.config.enabled) {
            runBackgroundSync(pool.id, true);
            data.syncing = true;
          }
          sendJson(req, res, 200, data);
          return;
        }

        if (req.method === "POST" && pathname === "/api/restore") {
          const keys = readGatewayKeys(configDir);
          const result = await restoreOriginalLimits({ gatewayKeys: keys, store: store.forPool(pool.id) });
          const data = await buildFullResponse(pool.id, { forceUsage: false });
          sendJson(req, res, 200, { ...data, restoreResult: result });
          return;
        }
      }

      sendJson(req, res, 404, { error: "Not found" });
    } catch (err) {
      sendJson(req, res, 400, { error: err?.message || String(err) });
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", (err) => {
      if (err && err.code === "EADDRINUSE") {
        resolve();
        return;
      }
      reject(err);
    });
    server.listen(port, "127.0.0.1", () => resolve());
  });

  console.log(`[magpie-page-team-pool] listening on http://127.0.0.1:${port} (configDir=${configDir})`);
  return {
    server,
    port,
    close: () => {
      if (timer) clearInterval(timer);
      for (const t of debounceTimers.values()) clearTimeout(t);
      server.close();
    },
  };
}
