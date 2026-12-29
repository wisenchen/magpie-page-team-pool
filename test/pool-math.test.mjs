import test from "node:test";
import assert from "node:assert/strict";
import {
  buildWeekCalendar,
  calibrateAccounts,
  computeTeamPoolPlan,
  countRemainingWorkdaysUntilReset,
} from "../lib/pool-math.mjs";

test("workweek calendar handles holiday override (4-day New Year week)", () => {
  // 2026-12-28 is Monday, 2027-01-01 is Friday (holiday)
  const cal = buildWeekCalendar("2026-12-28", 1, ["2027-01-01"], []);
  assert.equal(cal.weekStart, "2026-12-28");
  assert.equal(cal.weekEnd, "2027-01-03");
  assert.equal(cal.totalWorkdays, 4);
  assert.equal(cal.workdaysBeforeToday, 0);
  assert.equal(cal.workdaysThroughToday, 1);

  const fri = cal.days.find((d) => d.iso === "2027-01-01");
  assert.equal(fri.isHoliday, true);
  assert.equal(fri.isWorkday, false);
});

test("calibrateAccounts pools same-plan accounts for unified low-noise capacity", () => {
  const res = calibrateAccounts(
    [
      // 3 prolite accounts: combined spent = 303.40 + 147.51 + 50.03 = 500.94, combined pct = 28+13+5 = 46%
      // Pooled prolite capacity = Math.round(500.94 / 0.46) = 1089 for ALL 3 prolite accounts!
      { id: "codex/a@x.com", email: "a@x.com", provider: "codex", plan: "prolite", usedPct: 28, spentInWindow: 303.4 },
      { id: "codex/c@x.com", email: "c@x.com", provider: "codex", plan: "prolite", usedPct: 13, spentInWindow: 147.51 },
      { id: "codex/d@x.com", email: "d@x.com", provider: "codex", plan: "prolite", usedPct: 5, spentInWindow: 50.03 },
      // 1 pro account with 7% (< 15% threshold) falls back to plan default $2000 until >= 15%
      { id: "codex/b@x.com", email: "b@x.com", provider: "codex", plan: "pro", usedPct: 7, spentInWindow: 153.6 },
      { id: "codex/free@x.com", email: "free@x.com", provider: "codex", plan: "free", usedPct: 0, spentInWindow: 0 },
    ],
    {}
  );

  const byId = Object.fromEntries(res.accounts.map((a) => [a.id, a]));
  assert.equal(byId["codex/free@x.com"].selected, false);
  // All 3 prolite accounts get the exact same unified capacity $1089
  assert.equal(byId["codex/a@x.com"].effectiveCapacityUsd, 1089);
  assert.equal(byId["codex/c@x.com"].effectiveCapacityUsd, 1089);
  assert.equal(byId["codex/d@x.com"].effectiveCapacityUsd, 1089);
  assert.equal(byId["codex/a@x.com"].capacitySource, "live_tier");
  // Pro account below 15% uses stable plan default $2000
  assert.equal(byId["codex/b@x.com"].effectiveCapacityUsd, 2000);
  assert.equal(byId["codex/b@x.com"].capacitySource, "plan_default");
  assert.equal(res.autoWeeklyBudgetUsd, 1089 * 3 + 2000);
});

test("rollover releases unused Monday base + pool into Tuesday shared pool", () => {
  // Weekly budget = $5000, 5 workdays => $1000/day.
  // 20 members * $40 base = $800 base reserved/day => $200 fresh shared pool/day.
  // Monday actual team spend was $650 (leaving $350 unused).
  // Tuesday total available = $2000 - $650 = $1350.
  // Minus Tuesday's $800 base => Tuesday shared pool init = $550 ($200 + $350 rollover!).
  const calTue = buildWeekCalendar("2026-12-29", 2, [], []);
  const members = Array.from({ length: 20 }, (_, i) => ({
    id: `k${i}`,
    name: `User${i}`,
    managed: true,
    baseQuotaUsd: 40,
    todaySpendUsd: i === 0 ? 140 : i === 1 ? 10 : 0, // User0 ate $100 of pool; User1 inside base
  }));

  const plan = computeTeamPoolPlan({
    weekCalendar: calTue,
    weeklyBudgetUsd: 5000,
    prevDaysSpendUsd: 650,
    members,
  });

  assert.equal(plan.dailyFreshBudget, 1000);
  assert.equal(plan.rolloverFromPrev, 350);
  assert.equal(plan.todayTotalBudget, 1350);
  assert.equal(plan.totalBaseReserved, 800);
  assert.equal(plan.sharedPoolInit, 550);
  assert.equal(plan.sharedPoolUsed, 100);
  assert.equal(plan.sharedPoolRemaining, 450);
  assert.equal(plan.poolExhausted, false);

  // User0 (spent $140, base $40) can draw up to remaining $450 pool => target = 140 + 450 = $590
  assert.equal(plan.members[0].status, "pool");
  assert.equal(plan.members[0].targetDailyLimitUsd, 590);
  // User1 (spent $10, base $40) gets base $40 + remaining $450 pool => target = $490
  assert.equal(plan.members[1].status, "base");
  assert.equal(plan.members[1].targetDailyLimitUsd, 490);
});

test("when shared pool is exhausted, heavy users lock immediately while light users keep guaranteed base", () => {
  const calMon = buildWeekCalendar("2026-12-28", 1, [], []);
  const members = [
    { id: "heavy", name: "Heavy", managed: true, baseQuotaUsd: 40, todaySpendUsd: 240 }, // $200 over base -> drains entire $200 pool!
    { id: "light", name: "Light", managed: true, baseQuotaUsd: 40, todaySpendUsd: 12 },
    { id: "zero", name: "Zero", managed: true, baseQuotaUsd: 0, todaySpendUsd: 0 },
  ];
  // Weekly $1400 / 5 workdays = $280/day. Base = $40+$40+$0 = $80 => Pool = $200.
  const plan = computeTeamPoolPlan({
    weekCalendar: calMon,
    weeklyBudgetUsd: 1400,
    prevDaysSpendUsd: 0,
    members,
  });

  assert.equal(plan.sharedPoolInit, 200);
  assert.equal(plan.sharedPoolRemaining, 0);
  assert.equal(plan.poolExhausted, true);

  // Heavy user locked at current spend ($240)
  assert.equal(plan.members[0].status, "capped_pool_empty");
  assert.equal(plan.members[0].targetDailyLimitUsd, 240);

  // Light user STILL guaranteed their full $40 base quota!
  assert.equal(plan.members[1].status, "base_protected");
  assert.equal(plan.members[1].targetDailyLimitUsd, 40);

  // User with $0 base locked at $0 when pool is empty
  assert.equal(plan.members[2].status, "capped_pool_empty");
  assert.equal(plan.members[2].targetDailyLimitUsd, 0);
});

test("weekend uses remaining weekly rollover pool directly without blocking base reservation", () => {
  // Saturday 2027-01-02 in a 4-workday week (Fri 2027-01-01 holiday)
  const calSat = buildWeekCalendar("2027-01-02", 6, ["2027-01-01"], []);
  const members = [
    { id: "a", name: "Alice", managed: true, baseQuotaUsd: 40, todaySpendUsd: 50 },
    { id: "b", name: "Bob", managed: true, baseQuotaUsd: 40, todaySpendUsd: 0 },
  ];
  const plan = computeTeamPoolPlan({
    weekCalendar: calSat,
    weeklyBudgetUsd: 4000,
    prevDaysSpendUsd: 3600,
    members,
    reserveBaseOnOffDays: false,
  });

  assert.equal(calSat.todayIsWorkday, false);
  assert.equal(plan.todayFreshRelease, 0);
  assert.equal(plan.todayTotalBudget, 400);
  assert.equal(plan.totalBaseReserved, 0);
  assert.equal(plan.sharedPoolInit, 400);
  assert.equal(plan.sharedPoolUsed, 50);
  assert.equal(plan.sharedPoolRemaining, 350);
  assert.equal(plan.members[0].targetDailyLimitUsd, 400);
  assert.equal(plan.members[1].targetDailyLimitUsd, 350);
});

test("early release moves a member's unused base quota into today's shared pool immediately", () => {
  const calMon = buildWeekCalendar("2026-12-28", 1, [], []);
  // Weekly $1000 / 5 = $200/day. 3 members * $40 = $120 base => normally $80 shared pool.
  // Member B (on leave, spent $0) and Member C (partial, spent $10) are released today:
  //   B releases $40, C releases $30 => total released = $70 => shared pool becomes $80 + $70 = $150!
  const members = [
    { id: "a", name: "Alice", managed: true, baseQuotaUsd: 40, todaySpendUsd: 90, releasedToday: false }, // $50 over base
    { id: "b", name: "Bob", managed: true, baseQuotaUsd: 40, todaySpendUsd: 0, releasedToday: true },
    { id: "c", name: "Carol", managed: true, baseQuotaUsd: 40, todaySpendUsd: 10, releasedToday: true },
  ];
  const plan = computeTeamPoolPlan({
    weekCalendar: calMon,
    weeklyBudgetUsd: 1000,
    prevDaysSpendUsd: 0,
    members,
  });

  assert.equal(plan.releasedTodayTotal, 70);
  assert.equal(plan.totalBaseReserved, 50); // Alice $40 + Bob $0 + Carol $10
  assert.equal(plan.sharedPoolInit, 150); // $200 - $50
  assert.equal(plan.sharedPoolUsed, 50); // Alice $50 over base
  assert.equal(plan.sharedPoolRemaining, 100);
  assert.equal(plan.members[1].status, "released");
  assert.equal(plan.members[1].releasedUsd, 40);
  assert.equal(plan.members[2].status, "released");
  assert.equal(plan.members[2].releasedUsd, 30);
});

test("weekly safety reserve supports fixed USD amount as well as percentage", () => {
  const calMon = buildWeekCalendar("2026-12-28", 1, [], []);
  const members = [{ id: "a", name: "Alice", managed: true, baseQuotaUsd: 40, todaySpendUsd: 0 }];

  const planUsd = computeTeamPoolPlan({
    weekCalendar: calMon,
    weeklyBudgetUsd: 5300,
    prevDaysSpendUsd: 0,
    members,
    safetyMarginMode: "usd",
    safetyMarginUsd: 300,
  });
  assert.equal(planUsd.reservedSafetyUsd, 300);
  assert.equal(planUsd.usableWeeklyBudget, 5000);
  assert.equal(planUsd.dailyFreshBudget, 1000);

  const planPct = computeTeamPoolPlan({
    weekCalendar: calMon,
    weeklyBudgetUsd: 5000,
    prevDaysSpendUsd: 0,
    members,
    safetyMarginMode: "pct",
    safetyMarginPct: 10,
  });
  assert.equal(planPct.reservedSafetyUsd, 500);
  assert.equal(planPct.usableWeeklyBudget, 4500);
  assert.equal(planPct.dailyFreshBudget, 900);
});

test("countRemainingWorkdaysUntilReset handles morning vs afternoon resets and holidays", () => {
  // Tuesday 2026-12-29, Friday 2027-01-01 is holiday.
  // Account resets Monday 2027-01-04 08:12 Asia/Shanghai (= 00:12Z): morning reset belongs to NEXT cycle -> Tue, Wed, Thu = 3 workdays
  const monMorning = countRemainingWorkdaysUntilReset({
    todayIso: "2026-12-29",
    resetsAt: "2027-01-04T00:12:00Z",
    timeZone: "Asia/Shanghai",
    holidays: ["2027-01-01"],
  });
  assert.equal(monMorning.remainingWorkdays, 3);
  assert.equal(monMorning.lastActiveIso, "2027-01-03");

  // Account resets Wednesday 2026-12-30 18:00 Asia/Shanghai (= 10:00Z): afternoon reset includes Wed -> Tue, Wed = 2 workdays
  const wedEvening = countRemainingWorkdaysUntilReset({
    todayIso: "2026-12-29",
    resetsAt: "2026-12-30T10:00:00Z",
    timeZone: "Asia/Shanghai",
    holidays: ["2027-01-01"],
  });
  assert.equal(wedEvening.remainingWorkdays, 2);
  assert.equal(wedEvening.lastActiveIso, "2026-12-30");
});

test("reset_aligned mode adapts to mid-week installs, staggered resets, and stays drift-free all day", () => {
  // Tuesday 2026-12-29, Fri 2027-01-01 holiday.
  const calTue = buildWeekCalendar("2026-12-29", 2, ["2027-01-01"], []);
  const members = [
    { id: "u1", name: "Alice", managed: true, baseQuotaUsd: 40, todaySpendUsd: 100 },
    { id: "u2", name: "Bob", managed: true, baseQuotaUsd: 40, todaySpendUsd: 0 },
  ];

  // Morning snapshot (0 spent today):
  //   Acct A ($1000 cap, 40% used -> $600 left, resets Wed 18:00 -> 2 workdays) => $300/day
  //   Acct B ($2000 cap, 25% used -> $1500 left, resets Mon 08:12 -> 3 workdays) => $500/day
  //   Total today budget = $800
  const planMorning = computeTeamPoolPlan({
    weekCalendar: calTue,
    weeklyBudgetUsd: 3000,
    prevDaysSpendUsd: 0,
    members: members.map((m) => ({ ...m, todaySpendUsd: 0 })),
    budgetMode: "reset_aligned",
    timeZone: "Asia/Shanghai",
    holidays: ["2027-01-01"],
    accounts: [
      { id: "codex/a", selected: true, accountType: "subscription", effectiveCapacityUsd: 1000, estimatedRemainingUsd: 600, todaySpentInWindow: 0, resetsAt: "2026-12-30T10:00:00Z" },
      { id: "codex/b", selected: true, accountType: "subscription", effectiveCapacityUsd: 2000, estimatedRemainingUsd: 1500, todaySpentInWindow: 0, resetsAt: "2027-01-04T00:12:00Z" },
    ],
  });
  assert.equal(planMorning.effectiveBudgetMode, "reset_aligned");
  assert.equal(planMorning.todayTotalBudget, 800);

  // Mid-day snapshot after Alice spent $100 on Acct A (so Acct A live remaining dropped $600 -> $500):
  //   startOfTodayRem(A) = $500 + $100 = $600 -> todayTotalBudget MUST remain $800 (zero drift!)
  const planMidday = computeTeamPoolPlan({
    weekCalendar: calTue,
    weeklyBudgetUsd: 3000,
    prevDaysSpendUsd: 0,
    members,
    budgetMode: "reset_aligned",
    timeZone: "Asia/Shanghai",
    holidays: ["2027-01-01"],
    accounts: [
      { id: "codex/a", selected: true, accountType: "subscription", effectiveCapacityUsd: 1000, estimatedRemainingUsd: 500, todaySpentInWindow: 100, resetsAt: "2026-12-30T10:00:00Z" },
      { id: "codex/b", selected: true, accountType: "subscription", effectiveCapacityUsd: 2000, estimatedRemainingUsd: 1500, todaySpentInWindow: 0, resetsAt: "2027-01-04T00:12:00Z" },
    ],
  });
  assert.equal(planMidday.todayTotalBudget, 800);
  assert.equal(planMidday.liveAccountsRemainingUsd, 2000);
  assert.equal(planMidday.weekRemainingBudget, 2000);
});


