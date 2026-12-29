// Pure math for Team Pool capacity calibration, workday calendar, daily rollover, and per-member limits.

export const DEFAULT_PLAN_WEEKLY_USD = {
  pro: 2000,
  prolite: 1050,
  "pro-lite": 1050,
  plus: 200,
  team: 300,
  enterprise: 500,
  free: 0,
};

export function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Format a Date in a given IANA timezone as YYYY-MM-DD and weekday (1=Mon..7=Sun).
 */
export function getLocalDateInfo(date, timeZone = "Asia/Shanghai") {
  const d = date instanceof Date ? date : new Date(date);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(d);

  const map = {};
  for (const p of parts) map[p.type] = p.value;
  const isoDate = `${map.year}-${map.month}-${map.day}`;
  const wdMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
  const weekday = wdMap[map.weekday] || 1;
  return {
    isoDate,
    weekday,
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hhmm: `${map.hour}:${map.minute}`,
  };
}

/**
 * Add `deltaDays` to a YYYY-MM-DD string using pure UTC calendar math.
 */
export function addCalendarDays(isoDate, deltaDays) {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

/**
 * Build the 7-day Monday..Sunday calendar containing `todayIso` (1=Mon..7=Sun).
 * - `holidays`: array of YYYY-MM-DD dates marked as non-working (e.g. "2027-01-01")
 * - `extraWorkdays`: array of YYYY-MM-DD weekend dates marked as makeup workdays
 */
export function buildWeekCalendar(todayIso, todayWeekday, holidays = [], extraWorkdays = []) {
  const holidaySet = new Set(holidays || []);
  const extraSet = new Set(extraWorkdays || []);
  const mondayIso = addCalendarDays(todayIso, -(todayWeekday - 1));
  const days = [];

  for (let i = 0; i < 7; i++) {
    const iso = addCalendarDays(mondayIso, i);
    const weekday = i + 1; // 1=Mon..7=Sun
    const isWeekend = weekday >= 6;
    let isWorkday = !isWeekend;
    if (!isWeekend && holidaySet.has(iso)) isWorkday = false;
    if (isWeekend && extraSet.has(iso)) isWorkday = true;
    days.push({
      iso,
      weekday,
      isWeekend,
      isHoliday: !isWeekend && holidaySet.has(iso),
      isExtraWorkday: isWeekend && extraSet.has(iso),
      isWorkday,
      isToday: iso === todayIso,
      isPast: iso < todayIso,
      isFuture: iso > todayIso,
    });
  }

  const totalWorkdays = Math.max(1, days.filter((d) => d.isWorkday).length);
  const workdaysBeforeToday = days.filter((d) => d.isPast && d.isWorkday).length;
  const todayObj = days.find((d) => d.isToday) || days[0];
  const workdaysThroughToday = workdaysBeforeToday + (todayObj.isWorkday ? 1 : 0);

  return {
    weekStart: mondayIso,
    weekEnd: addCalendarDays(mondayIso, 6),
    todayIso,
    todayIsWorkday: todayObj.isWorkday,
    totalWorkdays,
    workdaysBeforeToday,
    workdaysThroughToday,
    days,
  };
}

/**
 * Check whether an arbitrary YYYY-MM-DD date is a workday given holidays & extraWorkdays.
 */
export function isWorkdayDate(isoDate, holidays = [], extraWorkdays = []) {
  const [y, m, d] = isoDate.split("-").map(Number);
  const utcDay = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0=Sun..6=Sat
  const weekday = utcDay === 0 ? 7 : utcDay; // 1=Mon..7=Sun
  const isWeekend = weekday >= 6;
  const holidaySet = new Set(holidays || []);
  const extraSet = new Set(extraWorkdays || []);
  if (!isWeekend && holidaySet.has(isoDate)) return false;
  if (isWeekend && extraSet.has(isoDate)) return true;
  return !isWeekend;
}

/**
 * Count remaining workdays from `todayIso` up to an account's `resetsAt` timestamp.
 * - If resetsAt is on a future date before 14:00 local time (e.g. Monday 08:12),
 *   that reset day belongs to the next cycle, so count up to the previous day.
 * - If resetsAt is on a future date at/after 14:00 local time (e.g. Wednesday 18:00),
 *   include that day as part of the current cycle.
 * - If resetsAt is today (or in the past), count only today.
 */
export function countRemainingWorkdaysUntilReset({
  todayIso,
  resetsAt,
  timeZone = "Asia/Shanghai",
  holidays = [],
  extraWorkdays = [],
}) {
  if (!resetsAt) return null;
  const resetMs = Date.parse(resetsAt);
  if (!Number.isFinite(resetMs)) return null;
  const resetLocal = getLocalDateInfo(new Date(resetMs), timeZone);
  const resetHour = Number(String(resetLocal.hhmm || "00:00").split(":")[0]) || 0;

  let lastActiveIso = resetLocal.isoDate;
  if (resetLocal.isoDate > todayIso && resetHour < 14) {
    lastActiveIso = addCalendarDays(resetLocal.isoDate, -1);
  }
  if (lastActiveIso < todayIso) {
    lastActiveIso = todayIso;
  }

  let workdays = 0;
  let span = 0;
  let cur = todayIso;
  while (cur <= lastActiveIso && span < 31) {
    if (isWorkdayDate(cur, holidays, extraWorkdays)) workdays++;
    cur = addCalendarDays(cur, 1);
    span++;
  }
  return { remainingWorkdays: workdays, totalDaysSpan: span, lastActiveIso };
}

/**
 * Calibrate weekly USD capacity for each discovered subscription account using
 * Pooled Tier Calibration (同套餐合并校准):
 *   All accounts sharing the same (provider, plan) pool their window spend and used%
 *   to compute one unified, low-noise capacity per plan tier once combined used% >= minTierCalibrationPct.
 *
 * Each account item:
 *   { id, email, provider, plan, usedPct, resetsAt, windowStartIso, windowSpanMs, spentInWindow }
 */
export function calibrateAccounts(accounts, options = {}) {
  const {
    selectedAccounts = null,
    accountCapacityOverrides = {},
    cachedCalibrations = {},
    minTierCalibrationPct = 15,
  } = options;

  const hasExplicitSelection = Array.isArray(selectedAccounts) && selectedAccounts.length > 0;
  const selectedSet = new Set(hasExplicitSelection ? selectedAccounts : []);
  const nextCache = { ...cachedCalibrations };

  // Step 1: Aggregate spent & used% per (provider, plan) tier (subscription accounts only)
  const tierAgg = new Map();
  for (const acct of accounts) {
    if (acct.accountType && acct.accountType !== "subscription") continue;
    const planKey = String(acct.plan || "").toLowerCase().trim();
    if (!planKey || planKey === "free" || planKey === "unknown") continue;
    const usedPct = Number(acct.usedPct);
    const spent = Number(acct.spentInWindow) || 0;
    if (!Number.isFinite(usedPct) || usedPct <= 0 || spent <= 0) continue;

    const tierKey = `${acct.provider || "codex"}:${planKey}`;
    const cur = tierAgg.get(tierKey) || { spent: 0, pct: 0, count: 0 };
    cur.spent += spent;
    cur.pct += usedPct;
    cur.count += 1;
    tierAgg.set(tierKey, cur);
  }

  // Step 2: Compute unified live tier estimate when combined pct >= minTierCalibrationPct
  const tierLiveMap = new Map();
  for (const [tierKey, agg] of tierAgg.entries()) {
    if (agg.pct >= minTierCalibrationPct && agg.spent > 0) {
      const est = Math.round(agg.spent / (agg.pct / 100));
      tierLiveMap.set(tierKey, est);
      nextCache[`tier:${tierKey}`] = {
        capacityUsd: est,
        at: new Date().toISOString(),
        samplePct: round2(agg.pct),
        sampleSpent: round2(agg.spent),
        sampleAccounts: agg.count,
      };
    }
  }

  // Step 3: Assign capacity to each account (all same-plan accounts get the exact same figure unless manually overridden)
  const results = [];
  for (const acct of accounts) {
    const acctType = acct.accountType || "subscription";
    const isNonSub = acctType !== "subscription";
    const provKey = String(acct.provider || "codex").toLowerCase().trim();
    const planKey = String(acct.plan || "").toLowerCase().trim();
    const isFree = planKey === "free";
    const selected = hasExplicitSelection ? selectedSet.has(acct.id) : (!isFree && !isNonSub);
    const usedPct = Number(acct.usedPct);
    const tierKey = `${provKey}:${planKey}`;
    const manualOverride = accountCapacityOverrides[acct.id];
    const hasManual =
      manualOverride !== undefined &&
      manualOverride !== null &&
      manualOverride !== "" &&
      Number.isFinite(Number(manualOverride)) &&
      Number(manualOverride) >= 0;

    const liveEstimate = !isNonSub && tierLiveMap.has(tierKey) ? tierLiveMap.get(tierKey) : null;
    const cached = !isNonSub ? (nextCache[`tier:${tierKey}`]?.capacityUsd ?? nextCache[acct.id]?.capacityUsd ?? null) : null;
    // Only apply ChatGPT/Claude USD plan defaults to codex/openai/claude tiers
    const planFallback =
      !isNonSub && (provKey === "codex" || provKey === "openai" || provKey === "claude")
        ? (DEFAULT_PLAN_WEEKLY_USD[planKey] ?? 0)
        : 0;

    let effectiveCapacityUsd = 0;
    let source = isNonSub ? "payg" : "default";
    if (hasManual) {
      effectiveCapacityUsd = Number(manualOverride);
      source = "manual";
    } else if (isNonSub) {
      effectiveCapacityUsd = 0;
      source = "payg";
    } else if (liveEstimate !== null) {
      effectiveCapacityUsd = liveEstimate;
      source = "live_tier";
    } else if (cached !== null && !isFree) {
      effectiveCapacityUsd = cached;
      source = "cached";
    } else {
      effectiveCapacityUsd = planFallback;
      source = planFallback > 0 || isFree ? "plan_default" : "default";
    }

    const remainingPct = !isNonSub && Number.isFinite(usedPct) ? Math.max(0, 100 - usedPct) : null;
    const estimatedRemainingUsd =
      remainingPct !== null ? round2(effectiveCapacityUsd * (remainingPct / 100)) : null;

    results.push({
      ...acct,
      accountType: acctType,
      selected,
      liveEstimate,
      cachedEstimate: cached,
      planFallback,
      manualOverride: hasManual ? Number(manualOverride) : null,
      effectiveCapacityUsd: round2(effectiveCapacityUsd),
      capacitySource: source,
      remainingPct,
      estimatedRemainingUsd,
    });
  }

  const autoWeeklyBudgetUsd = round2(
    results.filter((a) => a.selected).reduce((sum, a) => sum + a.effectiveCapacityUsd, 0)
  );

  return {
    accounts: results,
    autoWeeklyBudgetUsd,
    updatedCache: nextCache,
  };
}

/**
 * Compute daily budget, shared overflow pool, and per-member effective limits.
 * Supports two budget modes:
 * - "calendar_week": fixed Monday..Sunday weekly budget with cumulative daily rollover.
 * - "reset_aligned": aligns directly to each selected subscription account's live upstream
 *   remaining quota (100% - used%) divided by remaining workdays until its own reset timestamp,
 *   adding back today's in-window spend so today's budget stays rock-solid with zero mid-day drift.
 */
export function computeTeamPoolPlan({
  weekCalendar,
  weeklyBudgetUsd,
  prevDaysSpendUsd,
  members,
  accounts = [],
  budgetMode = "calendar_week",
  hasManualWeeklyBudget = false,
  timeZone = "Asia/Shanghai",
  holidays = [],
  extraWorkdays = [],
  reserveBaseOnOffDays = false,
  globalMaxCapUsd = null,
  safetyMarginMode = "pct",
  safetyMarginPct = 0,
  safetyMarginUsd = 0,
}) {
  const grossWeekly = Math.max(0, Number(weeklyBudgetUsd) || 0);
  let reservedSafetyUsd = 0;
  if (safetyMarginMode === "usd") {
    reservedSafetyUsd = round2(Math.min(grossWeekly, Math.max(0, Number(safetyMarginUsd) || 0)));
  } else {
    const pct = Math.max(0, Math.min(50, Number(safetyMarginPct) || 0));
    reservedSafetyUsd = round2(grossWeekly * (pct / 100));
  }
  const usableWeeklyBudget = round2(Math.max(0, grossWeekly - reservedSafetyUsd));
  const dailyFreshBudget = round2(usableWeeklyBudget / weekCalendar.totalWorkdays);

  const prevSpend = round2(Math.max(0, Number(prevDaysSpendUsd) || 0));

  // Evaluate live upstream remaining across selected subscription accounts (always computed for visibility!)
  const liveSubAccounts = (accounts || []).filter(
    (a) =>
      a.selected &&
      (!a.accountType || a.accountType === "subscription") &&
      Number(a.effectiveCapacityUsd) > 0 &&
      a.estimatedRemainingUsd !== null &&
      a.estimatedRemainingUsd !== undefined
  );
  const liveAccountsRemainingUsd =
    liveSubAccounts.length > 0
      ? round2(liveSubAccounts.reduce((s, a) => s + Math.max(0, Number(a.estimatedRemainingUsd) || 0), 0))
      : null;

  const canUseResetAligned =
    budgetMode === "reset_aligned" &&
    !hasManualWeeklyBudget &&
    liveSubAccounts.length > 0;
  const effectiveBudgetMode = canUseResetAligned ? "reset_aligned" : "calendar_week";

  // Remaining workdays in calendar week (including today if today is a workday)
  const calendarRemainingWorkdays = Math.max(
    0,
    weekCalendar.days.filter((d) => !d.isPast && d.isWorkday).length
  );

  // Baseline calendar-week calculation
  const cumUnlockedBeforeToday = round2(dailyFreshBudget * weekCalendar.workdaysBeforeToday);
  const effectiveWorkdaysThroughToday =
    !weekCalendar.todayIsWorkday && weekCalendar.workdaysBeforeToday === 0
      ? 0
      : weekCalendar.workdaysThroughToday;
  const cumUnlockedThroughToday = round2(
    Math.min(usableWeeklyBudget, dailyFreshBudget * effectiveWorkdaysThroughToday)
  );
  const rawRolloverFromPrev = round2(cumUnlockedBeforeToday - prevSpend);
  let rolloverFromPrev = round2(Math.max(0, rawRolloverFromPrev));
  let todayFreshRelease = weekCalendar.todayIsWorkday ? dailyFreshBudget : 0;
  let todayTotalBudget = round2(Math.max(0, cumUnlockedThroughToday - prevSpend));
  let resetAlignedSummary = null;

  if (canUseResetAligned) {
    // Reconstruct each account's remaining quota at 00:00 today so today's budget doesn't shrink mid-day
    const acctEntries = liveSubAccounts.map((a) => {
      const cap = Math.max(0, Number(a.effectiveCapacityUsd) || 0);
      const curRem = Math.max(0, Number(a.estimatedRemainingUsd) || 0);
      const todayInWin = Math.max(0, Number(a.todaySpentInWindow) || 0);
      const startOfTodayRem = Math.min(cap, round2(curRem + todayInWin));
      const resetInfo = countRemainingWorkdaysUntilReset({
        todayIso: weekCalendar.todayIso,
        resetsAt: a.resetsAt,
        timeZone,
        holidays,
        extraWorkdays,
      });
      const remWorkdays = resetInfo ? resetInfo.remainingWorkdays : calendarRemainingWorkdays;
      return {
        id: a.id,
        startOfTodayRem,
        remWorkdays,
        lastActiveIso: resetInfo?.lastActiveIso || weekCalendar.weekEnd,
      };
    });

    const totalStartOfTodayRem = round2(acctEntries.reduce((s, e) => s + e.startOfTodayRem, 0));
    const usableStartOfTodayRem = round2(Math.max(0, totalStartOfTodayRem - reservedSafetyUsd));
    const reserveRatio = totalStartOfTodayRem > 0 ? usableStartOfTodayRem / totalStartOfTodayRem : 0;

    let sumToday = 0;
    let minRemWd = Infinity;
    let maxRemWd = 0;
    for (const e of acctEntries) {
      const acctUsable = e.startOfTodayRem * reserveRatio;
      const share = e.remWorkdays >= 1 ? acctUsable / e.remWorkdays : acctUsable;
      sumToday += share;
      if (e.remWorkdays < minRemWd) minRemWd = e.remWorkdays;
      if (e.remWorkdays > maxRemWd) maxRemWd = e.remWorkdays;
    }

    todayTotalBudget = round2(sumToday);
    todayFreshRelease = weekCalendar.todayIsWorkday ? dailyFreshBudget : 0;
    rolloverFromPrev = round2(Math.max(0, todayTotalBudget - todayFreshRelease));
    resetAlignedSummary = {
      startOfTodayRemainingUsd: totalStartOfTodayRem,
      usableStartOfTodayRemainingUsd: usableStartOfTodayRem,
      minRemainingWorkdays: Number.isFinite(minRemWd) ? minRemWd : calendarRemainingWorkdays,
      maxRemainingWorkdays: maxRemWd,
    };
  }

  // Decide whether guaranteed base quotas are active today
  const applyBaseToday = weekCalendar.todayIsWorkday || Boolean(reserveBaseOnOffDays);

  const managedMembers = members.filter((m) => m.managed !== false && !m.disabled);

  // Per-member desired base reservation before scaling:
  // If `releasedToday` is true (e.g. member on leave today), release all their UNUSED base
  // into today's shared pool by capping their today base reservation at `min(base, todaySpend)`.
  const desiredBaseById = new Map();
  let releasedTodayTotal = 0;
  for (const m of managedMembers) {
    const configuredBase = Math.max(0, Number(m.baseQuotaUsd) || 0);
    const spent = round2(Math.max(0, Number(m.todaySpendUsd) || 0));
    if (!applyBaseToday) {
      desiredBaseById.set(m.id, 0);
    } else if (m.releasedToday) {
      const kept = round2(Math.min(configuredBase, spent));
      releasedTodayTotal += round2(Math.max(0, configuredBase - kept));
      desiredBaseById.set(m.id, kept);
    } else {
      desiredBaseById.set(m.id, configuredBase);
    }
  }
  releasedTodayTotal = round2(releasedTodayTotal);

  const rawTotalBaseReserved = applyBaseToday
    ? round2([...desiredBaseById.values()].reduce((s, v) => s + v, 0))
    : 0;

  // If today's total budget is smaller than sum of base quotas, scale base quotas proportionally
  const baseScale =
    rawTotalBaseReserved > 0 && todayTotalBudget < rawTotalBaseReserved
      ? todayTotalBudget / rawTotalBaseReserved
      : 1;

  const effectiveTotalBaseReserved = round2(rawTotalBaseReserved * baseScale);
  const sharedPoolInit = round2(Math.max(0, todayTotalBudget - effectiveTotalBaseReserved));

  // Compute today's spend breakdown across managed members
  let todayTeamSpend = 0;
  let sharedPoolUsed = 0;
  let baseQuotaUsedTotal = 0;

  const preliminary = members.map((m) => {
    const spent = round2(Math.max(0, Number(m.todaySpendUsd) || 0));
    if (m.managed === false || m.disabled) {
      return {
        ...m,
        todaySpendUsd: spent,
        effectiveBaseUsd: 0,
        releasedUsd: 0,
        baseUsedUsd: 0,
        poolUsedUsd: 0,
      };
    }
    todayTeamSpend += spent;
    const configuredBase = Math.max(0, Number(m.baseQuotaUsd) || 0);
    const desiredBase = desiredBaseById.get(m.id) ?? 0;
    const effBase = applyBaseToday ? round2(desiredBase * baseScale) : 0;
    const releasedUsd =
      applyBaseToday && m.releasedToday ? round2(Math.max(0, configuredBase - desiredBase)) : 0;
    const baseUsed = round2(Math.min(spent, effBase));
    const poolUsed = round2(Math.max(0, spent - effBase));
    baseQuotaUsedTotal += baseUsed;
    sharedPoolUsed += poolUsed;
    return {
      ...m,
      todaySpendUsd: spent,
      effectiveBaseUsd: effBase,
      releasedUsd,
      baseUsedUsd: baseUsed,
      poolUsedUsd: poolUsed,
    };
  });

  todayTeamSpend = round2(todayTeamSpend);
  baseQuotaUsedTotal = round2(baseQuotaUsedTotal);
  sharedPoolUsed = round2(sharedPoolUsed);

  const sharedPoolRemaining = round2(Math.max(0, sharedPoolInit - sharedPoolUsed));
  const poolExhausted = sharedPoolRemaining <= 0.005;
  const todayTeamRemaining = round2(Math.max(0, todayTotalBudget - todayTeamSpend));

  // Compute each member's target daily limit using the unified anti-burst formula:
  //   rawTarget = max(effectiveBase, todaySpend) + sharedPoolRemaining
  // - If sharedPoolRemaining > 0: user can spend their base + up to the remaining shared pool
  // - If sharedPoolRemaining == 0:
  //     * light user (spent < base): target = base (guaranteed base protected!)
  //     * heavy user (spent >= base): target = spent (immediately locked at current spend!)
  // - Optional personal maxCap (or globalMaxCap) caps target (never below effectiveBase).
  const evaluatedMembers = preliminary.map((m) => {
    if (m.managed === false || m.disabled) {
      return {
        ...m,
        effectiveMaxCapUsd: null,
        targetDailyLimitUsd: null,
        status: m.disabled ? "disabled" : "unmanaged",
      };
    }

    const personalCap =
      m.maxCapUsd !== null && m.maxCapUsd !== undefined && m.maxCapUsd !== "" && Number(m.maxCapUsd) > 0
        ? Number(m.maxCapUsd)
        : null;
    const globalCap =
      globalMaxCapUsd !== null && globalMaxCapUsd !== undefined && globalMaxCapUsd !== "" && Number(globalMaxCapUsd) > 0
        ? Number(globalMaxCapUsd)
        : null;
    const cap = personalCap ?? globalCap;

    const base = m.effectiveBaseUsd;
    const spent = m.todaySpendUsd;

    let target = round2(Math.max(base, spent) + sharedPoolRemaining);
    if (cap !== null) {
      const effectiveCap = Math.max(base, cap);
      target = round2(Math.min(target, effectiveCap));
      // If user already exceeded cap (e.g. cap lowered mid-day), lock at current spend
      if (spent > target) target = spent;
    }

    // Determine human-readable status
    let status = "base";
    if (cap !== null && spent >= Math.max(base, cap) - 0.01) {
      status = "capped_max";
    } else if (m.releasedToday) {
      status = poolExhausted ? "capped_pool_empty" : "released";
    } else if (poolExhausted) {
      if (base <= 0) {
        status = "capped_pool_empty";
      } else if (spent >= base - 0.01) {
        status = "capped_pool_empty";
      } else {
        status = "base_protected";
      }
    } else if (spent > base + 0.01) {
      status = "pool";
    } else {
      status = "base";
    }

    return {
      ...m,
      effectiveMaxCapUsd: cap,
      targetDailyLimitUsd: target,
      status,
    };
  });

  const calendarWeekRemaining = round2(Math.max(0, usableWeeklyBudget - prevSpend - todayTeamSpend));
  const liveUsableRemainingUsd =
    liveAccountsRemainingUsd !== null
      ? round2(Math.max(0, liveAccountsRemainingUsd - reservedSafetyUsd))
      : null;
  const weekRemainingBudget =
    effectiveBudgetMode === "reset_aligned" && liveUsableRemainingUsd !== null
      ? liveUsableRemainingUsd
      : calendarWeekRemaining;
  const remainingGapUsd =
    liveUsableRemainingUsd !== null ? round2(liveUsableRemainingUsd - calendarWeekRemaining) : null;

  return {
    weekCalendar,
    budgetModeRequested: budgetMode === "reset_aligned" ? "reset_aligned" : "calendar_week",
    effectiveBudgetMode,
    resetAlignedSummary,
    weeklyBudgetUsd: round2(weeklyBudgetUsd),
    usableWeeklyBudget,
    liveAccountsRemainingUsd,
    liveUsableRemainingUsd,
    calendarWeekRemaining,
    remainingGapUsd,
    safetyMarginMode: safetyMarginMode === "usd" ? "usd" : "pct",
    safetyMarginPct: Number(safetyMarginPct) || 0,
    safetyMarginUsd: Number(safetyMarginUsd) || 0,
    reservedSafetyUsd,
    dailyFreshBudget,
    todayFreshRelease,
    prevDaysSpendUsd: prevSpend,
    rawRolloverFromPrev,
    rolloverFromPrev,
    todayTotalBudget,
    todayTeamSpend,
    todayTeamRemaining,
    applyBaseToday,
    baseScale: round2(baseScale),
    totalBaseReserved: effectiveTotalBaseReserved,
    releasedTodayTotal,
    baseQuotaUsedTotal,
    sharedPoolInit,
    sharedPoolUsed,
    sharedPoolRemaining,
    poolExhausted,
    weekRemainingBudget,
    members: evaluatedMembers,
  };
}
