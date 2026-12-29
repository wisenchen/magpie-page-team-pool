// Persistent multi-pool state store under <configDir>/magpie-team-pool/state.json (mode 0600).
// Automatically and losslessly migrates legacy v1 single-pool state files into v2 multi-pool format.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const DEFAULT_CONFIG = {
  // Start in Observe-Only mode by default so fresh installs never mutate gateway keys unexpectedly.
  enabled: false,
  provider: "codex",
  modelPattern: "codex/*",
  timeZone: "Asia/Shanghai",
  syncIntervalSec: 30,
  syncDeadbandUsd: 2.0,
  safetyMarginMode: "usd", // "usd" | "pct"
  safetyMarginUsd: 0,
  safetyMarginPct: 0,
  budgetMode: "reset_aligned", // "reset_aligned" | "calendar_week"
  manualWeeklyBudgetUsd: null, // null => auto-sum from selected accounts
  selectedAccounts: [], // empty => auto-select all non-free subscription accounts for `provider`
  accountCapacityOverrides: {}, // { "codex/email": 1100 }
  defaultBaseQuotaUsd: 40,
  globalMaxCapUsd: null, // null => unlimited from shared pool
  reserveBaseOnOffDays: false,
  holidays: [], // ["2027-01-01"]
  extraWorkdays: [], // ["2027-01-03"]
  memberSettings: {}, // { [keyId]: { managed: true, baseQuotaUsd: 40, maxCapUsd: null } }
  webhookUrl: "", // optional DingTalk / Feishu / Slack / generic webhook
  notifyAtPoolPct: 85,
};

export function normalizeModelPattern(pat) {
  const s = String(pat ?? "").trim();
  return s === "*" ? "" : s;
}

/**
 * Determine whether two model patterns have an exact conflict or a scope overlap.
 * Exact conflict: same normalized pattern -> disallowed (would overwrite each other's Magpie rule).
 * Overlap: one covers the other (e.g. "" vs "codex/*", or "codex/*" vs "codex/gpt-6.3-astra").
 */
export function compareModelPatterns(patA, patB) {
  const a = normalizeModelPattern(patA);
  const b = normalizeModelPattern(patB);
  if (a === b) return "exact";
  if (a === "" || b === "") return "overlap";
  if (a.endsWith("/*") && b.startsWith(a.slice(0, -1))) return "overlap";
  if (b.endsWith("/*") && a.startsWith(b.slice(0, -1))) return "overlap";
  return "none";
}

function defaultPoolNameForPattern(modelPattern) {
  const pat = normalizeModelPattern(modelPattern);
  if (!pat) return "全模型团队池";
  const prov = pat.includes("/") ? pat.slice(0, pat.indexOf("/")) : pat;
  const map = {
    codex: "ChatGPT 团队池",
    claude: "Claude 团队池",
    deepseek: "DeepSeek 团队池",
    zhipu: "智谱 GLM 团队池",
    qwen: "Qwen 团队池",
    gemini: "Gemini 团队池",
  };
  if (pat.endsWith("/*") && map[prov]) return map[prov];
  return `${pat} 团队池`;
}

function sanitizeConfig(raw = {}) {
  const base = structuredClone(DEFAULT_CONFIG);
  const merged = {
    ...base,
    ...raw,
    modelPattern: raw.modelPattern !== undefined ? normalizeModelPattern(raw.modelPattern) : base.modelPattern,
    accountCapacityOverrides: {},
    memberSettings: { ...(raw.memberSettings || {}) },
    selectedAccounts: Array.isArray(raw.selectedAccounts) ? [...raw.selectedAccounts] : [],
    holidays: Array.isArray(raw.holidays) ? [...raw.holidays] : [],
    extraWorkdays: Array.isArray(raw.extraWorkdays) ? [...raw.extraWorkdays] : [],
  };
  for (const [ak, av] of Object.entries(raw.accountCapacityOverrides || {})) {
    if (av !== null && av !== undefined && av !== "" && Number.isFinite(Number(av))) {
      merged.accountCapacityOverrides[ak] = Number(av);
    }
  }
  return merged;
}

export function createPoolRecord({ id, name, config = {}, backups = {}, releasedByDate = {}, lastNotified = {}, lastSync = null } = {}) {
  const cleanCfg = sanitizeConfig(config);
  return {
    id: id || `pool_${crypto.randomBytes(4).toString("hex")}`,
    name: String(name || "").trim() || defaultPoolNameForPattern(cleanCfg.modelPattern),
    createdAt: new Date().toISOString(),
    config: cleanCfg,
    backups: { ...(backups || {}) },
    releasedByDate: { ...(releasedByDate || {}) },
    lastNotified: { ...(lastNotified || {}) },
    lastSync: lastSync || null,
  };
}

export function createDefaultState() {
  return {
    version: 2,
    activePoolId: null,
    pools: [],
    calibrationCache: {}, // shared across pools: { [tierOrAccountKey]: { capacityUsd, at, ... } }
  };
}

export class StateStore {
  constructor(configDir) {
    this.dir = path.join(configDir, "magpie-team-pool");
    this.file = path.join(this.dir, "state.json");
    this.state = this._load();
  }

  _load() {
    const base = createDefaultState();
    try {
      if (!fs.existsSync(this.file)) return base;
      const raw = fs.readFileSync(this.file, "utf8");
      const parsed = JSON.parse(raw);

      // v2 multi-pool schema
      if (parsed && parsed.version === 2 && Array.isArray(parsed.pools)) {
        const pools = parsed.pools.map((p) =>
          createPoolRecord({
            id: p.id,
            name: p.name,
            config: p.config,
            backups: p.backups,
            releasedByDate: p.releasedByDate,
            lastNotified: p.lastNotified,
            lastSync: p.lastSync,
          })
        );
        const activeValid = pools.some((p) => p.id === parsed.activePoolId);
        return {
          version: 2,
          activePoolId: activeValid ? parsed.activePoolId : (pools[0]?.id || null),
          pools,
          calibrationCache: { ...(parsed.calibrationCache || {}) },
        };
      }

      // Seamless v1 -> v2 migration (preserves live config, backups, releases, calibration cache)
      if (parsed && parsed.config) {
        const migratedPool = createPoolRecord({
          id: "pool_default",
          name: defaultPoolNameForPattern(parsed.config.modelPattern),
          config: parsed.config,
          backups: parsed.backups || {},
          releasedByDate: parsed.releasedByDate || {},
          lastNotified: parsed.lastNotified || {},
          lastSync: parsed.lastSync || null,
        });
        const next = {
          version: 2,
          activePoolId: migratedPool.id,
          pools: [migratedPool],
          calibrationCache: { ...(parsed.calibrationCache || {}) },
        };
        this.state = next;
        this.save();
        return next;
      }

      return base;
    } catch {
      return base;
    }
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  getPools() {
    return this.state.pools;
  }

  getPool(poolId) {
    if (poolId) {
      const found = this.state.pools.find((p) => p.id === poolId);
      if (found) return found;
    }
    if (this.state.activePoolId) {
      const active = this.state.pools.find((p) => p.id === this.state.activePoolId);
      if (active) return active;
    }
    return this.state.pools[0] || null;
  }

  setActivePool(poolId) {
    const found = this.state.pools.find((p) => p.id === poolId);
    if (!found) throw new Error(`Pool not found: ${poolId}`);
    this.state.activePoolId = found.id;
    this.save();
    return found;
  }

  /**
   * Check whether `modelPattern` conflicts with (exact match) or overlaps any existing pool.
   */
  checkPatternConflict(modelPattern, excludePoolId = null) {
    const norm = normalizeModelPattern(modelPattern);
    let exact = null;
    const overlaps = [];
    for (const p of this.state.pools) {
      if (excludePoolId && p.id === excludePoolId) continue;
      const rel = compareModelPatterns(norm, p.config.modelPattern);
      if (rel === "exact") {
        exact = { id: p.id, name: p.name, modelPattern: p.config.modelPattern };
      } else if (rel === "overlap") {
        overlaps.push({ id: p.id, name: p.name, modelPattern: p.config.modelPattern });
      }
    }
    return { exact, overlaps };
  }

  createPool({ name, config = {} } = {}) {
    const normPattern = normalizeModelPattern(config.modelPattern ?? "");
    const conflict = this.checkPatternConflict(normPattern);
    if (conflict.exact) {
      throw new Error(
        `已存在相同模型规则「${normPattern || "全部模型"}」的池子（${conflict.exact.name}），请直接编辑该池子或选择其他模型规则。`
      );
    }
    const pool = createPoolRecord({
      name,
      config: { ...config, modelPattern: normPattern },
    });
    this.state.pools.push(pool);
    this.state.activePoolId = pool.id;
    this.save();
    return pool;
  }

  renamePool(poolId, name) {
    const pool = this.getPool(poolId);
    if (!pool) throw new Error("Pool not found");
    const clean = String(name || "").trim();
    if (!clean) throw new Error("Pool name cannot be empty");
    pool.name = clean;
    this.save();
    return pool;
  }

  deletePool(poolId) {
    const idx = this.state.pools.findIndex((p) => p.id === poolId);
    if (idx < 0) throw new Error("Pool not found");
    const [removed] = this.state.pools.splice(idx, 1);
    if (this.state.activePoolId === poolId) {
      this.state.activePoolId = this.state.pools[0]?.id || null;
    }
    this.save();
    return removed;
  }

  updatePoolConfig(poolId, patch) {
    const pool = this.getPool(poolId);
    if (!pool) throw new Error("Pool not found");
    const cfg = pool.config;

    if (patch.modelPattern !== undefined) {
      const nextPat = normalizeModelPattern(patch.modelPattern);
      const conflict = this.checkPatternConflict(nextPat, pool.id);
      if (conflict.exact) {
        throw new Error(
          `模型规则「${nextPat || "全部模型"}」已被池子「${conflict.exact.name}」使用，不可重复配置。`
        );
      }
      patch = { ...patch, modelPattern: nextPat };
    }

    const allowed = Object.keys(DEFAULT_CONFIG);
    for (const k of allowed) {
      if (patch[k] !== undefined) {
        if (k === "memberSettings" && typeof patch[k] === "object" && patch[k] !== null) {
          cfg.memberSettings = { ...cfg.memberSettings, ...patch[k] };
        } else if (k === "accountCapacityOverrides" && typeof patch[k] === "object" && patch[k] !== null) {
          const cleaned = {};
          for (const [ak, av] of Object.entries(patch[k])) {
            if (av !== null && av !== undefined && av !== "" && Number.isFinite(Number(av))) {
              cleaned[ak] = Number(av);
            }
          }
          cfg.accountCapacityOverrides = cleaned;
        } else {
          cfg[k] = patch[k];
        }
      }
    }
    this.save();
    return cfg;
  }

  updateMemberSetting(poolId, keyId, patch) {
    const pool = this.getPool(poolId);
    if (!pool) throw new Error("Pool not found");
    const prev = pool.config.memberSettings[keyId] || {};
    pool.config.memberSettings[keyId] = { ...prev, ...patch };
    this.save();
    return pool.config.memberSettings[keyId];
  }

  setCalibrationCache(nextCache) {
    this.state.calibrationCache = nextCache;
    this.save();
  }

  ensureBackup(poolId, keyObj) {
    const pool = this.getPool(poolId);
    if (!pool) return false;
    if (pool.backups[keyObj.id]) return false;
    pool.backups[keyObj.id] = {
      savedAt: new Date().toISOString(),
      name: keyObj.name,
      originalLimit: keyObj.limit ? structuredClone(keyObj.limit) : null,
      originalLimits: Array.isArray(keyObj.limits) ? structuredClone(keyObj.limits) : null,
    };
    this.save();
    return true;
  }

  clearBackup(poolId, keyId) {
    const pool = this.getPool(poolId);
    if (!pool) return;
    delete pool.backups[keyId];
    this.save();
  }

  getReleasedForDate(poolId, isoDate) {
    const pool = this.getPool(poolId);
    const arr = pool?.releasedByDate?.[isoDate];
    return Array.isArray(arr) ? arr : [];
  }

  setReleasedForDate(poolId, isoDate, keyIds) {
    const pool = this.getPool(poolId);
    if (!pool) return [];
    if (!pool.releasedByDate) pool.releasedByDate = {};
    pool.releasedByDate[isoDate] = [...new Set(keyIds.map(String))];
    const keys = Object.keys(pool.releasedByDate).sort();
    while (keys.length > 14) {
      delete pool.releasedByDate[keys.shift()];
    }
    this.save();
    return pool.releasedByDate[isoDate];
  }

  toggleReleasedForDate(poolId, isoDate, keyId, released) {
    const set = new Set(this.getReleasedForDate(poolId, isoDate));
    if (released) set.add(String(keyId));
    else set.delete(String(keyId));
    return this.setReleasedForDate(poolId, isoDate, [...set]);
  }

  setLastSync(poolId, info) {
    const pool = this.getPool(poolId);
    if (!pool) return;
    pool.lastSync = info;
    this.save();
  }

  /**
   * Scoped pool adapter passed to enforcer.mjs so each pool operates strictly on its own backups & config.
   */
  forPool(poolId) {
    const self = this;
    return {
      poolId,
      getConfig: () => self.getPool(poolId)?.config,
      getBackups: () => ({ ...(self.getPool(poolId)?.backups || {}) }),
      ensureBackup: (keyObj) => self.ensureBackup(poolId, keyObj),
      clearBackup: (keyId) => self.clearBackup(poolId, keyId),
      updateConfig: (patch) => self.updatePoolConfig(poolId, patch),
    };
  }
}
