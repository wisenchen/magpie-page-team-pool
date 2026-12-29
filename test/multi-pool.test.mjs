import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compareModelPatterns, StateStore } from "../lib/store.mjs";
import { readSubscriptionAccounts } from "../lib/magpie-data.mjs";
import { calibrateAccounts } from "../lib/pool-math.mjs";

function makeTempConfigDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "magpie-pool-test-"));
}

test("compareModelPatterns detects exact conflicts, overlaps, and independent scopes", () => {
  assert.equal(compareModelPatterns("codex/*", "codex/*"), "exact");
  assert.equal(compareModelPatterns("", "*"), "exact");
  assert.equal(compareModelPatterns("", "codex/*"), "overlap");
  assert.equal(compareModelPatterns("codex/*", "codex/gpt-6.3-astra"), "overlap");
  assert.equal(compareModelPatterns("codex/*", "deepseek/*"), "none");
  assert.equal(compareModelPatterns("zhipu/*", "qwen/*"), "none");
});

test("StateStore migrates v1 single-pool state losslessly into v2 multi-pool", () => {
  const dir = makeTempConfigDir();
  try {
    const storeDir = path.join(dir, "magpie-team-pool");
    fs.mkdirSync(storeDir, { recursive: true });
    const v1 = {
      version: 1,
      config: {
        enabled: true,
        provider: "codex",
        modelPattern: "codex/*",
        defaultBaseQuotaUsd: 40,
        holidays: ["2027-01-01"],
        memberSettings: { k1: { managed: true, baseQuotaUsd: 50, maxCapUsd: null } },
      },
      calibrationCache: { "tier:codex:prolite": { capacityUsd: 1086 } },
      backups: { k1: { savedAt: "2026-12-28T00:00:00Z", name: "Alice", originalLimit: { period: "day", cost: 200, models: ["codex/*"] } } },
      releasedByDate: { "2026-12-28": ["k2"] },
    };
    fs.writeFileSync(path.join(storeDir, "state.json"), JSON.stringify(v1));

    const store = new StateStore(dir);
    assert.equal(store.state.version, 2);
    assert.equal(store.getPools().length, 1);
    const pool = store.getPool();
    assert.equal(pool.id, "pool_default");
    assert.equal(pool.name, "ChatGPT 团队池");
    assert.equal(pool.config.enabled, true);
    assert.equal(pool.config.modelPattern, "codex/*");
    assert.deepEqual(pool.config.holidays, ["2027-01-01"]);
    assert.equal(pool.backups.k1.originalLimit.cost, 200);
    assert.deepEqual(store.getReleasedForDate(pool.id, "2026-12-28"), ["k2"]);
    assert.equal(store.state.calibrationCache["tier:codex:prolite"].capacityUsd, 1086);

    // Creating a duplicate codex/* pool must fail
    assert.throws(() => store.createPool({ name: "Dup", config: { modelPattern: "codex/*" } }));

    // Creating an independent deepseek/* pool succeeds with zero conflict
    const dsPool = store.createPool({ name: "DeepSeek 池", config: { modelPattern: "deepseek/*", manualWeeklyBudgetUsd: 300 } });
    assert.equal(store.getPools().length, 2);
    assert.equal(store.state.activePoolId, dsPool.id);
    assert.equal(store.checkPatternConflict("", dsPool.id).overlaps.length, 1); // overlaps codex/*
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fresh StateStore starts empty so Setup Wizard runs on first install", () => {
  const dir = makeTempConfigDir();
  try {
    const store = new StateStore(dir);
    assert.equal(store.state.version, 2);
    assert.equal(store.getPools().length, 0);
    assert.equal(store.state.activePoolId, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("readSubscriptionAccounts discovers subscription, balance, and API-key providers cleanly", () => {
  const dir = makeTempConfigDir();
  try {
    fs.writeFileSync(
      path.join(dir, "providers.json"),
      JSON.stringify({
        providers: [
          { id: "codex", name: "" },
          { id: "deepseek", name: "DeepSeek" },
          { id: "zhipu", name: "Zhipu GLM" },
          { id: "qwen", name: "qwen" },
        ],
      })
    );
    fs.writeFileSync(
      path.join(dir, "quotas.json"),
      JSON.stringify({
        "codex/a@x.com": { quota: { plan: "prolite", user: "a@x.com", windows: [{ name: "7 days", used: 20 }] } },
        "deepseek/balance abc123456789": { quota: { balance: "¥-0.89", windows: [] } },
        "zhipu/plan def123456789": { quota: { plan: "pro", windows: [{ name: "7 days", used: 20 }] } },
      })
    );

    const ds = readSubscriptionAccounts(dir, "deepseek");
    assert.equal(ds.length, 1);
    assert.equal(ds[0].accountType, "balance");
    assert.equal(ds[0].balanceText, "¥-0.89");

    const qwen = readSubscriptionAccounts(dir, "qwen");
    assert.equal(qwen.length, 1);
    assert.equal(qwen[0].accountType, "api_key");

    const zhipu = readSubscriptionAccounts(dir, "zhipu");
    assert.equal(zhipu.length, 1);
    assert.equal(zhipu[0].accountType, "subscription");

    // Non-codex subscription without live spend should NOT falsely inherit ChatGPT $2000 Pro default
    const calZhipu = calibrateAccounts(zhipu, {});
    assert.equal(calZhipu.accounts[0].effectiveCapacityUsd, 0);

    // Balance & API-key accounts default to unselected and $0 auto capacity
    const all = readSubscriptionAccounts(dir, "");
    assert.equal(all.length, 4);
    const calAll = calibrateAccounts(all, {});
    const dsCal = calAll.accounts.find((a) => a.provider === "deepseek");
    const qwenCal = calAll.accounts.find((a) => a.provider === "qwen");
    assert.equal(dsCal.selected, false);
    assert.equal(qwenCal.selected, false);
    assert.equal(dsCal.capacitySource, "payg");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
