// Safe, conflict-free gateway-key limit synchronizer using official `magpie gateway-key limit` CLI.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveMagpieBin } from "./magpie-data.mjs";
import { round2 } from "./pool-math.mjs";

const execFileAsync = promisify(execFile);

function matchesManagedRule(rule, modelPattern) {
  if (!rule || rule.period !== "day") return false;
  const models = Array.isArray(rule.models) ? rule.models : [];
  if (!modelPattern) return models.length === 0;
  return models.length === 1 && models[0] === modelPattern;
}

/**
 * Inspect existing rules on a gateway key and find the managed daily rule (if any).
 */
export function findManagedRuleInfo(keyObj, modelPattern) {
  const allRules = [];
  if (keyObj.limit) allRules.push({ slot: "primary", index: 1, rule: keyObj.limit });
  if (Array.isArray(keyObj.limits)) {
    keyObj.limits.forEach((r, i) => {
      allRules.push({ slot: "extra", index: (keyObj.limit ? 2 : 1) + i, rule: r });
    });
  }

  const matched = allRules.find((x) => matchesManagedRule(x.rule, modelPattern)) || null;
  return {
    allRules,
    matched,
    hasOtherRules: allRules.some((x) => !matchesManagedRule(x.rule, modelPattern)),
    currentCostUsd: matched && Number.isFinite(Number(matched.rule.cost)) ? Number(matched.rule.cost) : null,
    cacheReads: matched ? Boolean(matched.rule.cacheReads) : true,
  };
}

/**
 * Apply target daily limits to managed gateway keys via `magpie gateway-key limit`.
 * Preserves all non-matching limits (e.g. weekly caps or other models).
 */
export async function syncManagedLimits({
  plan,
  gatewayKeys,
  store,
  force = false,
}) {
  const cfg = store.getConfig();
  if (!cfg.enabled) {
    return { mode: "observe", updated: [], skipped: plan.members.length, errors: [] };
  }

  const bin = resolveMagpieBin();
  const keyMap = new Map(gatewayKeys.map((k) => [k.id, k]));
  const deadband = Math.max(0.5, Number(cfg.syncDeadbandUsd) || 2.0);
  const updated = [];
  const errors = [];
  let skipped = 0;

  for (const m of plan.members) {
    if (m.managed === false || m.disabled || m.targetDailyLimitUsd === null) {
      skipped++;
      continue;
    }
    const keyObj = keyMap.get(m.id);
    if (!keyObj) {
      skipped++;
      continue;
    }

    const ruleInfo = findManagedRuleInfo(keyObj, cfg.modelPattern);
    const target = Math.max(0.01, round2(m.targetDailyLimitUsd));
    const current = ruleInfo.currentCostUsd;

    // Decide whether to update:
    // - Always update if no managed rule exists yet, or force=true
    // - Always update if pool is exhausted and current > target + 0.05 (tighten lock immediately!)
    // - Otherwise apply hysteresis deadband to prevent unnecessary CLI churn
    const needTightenLock = plan.poolExhausted && (current === null || current > target + 0.05);
    const needUpdate =
      force ||
      current === null ||
      needTightenLock ||
      Math.abs(target - current) >= deadband;

    if (!needUpdate) {
      skipped++;
      continue;
    }

    // Save original limit backup once before our first write to this key
    store.ensureBackup(keyObj);

    try {
      const args = ["gateway-key", "limit", m.id];
      const useCacheReads = ruleInfo.cacheReads;

      if (ruleInfo.matched && ruleInfo.matched.slot === "primary") {
        // Primary limit is already our managed (day, modelPattern) rule -> replace primary directly
        args.push("day", "--cost", target.toFixed(2));
        if (useCacheReads) args.push("--cache-reads");
        if (cfg.modelPattern) args.push("--model", cfg.modelPattern);
        await execFileAsync(bin, args, { timeout: 10000 });
      } else if (ruleInfo.matched && ruleInfo.matched.slot === "extra") {
        // Remove the previous extra rule by index, then add updated extra rule so other rules stay untouched
        await execFileAsync(bin, ["gateway-key", "limit", m.id, "remove", String(ruleInfo.matched.index)], {
          timeout: 10000,
        });
        const addArgs = ["gateway-key", "limit", m.id, "add", "day", "--cost", target.toFixed(2)];
        if (useCacheReads) addArgs.push("--cache-reads");
        if (cfg.modelPattern) addArgs.push("--model", cfg.modelPattern);
        await execFileAsync(bin, addArgs, { timeout: 10000 });
      } else if (ruleInfo.hasOtherRules) {
        // Preserve user's existing primary/other rules by adding our daily rule alongside them
        const addArgs = ["gateway-key", "limit", m.id, "add", "day", "--cost", target.toFixed(2)];
        if (useCacheReads) addArgs.push("--cache-reads");
        if (cfg.modelPattern) addArgs.push("--model", cfg.modelPattern);
        await execFileAsync(bin, addArgs, { timeout: 10000 });
      } else {
        // Key has no limits at all -> set primary daily limit
        args.push("day", "--cost", target.toFixed(2));
        if (useCacheReads) args.push("--cache-reads");
        if (cfg.modelPattern) args.push("--model", cfg.modelPattern);
        await execFileAsync(bin, args, { timeout: 10000 });
      }

      updated.push({
        id: m.id,
        name: m.name,
        from: current,
        to: target,
        status: m.status,
      });
    } catch (err) {
      errors.push({
        id: m.id,
        name: m.name,
        error: err?.stderr || err?.message || String(err),
      });
    }
  }

  return { mode: "enforce", updated, skipped, errors };
}

/**
 * Restore all backed-up gateway keys for THIS pool to their original limits and turn enforcement off.
 * Multi-pool safe: NEVER wipes rules owned by other pools or manual rules.
 */
export async function restoreOriginalLimits({ gatewayKeys, store }) {
  const bin = resolveMagpieBin();
  const cfg = store.getConfig();
  const backups = typeof store.getBackups === "function" ? store.getBackups() : { ...(store.state?.backups || {}) };
  const keyMap = new Map(gatewayKeys.map((k) => [k.id, k]));
  const restored = [];
  const errors = [];

  for (const [keyId, snap] of Object.entries(backups)) {
    const keyObj = keyMap.get(keyId);
    if (!keyObj) {
      store.clearBackup(keyId);
      continue;
    }
    try {
      const ruleInfo = findManagedRuleInfo(keyObj, cfg.modelPattern);
      const origPrimary = snap.originalLimit;

      if (origPrimary && matchesManagedRule(origPrimary, cfg.modelPattern)) {
        // Restore exact original daily cost for this pool's managed rule
        const args = ["gateway-key", "limit", keyId, "day", "--cost", Number(origPrimary.cost).toFixed(2)];
        if (origPrimary.cacheReads) args.push("--cache-reads");
        if (Array.isArray(origPrimary.models) && origPrimary.models[0]) {
          args.push("--model", origPrimary.models[0]);
        }
        await execFileAsync(bin, args, { timeout: 10000 });
      } else if (ruleInfo.matched && ruleInfo.hasOtherRules) {
        // Other rules (e.g. another pool or manual rule) exist on this key -> remove ONLY our managed rule!
        await execFileAsync(bin, ["gateway-key", "limit", keyId, "remove", String(ruleInfo.matched.index)], {
          timeout: 10000,
        });
      } else if (!origPrimary && (!snap.originalLimits || snap.originalLimits.length === 0) && !ruleInfo.hasOtherRules) {
        // Key originally had no limits and has no other rules now -> turn off cleanly
        await execFileAsync(bin, ["gateway-key", "limit", keyId, "off"], { timeout: 10000 });
      } else if (ruleInfo.matched && ruleInfo.matched.slot === "extra") {
        // Remove only the extra rule we added
        await execFileAsync(bin, ["gateway-key", "limit", keyId, "remove", String(ruleInfo.matched.index)], {
          timeout: 10000,
        });
      }

      store.clearBackup(keyId);
      restored.push({ id: keyId, name: snap.name });
    } catch (err) {
      errors.push({ id: keyId, name: snap.name, error: err?.stderr || err?.message || String(err) });
    }
  }

  store.updateConfig({ enabled: false });
  return { restored, errors };
}
