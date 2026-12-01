import { Doctor, Schedule, Assignment, CustomHoliday, Carryover, LockedSlots } from "./types";
import {
  getDatesInPeriod,
  getDayType,
  getShiftUnits,
  getTargetUnits,
  getAdjustedTarget,
  toDateString,
  isWeekendOrHoliday,
} from "./holidays";

interface DoctorState {
  doctor: Doctor;
  target: number;
  baseTarget: number;
  accumulated: number;
  shiftCount: number;
  shiftTotal: number;            // 累積シフト回数（繰り越し含む）
  weekendHolidayCount: number;   // 今月の土日祝シフト回数（上限チェック用）
  weekendHolidayTotal: number;   // 累積土日祝回数（繰り越し含む、公平性ソート用）
  weekendOncallCount: number;    // 今月の土日祝当直回数（2か月3回制限用）
  weekendOncallLastMonth: number;// 先月の土日祝当直回数（carryoverから）
  lastShiftDate: string | null;
  lastOncallDate: string | null; // 当直-当直間の中2日soft用
  lastWeekendOncallDate: string | null; // 2週連続土日当直回避soft用
  fridayOncallCount: number;    // 今月の金曜当直回数（月1回制限用）
}

const SAT_PREFIX = "__sat__";   // 旧キー（互換用）
const SAT1_PREFIX = "__sat1__"; // 先月の土曜当直
const SAT2_PREFIX = "__sat2__"; // 先々月の土曜当直
const WH_PREFIX = "__wh__";
const WHO_PREFIX = "__who1__";  // 先月の土日祝当直回数（2か月3回制限用）
const HARD_MAX = 5.5; // 累積単位数ハードキャップ

function daysBetween(a: string, b: string): number {
  return Math.round(
    (new Date(b + "T00:00:00").getTime() - new Date(a + "T00:00:00").getTime()) / 86400000
  );
}

function hasEnoughGap(s: DoctorState, dateStr: string): boolean {
  return !s.lastShiftDate || daysBetween(s.lastShiftDate, dateStr) >= 2;
}

function isJunior(s: DoctorState): boolean {
  return (s.doctor.yearsOfExperience ?? 0) < 10;
}

function isSeniorAllowed(s: DoctorState): boolean {
  return isJunior(s) || s.shiftCount === 0;
}

function years(s: DoctorState): number {
  return s.doctor.yearsOfExperience ?? 0;
}

// 土曜当直制限フィルター: 2か月制限 → 今月制限 → なし の順で適用し、有効な候補を返す
// 土曜以外はそのまま返す。warningはrelaxed時に呼び出し元で記録
function applySaturdayFilter(
  pool: DoctorState[],
  dayType: string,
  satRecent: Set<string>,
  satThisMonth: Set<string>
): { result: DoctorState[]; relaxed: "none" | "recent" | "all" } {
  if (dayType !== "saturday") return { result: pool, relaxed: "none" };
  const pref = pool.filter((s) => !satRecent.has(s.doctor.name) && !satThisMonth.has(s.doctor.name));
  if (pref.length > 0) return { result: pref, relaxed: "none" };
  const fallback = pool.filter((s) => !satThisMonth.has(s.doctor.name));
  if (fallback.length > 0) return { result: fallback, relaxed: "recent" };
  return { result: pool, relaxed: "all" };
}

// 週末スロットの候補絞り込み（土曜制限を各Stepに組み込み）
function applyWeekendFilters(
  candidates: DoctorState[], // isSeniorAllowed適用済み
  gapFiltered: DoctorState[], // gap制限適用済み（全員）
  base: DoctorState[],        // gap制限なし（全員）
  dateStr: string,
  label: string,
  warnings: string[],
  seniorReservedForWeekday: Set<string>, // 平日不足日に必要なシニア
  dayType: string,
  satRecent: Set<string>,
  satThisMonth: Set<string>
): DoctorState[] {
  // 各Stepに土曜制限を適用し、有効候補が残るStepを選ぶ
  const tryStep = (pool: DoctorState[]): DoctorState[] | null => {
    if (pool.length === 0) return null;
    const { result, relaxed } = applySaturdayFilter(pool, dayType, satRecent, satThisMonth);
    if (relaxed === "none") return result;
    if (relaxed === "recent") {
      const skipped = pool.filter((s) => satRecent.has(s.doctor.name) && !satThisMonth.has(s.doctor.name)).map((s) => s.doctor.name);
      if (skipped.length > 0) warnings.push(`${dateStr} ${label}[Soft緩和]: 土曜2か月制限を無視（他Step候補なし）→ ${skipped.join(", ")}`);
      return result;
    }
    // relaxed === "all": 同月2回目が必要 → このStepは使わずnullを返して次Stepへ
    return null;
  };

  // Step 1: 3〜5年目（1・2回目）＋ 10年目以上の日直のみ（hasChildcare）未割当
  const step1base = candidates.filter(
    (s) =>
      (years(s) >= 3 && years(s) <= 5 && s.weekendHolidayCount < 2) ||
      (years(s) >= 10 && s.doctor.hasChildcare === true && s.shiftCount === 0)
  );
  const step1 = tryStep(step1base);
  if (step1) return step1;

  // Step 2: 6〜9年目 で週末1回目
  const step2base = candidates.filter(
    (s) => years(s) >= 6 && years(s) <= 9 && s.weekendHolidayCount < 1
  );
  const step2 = tryStep(step2base);
  if (step2) return step2;

  // Step 3: 10年目以上（当直可能）未割当
  const seniorOncallFreeBase = candidates.filter(
    (s) =>
      years(s) >= 10 &&
      !s.doctor.hasChildcare &&
      s.shiftCount === 0 &&
      !seniorReservedForWeekday.has(s.doctor.name)
  );
  const step3free = tryStep(seniorOncallFreeBase);
  if (step3free) return step3free;

  const seniorOncallAnyBase = candidates.filter(
    (s) => years(s) >= 10 && !s.doctor.hasChildcare && s.shiftCount === 0
  );
  const step3any = tryStep(seniorOncallAnyBase);
  if (step3any) return step3any;

  // Step 4: 6〜9年目 で週末2回目
  const step4base = candidates.filter(
    (s) => years(s) >= 6 && years(s) <= 9 && s.weekendHolidayCount < 2
  );
  const step4 = tryStep(step4base);
  if (step4) return step4;

  // ここまで来た = 全StepのStep1候補が全員今月土曜済み → 同月2回を許容して最優先Stepから
  if (step1base.length > 0) {
    warnings.push(`${dateStr} ${label}[Soft緩和]: 土曜同月2回制限を無視（今月実施済みの医師しかいない）`);
    return step1base;
  }
  if (step2base.length > 0) return step2base;
  if (seniorOncallAnyBase.length > 0) return seniorOncallAnyBase;
  if (step4base.length > 0) return step4base;

  // Step 5: 若手（9年目以下）で週末3回未満（緊急）
  const juniorThird = gapFiltered.filter(
    (s) => isJunior(s) && s.weekendHolidayCount < 3
  );
  if (juniorThird.length > 0) return juniorThird;

  // Step 6: 間隔制限も緩める（若手3回未満 or シニア未割当のみ）
  const fullRelaxed = base.filter(
    (s) => isJunior(s) ? s.weekendHolidayCount < 3 : s.shiftCount === 0 && s.weekendHolidayCount < 2
  );
  if (fullRelaxed.length > 0) return fullRelaxed;

  // Step 7: 最終手段
  warnings.push(`${dateStr} ${label}: 週末シフト上限超過のため上限を緩めて割り当てます`);
  return base.filter(isJunior).length > 0 ? base.filter(isJunior) : base;
}

export function generateSchedule(
  year: number,
  month: number,
  doctors: Doctor[],
  customHolidays: CustomHoliday[] = [],
  carryover: Carryover = {},
  lockedSlots: LockedSlots = {}
): { schedule: Schedule; warnings: string[]; newCarryover: Carryover } {
  const dates = getDatesInPeriod(year, month);
  const assignments: Assignment[] = [];
  const warnings: string[] = [];

  // 土曜当直は2か月に1回制限: 先月（SAT1）のみ参照（SAT2は除外）
  const satRecent = new Set<string>(
    Object.entries(carryover)
      .filter(([k, v]) =>
        (k.startsWith(SAT1_PREFIX) || k.startsWith(SAT_PREFIX)) && v === 1
      )
      .map(([k]) =>
        k.startsWith(SAT1_PREFIX) ? k.slice(SAT1_PREFIX.length)
        : k.slice(SAT_PREFIX.length)
      )
  );
  const satThisMonth = new Set<string>();

  // 平日の当直候補（若手）が少ない日を事前チェック
  // シニア（当直可能）が必要な平日を特定し、そのシニアを週末から外す
  const oncallJuniors = doctors.filter(
    (d) => (d.yearsOfExperience ?? 0) < 10 && !d.hasChildcare
  );
  const oncallSeniors = doctors.filter(
    (d) => (d.yearsOfExperience ?? 0) >= 10 && !d.hasChildcare
  );
  const seniorReservedForWeekday = new Set<string>();
  for (const date of dates) {
    if (isWeekendOrHoliday(date, customHolidays)) continue;
    const dateStr = toDateString(date);
    const availJuniors = oncallJuniors.filter(
      (d) => !d.unavailableDates.oncall.includes(dateStr)
    );
    if (availJuniors.length <= 2) {
      // この平日をカバーできるシニアを「平日予約済み」とマーク
      for (const doc of oncallSeniors) {
        if (!doc.unavailableDates.oncall.includes(dateStr)) {
          seniorReservedForWeekday.add(doc.name);
        }
      }
    }
  }

  const states: DoctorState[] = doctors.map((doc) => {
    const base = getTargetUnits(doc.yearsOfExperience ?? 3);
    const baseTarget = getAdjustedTarget(base, doc.isRotating);
    const rawCarry = carryover[doc.name] ?? 0;
    const carry = Math.max(-1.0, rawCarry); // 赤字繰越は最大1単位まで（目標の過度な上昇を防ぐ）
    const adjusted = baseTarget - carry;
    const target = doc.hasChildcare === true
      ? Math.min(2, Math.max(0.5, Math.round(adjusted * 2) / 2))
      : Math.min(5.5, Math.max(0.5, Math.round(adjusted * 2) / 2));
    return {
      doctor: doc,
      target,
      baseTarget,
      accumulated: 0,
      shiftCount: 0,
      shiftTotal: carryover[`__sc__${doc.name}`] ?? 0,
      weekendHolidayCount: 0,
      weekendHolidayTotal: carryover[`${WH_PREFIX}${doc.name}`] ?? 0,
      weekendOncallCount: 0,
      weekendOncallLastMonth: carryover[`${WHO_PREFIX}${doc.name}`] ?? 0,
      lastShiftDate: null,
      lastOncallDate: null,
      lastWeekendOncallDate: null,
      fridayOncallCount: 0,
    };
  });

  const assignMap = new Map<string, Assignment>();

  for (const date of dates) {
    const dateStr = toDateString(date);
    const dayType = getDayType(date, customHolidays);
    const needsDayshift = dayType === "second-saturday" || dayType === "holiday";
    const isWH = isWeekendOrHoliday(date, customHolidays);

    const locked = lockedSlots[dateStr] ?? {};
    const assignment: Assignment = { date: dateStr, dayType, dayshift: null, oncall: null };

    // ── 日直 ──────────────────────────────────────────────────
    if (needsDayshift) {
      if ("dayshift" in locked) {
        // 事前確定スロット: そのまま使用し doctor state を更新
        assignment.dayshift = locked.dayshift ?? null;
        assignment.lockedDayshift = true;
        if (locked.dayshift) {
          const s = states.find((s) => s.doctor.name === locked.dayshift);
          if (s) {
            s.accumulated += getShiftUnits(dayType, "dayshift");
            s.shiftCount++; s.shiftTotal++;
            if (isWH) { s.weekendHolidayCount++; s.weekendHolidayTotal++; }
            s.lastShiftDate = dateStr;
          }
        }
      } else {
        const prevDateStr = toDateString(new Date(date.getTime() - 86400000));
        const prevAssignment = assignMap.get(prevDateStr);

        const base = states.filter((s) => {
          if (s.accumulated + getShiftUnits(dayType, "dayshift") > HARD_MAX) return false;
          if (s.doctor.unavailableDates.dayshift.includes(dateStr)) return false;
          if (prevAssignment?.oncall === s.doctor.name) return false;
          return true;
        });

        const gapFiltered = base.filter((s) => hasEnoughGap(s, dateStr));
        let candidates = gapFiltered.length > 0 ? gapFiltered : (() => {
          warnings.push(`${dateStr} 日直: 間隔制限を緩めて割り当てます`);
          return base;
        })();

        if (isWH) {
          const withSenior = candidates.filter(isSeniorAllowed);
          const seniorPool = withSenior.length > 0 ? withSenior : candidates;
          candidates = applyWeekendFilters(seniorPool, gapFiltered, base, dateStr, "日直", warnings, seniorReservedForWeekday, dayType, satRecent, satThisMonth);
        } else {
          const allowed = candidates.filter(isSeniorAllowed);
          const juniorOnly = allowed.filter(isJunior);
          candidates = juniorOnly.length > 2 ? juniorOnly : (allowed.length > 0 ? allowed : candidates);
        }

        const childcareUnassigned = candidates.filter(
          (s) => s.doctor.hasChildcare === true && s.shiftCount === 0
        );
        const childcareUnder = candidates.filter(
          (s) => s.doctor.hasChildcare === true && s.accumulated < s.target
        );
        let dayshiftPool =
          childcareUnassigned.length > 0 ? childcareUnassigned :
          childcareUnder.length > 0 ? childcareUnder :
          candidates;
        dayshiftPool = filterRotatingOverTarget(dayshiftPool, warnings, dateStr, "日直");

        const chosen = pickBest(dayshiftPool);
        if (chosen) {
          assignment.dayshift = chosen.doctor.name;
          chosen.accumulated += getShiftUnits(dayType, "dayshift");
          chosen.shiftCount++; chosen.shiftTotal++;
          if (isWH) { chosen.weekendHolidayCount++; chosen.weekendHolidayTotal++; }
          chosen.lastShiftDate = dateStr;
        } else {
          warnings.push(`${dateStr} 日直: 割り当て可能な医師がいません`);
        }
      }
    }

    // ── 当直 ──────────────────────────────────────────────────
    {
      if ("oncall" in locked) {
        // 事前確定スロット: そのまま使用し doctor state を更新
        assignment.oncall = locked.oncall ?? null;
        assignment.lockedOncall = true;
        if (locked.oncall) {
          const s = states.find((s) => s.doctor.name === locked.oncall);
          if (s) {
            const units = getShiftUnits(dayType, "oncall");
            if (s.accumulated + units > HARD_MAX) {
              warnings.push(`${dateStr} 当直[事前確定]: ${locked.oncall} の累積が上限(${HARD_MAX})を超えます（${s.accumulated.toFixed(1)}+${units}=${(s.accumulated+units).toFixed(1)}）`);
            }
            s.accumulated += units;
            s.shiftCount++; s.shiftTotal++;
            if (isWH) {
              s.weekendHolidayCount++;
              s.weekendHolidayTotal++;
              s.weekendOncallCount++;
              s.lastWeekendOncallDate = dateStr;
            }
            s.lastShiftDate = dateStr;
            s.lastOncallDate = dateStr;
            if (new Date(dateStr + "T00:00:00").getDay() === 5) s.fridayOncallCount++;
            if (dayType === "saturday") satThisMonth.add(locked.oncall);
          }
        }
      } else {
        const prevDateStr = toDateString(new Date(date.getTime() - 86400000));
        const prevAssignment = assignMap.get(prevDateStr);

        const base = states.filter((s) => {
          if (s.accumulated + getShiftUnits(dayType, "oncall") > HARD_MAX) return false;
          if (s.doctor.hasChildcare === true) return false;
          if (s.doctor.unavailableDates.oncall.includes(dateStr)) return false;
          if (prevAssignment?.oncall === s.doctor.name) return false;
          if (assignment.dayshift === s.doctor.name) return false;
          return true;
        });

        const gapFiltered = base.filter((s) => hasEnoughGap(s, dateStr));
        let candidates = gapFiltered.length > 0 ? gapFiltered : (() => {
          warnings.push(`${dateStr} 当直: 間隔制限を緩めて割り当てます`);
          return base;
        })();

        if (isWH) {
          // 週末: 当直間隔フィルターは連続週末チェックの後に適用（土屋が11/5→11/7で除外されないよう）
          const withSenior = candidates.filter(isSeniorAllowed);
          const seniorPool = withSenior.length > 0 ? withSenior : candidates;
          candidates = applyWeekendFilters(seniorPool, gapFiltered, base, dateStr, "当直", warnings, seniorReservedForWeekday, dayType, satRecent, satThisMonth);

          // 2週連続チェック
          const isNonConsecutive = (s: DoctorState) =>
            !s.lastWeekendOncallDate || daysBetween(s.lastWeekendOncallDate, dateStr) >= 8;
          const noConsecutiveWeekend = candidates.filter(isNonConsecutive);
          if (noConsecutiveWeekend.length > 0) {
            candidates = noConsecutiveWeekend;
          } else {
            // Step優先候補が全員連続 → 全ステップ(step2含む)から非連続候補を探す
            const allJuniorPool = gapFiltered.filter((s) => isSeniorAllowed(s) && !s.doctor.hasChildcare);
            const satFallback = applySaturdayFilter(allJuniorPool, dayType, satRecent, satThisMonth);
            const widerPool = satFallback.relaxed === "all" ? allJuniorPool : satFallback.result;
            const widerNonConsec = widerPool.filter(isNonConsecutive);
            if (widerNonConsec.length > 0) {
              candidates = widerNonConsec;
            } else {
              const consecutive = candidates.filter((s) => !isNonConsecutive(s))
                .map((s) => `${s.doctor.name}(前回:${s.lastWeekendOncallDate})`);
              if (consecutive.length > 0) warnings.push(`${dateStr} 当直[Soft緩和]: 2週連続土日当直を許容（他候補なし）→ ${consecutive.join(", ")}`);
            }
          }

          // 当直間隔フィルターを連続チェック後に適用
          const oncallGapPref = candidates.filter(
            (s) => !s.lastOncallDate || daysBetween(s.lastOncallDate, dateStr) >= 3
          );
          if (oncallGapPref.length > 0) candidates = oncallGapPref;

          const recentUnder3 = candidates.filter(
            (s) => s.weekendOncallCount + s.weekendOncallLastMonth < 3
          );
          if (recentUnder3.length > 0) {
            candidates = recentUnder3;
          } else {
            const over3 = candidates.map((s) => `${s.doctor.name}(${s.weekendOncallCount + s.weekendOncallLastMonth}回)`);
            warnings.push(`${dateStr} 当直[Soft緩和]: 2か月3回超えを許容（他候補なし）→ ${over3.join(", ")}`);
          }
        } else {
          // 平日: 当直間隔フィルターを先に適用
          const oncallGapPreferred = candidates.filter(
            (s) => !s.lastOncallDate || daysBetween(s.lastOncallDate, dateStr) >= 3
          );
          if (oncallGapPreferred.length > 0) candidates = oncallGapPreferred;

          // 金曜: 月1回制限
          const isFriday = new Date(dateStr + "T00:00:00").getDay() === 5;
          if (isFriday) {
            const fridayUnder1 = candidates.filter((s) => s.fridayOncallCount < 1);
            if (fridayUnder1.length > 0) candidates = fridayUnder1;
            else warnings.push(`${dateStr} 当直[Soft緩和]: 金曜当直月1回制限を緩和（他候補なし）`);
          }

          const allowed = candidates.filter(isSeniorAllowed);
          const juniorOnly = allowed.filter(isJunior);
          // 優先順位: ①0回シニア → ②junior最低未達 → ③junior softMax未達 → ④その他
          const seniorUnassigned = allowed.filter((s) => !isJunior(s) && s.shiftCount === 0 && s.target >= 1);
          if (seniorUnassigned.length > 0) {
            candidates = seniorUnassigned;
          } else {
            const underMin = juniorOnly.filter((s) => s.shiftCount < minShiftTarget(years(s), s.doctor.isRotating));
            if (underMin.length > 0) {
              candidates = underMin;
            } else {
              const underSoftMax = juniorOnly.filter((s) => s.shiftCount < softMaxShiftTarget(years(s), s.doctor.isRotating));
              if (underSoftMax.length > 0) {
                candidates = underSoftMax;
              } else {
                candidates = juniorOnly.length > 2 ? juniorOnly : (allowed.length > 0 ? allowed : candidates);
              }
            }
          }
        }

        candidates = filterRotatingOverTarget(candidates, warnings, dateStr, "当直");
        const chosen = pickBest(candidates);
        if (chosen) {
          assignment.oncall = chosen.doctor.name;
          chosen.accumulated += getShiftUnits(dayType, "oncall");
          chosen.shiftCount++; chosen.shiftTotal++;
          if (isWH) { chosen.weekendHolidayCount++; chosen.weekendHolidayTotal++; }
          chosen.lastShiftDate = dateStr;
          chosen.lastOncallDate = dateStr;
          if (isWH) { chosen.weekendOncallCount++; chosen.lastWeekendOncallDate = dateStr; }
          if (new Date(dateStr + "T00:00:00").getDay() === 5) chosen.fridayOncallCount++;
          if (dayType === "saturday") satThisMonth.add(chosen.doctor.name);
        } else {
          warnings.push(`${dateStr} 当直: 割り当て可能な医師がいません`);
        }
      }
    }

    assignments.push(assignment);
    assignMap.set(dateStr, assignment);
  }

  // 不足警告
  states.forEach((s) => {
    if (s.accumulated < s.target - 0.4) {
      warnings.push(
        `${s.doctor.name}: 目標 ${s.target} 単位に対して ${s.accumulated.toFixed(1)} 単位（不足 ${(s.target - s.accumulated).toFixed(1)}）`
      );
    }
  });

  const unitCounts: Record<string, number> = {};
  const weekendHolidayCounts: Record<string, number> = {};
  const newCarryover: Carryover = {};

  states.forEach((s) => {
    unitCounts[s.doctor.name] = s.accumulated;
    weekendHolidayCounts[s.doctor.name] = s.weekendHolidayCount;
    // 赤字繰越は最大1.0単位まで（過去の未達が目標を過度に押し上げるのを防ぐ）
    const rawCarryover = Math.round((s.accumulated - s.baseTarget) * 10) / 10;
    newCarryover[s.doctor.name] = Math.max(-1.0, rawCarryover);
    newCarryover[`${WH_PREFIX}${s.doctor.name}`] = s.weekendHolidayTotal;
    newCarryover[`${WHO_PREFIX}${s.doctor.name}`] = s.weekendOncallCount;
    newCarryover[`__sc__${s.doctor.name}`] = s.shiftTotal;
  });
  // 先月の __sat1__ を __sat2__ に繰り上げ
  Object.entries(carryover)
    .filter(([k, v]) => (k.startsWith(SAT1_PREFIX) || k.startsWith(SAT_PREFIX)) && v === 1)
    .forEach(([k]) => {
      const name = k.startsWith(SAT1_PREFIX) ? k.slice(SAT1_PREFIX.length) : k.slice(SAT_PREFIX.length);
      newCarryover[`${SAT2_PREFIX}${name}`] = 1;
    });
  // 今月の土曜当直を __sat1__ に保存
  satThisMonth.forEach((name) => {
    newCarryover[`${SAT1_PREFIX}${name}`] = 1;
  });

  const shiftTotals: Record<string, number> = {};
  states.forEach((s) => { shiftTotals[s.doctor.name] = s.shiftTotal; });

  const schedule: Schedule = {
    period: { startYear: year, startMonth: month },
    assignments,
    unitCounts,
    weekendHolidayCounts,
    shiftTotals,
    savedAt: new Date().toISOString(),
  };

  return { schedule, warnings, newCarryover };
}

// 年次別・月間シフト最低・上限目標（回数）
// ローテ中（救急・他科）は同年次より2回少なく設定
function minShiftTarget(y: number, isRotating?: string | null): number {
  const base = y <= 4 ? 4 : y <= 5 ? 3 : y <= 7 ? 2 : y <= 9 ? 1 : 0;
  if (isRotating === "emergency" || isRotating === "other") return Math.max(0, base - 2);
  return base;
}
function softMaxShiftTarget(y: number, isRotating?: string | null): number {
  const base = y <= 4 ? 5 : y <= 5 ? 5 : y <= 7 ? 4 : y <= 9 ? 3 : 99;
  if (isRotating === "emergency" || isRotating === "other") return Math.max(1, base - 2);
  return base;
}

function juniorBonus(s: DoctorState): number {
  const y = s.doctor.yearsOfExperience ?? 99;
  if (y < 3 || y > 9) return 0;
  const min = minShiftTarget(y, s.doctor.isRotating);
  const softMax = softMaxShiftTarget(y, s.doctor.isRotating);
  if (s.shiftCount < min) return 1.0;       // 最低未達: 最優先
  if (s.shiftCount < softMax) return 0.3;   // 最低〜上限内: 適度に優先
  return -0.5;                               // 上限超え: 抑制
}

function sortByRemaining(pool: DoctorState[]): DoctorState[] {
  return [...pool].sort((a, b) => {
    const yearsA = a.doctor.yearsOfExperience ?? 99;
    const yearsB = b.doctor.yearsOfExperience ?? 99;
    // 目標達成率（割合）ベースで優先: 達成率が低い人を優先することで年次間の公平な分配を実現
    const fracA = a.target > 0 ? (1 - a.accumulated / a.target) : 0;
    const fracB = b.target > 0 ? (1 - b.accumulated / b.target) : 0;
    const adjA = fracA * 5 + juniorBonus(a);
    const adjB = fracB * 5 + juniorBonus(b);
    if (Math.abs(adjB - adjA) > 0.05) return adjB - adjA;
    if (yearsA !== yearsB) return yearsA - yearsB;
    if (a.weekendHolidayCount !== b.weekendHolidayCount)
      return a.weekendHolidayCount - b.weekendHolidayCount;
    return a.weekendHolidayTotal - b.weekendHolidayTotal;
  });
}

// ローテ医師（救急・他科）が目標超過の場合は除外（ソフト）
function filterRotatingOverTarget(pool: DoctorState[], warnings: string[], dateStr: string, label: string): DoctorState[] {
  const onTarget = pool.filter(
    (s) => !s.doctor.isRotating || s.doctor.isRotating === "own" || s.accumulated < s.target
  );
  if (onTarget.length > 0) return onTarget;
  warnings.push(`${dateStr} ${label}[Soft緩和]: ローテ医師の目標超過を許容（他候補なし）`);
  return pool;
}

function pickBest(candidates: DoctorState[]): DoctorState | null {
  if (candidates.length === 0) return null;

  // 1.0単位以上不足（シニア1回済みは除外）
  const significantlyUnder = candidates.filter(
    (s) => s.target - s.accumulated >= 1.0 && (years(s) < 10 || s.shiftCount === 0)
  );
  if (significantlyUnder.length > 0) return sortByRemaining(significantlyUnder)[0];

  // 目標未達（シニア1回済みは除外）
  const underTarget = candidates.filter(
    (s) => s.accumulated < s.target && (years(s) < 10 || s.shiftCount === 0)
  );
  if (underTarget.length > 0) return sortByRemaining(underTarget)[0];

  // 若手のみで目標超過でも割り当て
  const juniorOver = candidates.filter((s) => years(s) < 10);
  if (juniorOver.length > 0) return sortByRemaining(juniorOver)[0];

  // 最終手段：シニア含む全員（真に誰もいない場合のみ）
  return sortByRemaining(candidates)[0];
}
