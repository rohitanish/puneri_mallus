// Moving a pass up to a better category.
//
// A buyer holds REGULAR-055 and wants FANPIT. Nothing about the ticketing mechanism changes to
// let them: the old pass dies exactly the way a voided one does, its seat goes back on sale
// exactly the way a voided seat does, and the new pass is an ordinary pass of the target
// category that the gate, the numbering and the PDF already know how to handle.
//
// The two rules this module exists to keep straight:
//
//   1. UP ONLY. A target must sit above the current pass in the price order. "Hierarchy" is
//      the price order — the box office already lists categories that way — so no separate
//      ranking has to be invented or kept in step.
//
//   2. THE OLD SEAT IS THE LAST THING TO GO. The target seat is reserved before any money
//      moves and the old one is not freed until the new pass exists. A buyer whose payment
//      fails has simply not upgraded: their original pass never stopped working. The reverse
//      order would take a seat away from somebody who still owns it.
//
// Everything here is pure. The ordering above is enforced by the caller that owns the database;
// what lives here is every rule about whether an upgrade is allowed and what it costs, so each
// one can be tested without a server.

import { grossUpToPaise } from './pricing';
import { seatsLeft } from './seats';

/** As much of a category as the upgrade rules need to know. */
export interface UpgradeCategory {
  id: string;
  name: string;
  prefix?: string | null;
  price: number;
  capacity?: number | null;
  sold?: number | null;
  released?: number | null;
  active?: boolean | null;
  comp_only?: boolean | null;
}

/**
 * An admin's tweak on one upgrade path, on top of the plain price difference.
 *
 * The difference is always the base: REGULAR 100 to FANPIT 120 is 20. The adjustment is what
 * the organiser wants on top of that — +50 as an upgrade fee, or -20 to make a path cheaper
 * than the raw gap. Absent means 0, so every pair works out of the box and only the pairs
 * somebody deliberately priced need a row.
 */
export interface UpgradeRule {
  fromCategoryId: string;
  toCategoryId: string;
  /** Rupees added to the difference. Negative takes money off. */
  adjustment: number;
  /** An admin can close one specific path without closing either category. */
  active?: boolean | null;
}

/** A pass as the upgrade rules need to see it. Matches IssuedTicket. */
export interface UpgradablePass {
  categoryId?: string;
  categoryName: string;
  ticketNumber: string;
  status: 'ISSUED' | 'CHECKED_IN' | 'REFUNDED';
  /** Given away by a coupon rather than paid for. */
  free?: boolean;
  /** One pass covering several seats. */
  group?: boolean;
  groupSize?: number;
  /** People already through the gate on this pass. */
  admitted?: number;
  /** Set on the OLD pass once it has been upgraded away: the number that replaced it. */
  upgradedTo?: string;
  /** Set on the NEW pass: the number it replaced. */
  upgradedFrom?: string;
  /** When the swap happened, on both halves of it. */
  upgradedAt?: string;
}

/** Why a pass cannot be upgraded at all, whatever the target. */
export type PassStop =
  | 'ALREADY_UPGRADED'
  | 'VOIDED'
  | 'ADMITTED'
  | 'FREE_PASS'
  | 'GROUP_PASS'
  | 'COMP_PASS'
  | 'UNKNOWN_CATEGORY'
  | 'SALES_CLOSED'
  | null;

/** Why one particular target is not available. */
export type TargetStop =
  | 'SAME_CATEGORY'
  | 'NOT_HIGHER'
  | 'TARGET_CLOSED'
  | 'TARGET_SOLD_OUT'
  | 'PATH_CLOSED'
  | null;

/**
 * The outer bound on anything that moves an upgrade's price, whether a standing per-path rule
 * or an operator's one-off. Less a business rule than a guard against a slipped keystroke:
 * a lakh is not an upgrade.
 */
export const MAX_UPGRADE_ADJUSTMENT = 100000;

/**
 * An operator's one-off extra charge, made safe before it can touch a price.
 *
 * Never negative. The box is for adding to what an upgrade costs; letting it go below zero
 * would quietly turn it into a discount tool, which is a different decision with different
 * authority behind it and belongs in the per-path rule, where it is stored as policy rather
 * than typed once and forgotten. Rounded to paise so a stray third decimal cannot make the
 * charge disagree with what was shown, and capped so a typo cannot invent a fortune.
 */
export function cleanSurcharge(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_UPGRADE_ADJUSTMENT, Math.round(n * 100) / 100);
}

/**
 * What a request is allowed to charge on top, decided once.
 *
 * This is the only number in the upgrade route that arrives from a browser, so the rule that
 * governs it lives here rather than inline beside the handler -- a guard on money that cannot
 * be exercised by a test is a guard nobody can check. Returns either the cleaned figure or
 * the refusal to send back, never a half-answer.
 *
 * Refuses a negative outright instead of quietly clamping it to zero: somebody sending one is
 * trying to pay less than the upgrade is worth, and should be told no rather than silently
 * charged the full price. Refuses any charge at all from a non-admin, even though the only
 * thing a buyer could do with it is raise their own bill -- the box office is the only place
 * allowed to decide a price, and that should hold by construction, not because the obvious
 * abuse happens to be harmless.
 */
export function parseSurcharge(
  raw: unknown,
  who: { isAdmin?: boolean },
): { ok: true; value: number } | { ok: false; error: string; status: number } {
  const blank = raw === undefined || raw === null || raw === '';
  const asked = blank ? 0 : Number(raw);

  if (!Number.isFinite(asked) || asked < 0) {
    return { ok: false, error: 'The extra charge must be a positive amount.', status: 400 };
  }
  if (asked > MAX_UPGRADE_ADJUSTMENT) {
    return {
      ok: false,
      error: `The extra charge cannot be more than ₹${MAX_UPGRADE_ADJUSTMENT.toLocaleString('en-IN')}.`,
      status: 400,
    };
  }

  const value = cleanSurcharge(asked);
  if (value > 0 && !who?.isAdmin) {
    return { ok: false, error: 'Only the box office can add an extra charge.', status: 403 };
  }
  return { ok: true, value };
}

export interface UpgradeQuote {
  /** to.price - from.price, before the admin's tweak. Always positive on a real upgrade. */
  difference: number;
  /** The admin's per-pair adjustment that was applied. */
  adjustment: number;
  /**
   * An extra charge the operator added to THIS upgrade alone, in rupees.
   *
   * Kept apart from `adjustment` rather than folded into it because the two answer different
   * questions: the adjustment is what the organiser decided about this pair of categories, the
   * surcharge is what somebody at a counter decided about one guest. A receipt that cannot
   * tell them apart cannot be queried afterwards.
   */
  surcharge: number;
  /** What the upgrade is worth before the gateway fee. Never below zero. */
  base: number;
  /** The gateway fee passed on, exactly as checkout does it. */
  fee: number;
  /** base + fee, in rupees. Always equals amountPaise / 100. */
  total: number;
  /** What Razorpay is actually asked to charge. The authoritative number. */
  amountPaise: number;
  /** Nothing to pay — the adjustment cancelled the difference. No gateway involved. */
  free: boolean;
}

export interface UpgradeTarget {
  category: UpgradeCategory;
  quote: UpgradeQuote;
  seatsLeft: number | null;
  stop: TargetStop;
  available: boolean;
}

/** How many seats a category still has, treating an uncapped one as never full. */
const hasSeats = (c: UpgradeCategory): boolean => {
  const left = seatsLeft(c);
  return left === null || left > 0;
};

const openForSale = (c: UpgradeCategory): boolean => c.active !== false && c.comp_only !== true;

/**
 * The admin's rule for one path, or null when they have closed it.
 *
 * Undefined and "no row" mean the same thing — the plain difference, no tweak — so an event
 * works with no configuration at all and only the paths somebody priced need storing.
 */
export function upgradeRuleFor(
  rules: readonly UpgradeRule[] | null | undefined,
  fromCategoryId: string,
  toCategoryId: string,
): UpgradeRule | null | undefined {
  const match = (rules || []).find(
    (r) => String(r.fromCategoryId) === String(fromCategoryId) && String(r.toCategoryId) === String(toCategoryId),
  );
  if (!match) return undefined;
  return match.active === false ? null : match;
}

/**
 * What an upgrade from one category to another costs.
 *
 * `total` is derived from `amountPaise` rather than computed alongside it. Rounding the rupee
 * total and rounding the paise charge are two different roundings, and they disagree by a paisa
 * often enough to matter: the buyer would be shown one number and charged another. One of them
 * has to be the truth, and it is the one Razorpay is handed.
 */
export function upgradeQuote(
  from: Pick<UpgradeCategory, 'price'>,
  to: Pick<UpgradeCategory, 'price'>,
  adjustment = 0,
  surcharge = 0,
): UpgradeQuote {
  const fromPrice = Math.max(0, Number(from?.price) || 0);
  const toPrice = Math.max(0, Number(to?.price) || 0);
  const difference = Math.round((toPrice - fromPrice) * 100) / 100;

  const tweak = Number.isFinite(Number(adjustment)) ? Number(adjustment) : 0;
  const extra = cleanSurcharge(surcharge);
  // Clamped at zero: an adjustment generous enough to wipe out the difference makes the
  // upgrade free, never something we owe the buyer. Refunds are deliberately not part of this.
  // A surcharge can bring a waived upgrade back above zero, which is the point of it.
  const base = Math.max(0, Math.round((difference + tweak + extra) * 100) / 100);

  const amountPaise = base > 0 ? grossUpToPaise(base) : 0;
  const total = amountPaise / 100;

  return {
    difference,
    adjustment: tweak,
    surcharge: extra,
    base,
    fee: Math.round((total - base) * 100) / 100,
    total,
    amountPaise,
    free: amountPaise === 0,
  };
}

export interface PassCheckOptions {
  /** False once the event's sales window has closed. Upgrades close with sales. */
  salesOpen?: boolean;
  /** The pass came from a complimentary grant rather than a sale. */
  isComp?: boolean;
  /**
   * An extra charge for this one upgrade, in rupees, typed by whoever is operating the tool.
   * Ignored unless it is a positive number; see cleanSurcharge.
   */
  surcharge?: number;
}

/**
 * Whether this pass can be upgraded at all, before any target is considered.
 *
 * Ordered by what the holder most needs to hear. "You have already come in" explains itself;
 * "this pass was upgraded" explains why a QR they are looking at no longer works.
 */
export function passUpgradeStop(
  pass: UpgradablePass | null | undefined,
  options: PassCheckOptions = {},
): PassStop {
  if (!pass) return 'VOIDED';
  if (pass.upgradedTo) return 'ALREADY_UPGRADED';
  if (pass.status === 'REFUNDED') return 'VOIDED';
  if (pass.status === 'CHECKED_IN') return 'ADMITTED';
  if ((Math.floor(Number(pass.admitted)) || 0) > 0) return 'ADMITTED';
  if (options.isComp) return 'COMP_PASS';
  if (pass.free) return 'FREE_PASS';
  // A group pass is one QR over several seats; moving it would need that many seats in the
  // target at once and a price that is a multiple of the difference. Deliberately out of scope.
  if (pass.group || (Math.floor(Number(pass.groupSize)) || 1) > 1) return 'GROUP_PASS';
  if (!pass.categoryId) return 'UNKNOWN_CATEGORY';
  if (options.salesOpen === false) return 'SALES_CLOSED';
  return null;
}

/** Why one target is unavailable, or null when it can be upgraded to. */
export function targetUpgradeStop(
  from: UpgradeCategory,
  to: UpgradeCategory,
  rules?: readonly UpgradeRule[] | null,
): TargetStop {
  if (String(from.id) === String(to.id)) return 'SAME_CATEGORY';
  // The hierarchy IS the price order. Equal prices are not an upgrade either — there is
  // nothing to pay and nothing to gain, and allowing it would let a pass wander sideways
  // through the categories for free.
  if (!(Number(to.price) > Number(from.price))) return 'NOT_HIGHER';
  if (upgradeRuleFor(rules, from.id, to.id) === null) return 'PATH_CLOSED';
  if (!openForSale(to)) return 'TARGET_CLOSED';
  if (!hasSeats(to)) return 'TARGET_SOLD_OUT';
  return null;
}

/**
 * Every category this pass could move to, priced, cheapest first.
 *
 * Unavailable ones are included with their reason rather than filtered out, so the admin screen
 * can show "PREMIUM — sold out" instead of silently omitting it and leaving somebody wondering
 * where it went. Callers that only want the offerable ones filter on `available`.
 */
export function upgradeTargets(
  from: UpgradeCategory | null | undefined,
  categories: readonly UpgradeCategory[] | null | undefined,
  rules?: readonly UpgradeRule[] | null,
): UpgradeTarget[] {
  if (!from) return [];
  return (categories || [])
    .filter((c) => c && String(c.id) !== String(from.id))
    // Sideways and downward moves are not upgrades, so they are not listed at all — unlike a
    // sold-out target, which IS an upgrade the buyer might retry later.
    .filter((c) => Number(c.price) > Number(from.price))
    .map((category) => {
      const rule = upgradeRuleFor(rules, from.id, category.id);
      const stop = targetUpgradeStop(from, category, rules);
      return {
        category,
        quote: upgradeQuote(from, category, rule?.adjustment ?? 0),
        seatsLeft: seatsLeft(category),
        stop,
        available: stop === null,
      };
    })
    .sort((a, b) => Number(a.category.price) - Number(b.category.price));
}

export interface UpgradeCheck {
  ok: boolean;
  passStop: PassStop;
  targetStop: TargetStop;
  quote: UpgradeQuote | null;
  reason: string | null;
}

/** The whole decision for one pass and one chosen target. What the API route calls. */
export function checkUpgrade(
  pass: UpgradablePass | null | undefined,
  from: UpgradeCategory | null | undefined,
  to: UpgradeCategory | null | undefined,
  rules?: readonly UpgradeRule[] | null,
  options: PassCheckOptions = {},
): UpgradeCheck {
  const passStop = passUpgradeStop(pass, options);
  if (passStop) {
    return { ok: false, passStop, targetStop: null, quote: null, reason: upgradeStopReason(passStop, null, pass, to) };
  }
  if (!from || !to) {
    return { ok: false, passStop: 'UNKNOWN_CATEGORY', targetStop: null, quote: null, reason: 'That ticket type is no longer available.' };
  }
  const targetStop = targetUpgradeStop(from, to, rules);
  const rule = upgradeRuleFor(rules, from.id, to.id);
  const quote = upgradeQuote(from, to, rule?.adjustment ?? 0, options.surcharge ?? 0);
  return {
    ok: targetStop === null,
    passStop: null,
    targetStop,
    quote,
    reason: targetStop === null ? null : upgradeStopReason(null, targetStop, pass, to),
  };
}

/**
 * One sentence for every refusal, so the buyer's page, the box office and the API all say the
 * same thing rather than inventing their own wording.
 */
export function upgradeStopReason(
  passStop: PassStop,
  targetStop: TargetStop,
  pass?: UpgradablePass | null,
  to?: Pick<UpgradeCategory, 'name'> | null,
): string | null {
  const target = (to?.name || 'that category').toString();
  switch (passStop) {
    case 'ALREADY_UPGRADED':
      return `This pass was already upgraded to ${pass?.upgradedTo || 'another pass'}. Use the new one.`;
    case 'VOIDED':
      return 'This pass is no longer valid, so it cannot be upgraded.';
    case 'ADMITTED':
      return 'This pass has already been used at the gate, so it cannot be upgraded.';
    case 'FREE_PASS':
      return 'Complimentary and coupon passes cannot be upgraded. Please contact us.';
    case 'COMP_PASS':
      return 'Complimentary passes cannot be upgraded. Please contact us.';
    case 'GROUP_PASS':
      return 'Group passes cannot be upgraded online. Please contact us and we will sort it out.';
    case 'UNKNOWN_CATEGORY':
      return 'This pass predates upgrades and has to be done by hand. Please contact us.';
    case 'SALES_CLOSED':
      return 'Ticket sales have closed, so upgrades are closed too.';
    default:
      break;
  }
  switch (targetStop) {
    case 'SAME_CATEGORY':
      return 'That is the category this pass is already in.';
    case 'NOT_HIGHER':
      return `${target} is not an upgrade from this pass.`;
    case 'TARGET_CLOSED':
      return `${target} is not on sale.`;
    case 'TARGET_SOLD_OUT':
      return `${target} is sold out, so there is nothing to upgrade to.`;
    case 'PATH_CLOSED':
      return `Upgrades to ${target} are closed.`;
    default:
      return null;
  }
}

/** The new pass an upgrade produces, as the caller has just reserved it. */
export interface UpgradedPass {
  categoryId: string;
  categoryName: string;
  ticketNumber: string;
}

export interface UpgradeApplication {
  tickets: UpgradablePass[];
  /** The pass that was retired, as it now reads. */
  retired: UpgradablePass;
  /** The pass that replaced it. */
  issued: UpgradablePass;
}

/**
 * Retire the old pass and add the new one, in one pure step.
 *
 * The old pass is marked REFUNDED rather than given a status of its own. That is deliberate:
 * every guard that already stops a refunded pass — the gate, the PDF, the resend, the box
 * office — stops an upgraded one too, with no change to any of them and no chance of one being
 * missed. `upgradedTo` carries the only thing that differs, which is what to SAY about it, and
 * is read solely by the message the scanner sees.
 *
 * Never mutates its input, for the same reason applyScan does not: the caller writes the result
 * back under a scan_version compare-and-set and needs the original to compare against.
 */
export function applyUpgrade(
  tickets: readonly UpgradablePass[],
  ticketNumber: string,
  issued: UpgradedPass,
  at: Date = new Date(),
): UpgradeApplication | null {
  const list = tickets || [];
  const old = list.find((t) => t.ticketNumber === ticketNumber);
  if (!old) return null;

  const when = at.toISOString();
  const retired: UpgradablePass = {
    ...old,
    status: 'REFUNDED',
    upgradedTo: issued.ticketNumber,
    upgradedAt: when,
  };

  const next: UpgradablePass = {
    categoryId: issued.categoryId,
    categoryName: issued.categoryName,
    ticketNumber: issued.ticketNumber,
    status: 'ISSUED',
    upgradedFrom: old.ticketNumber,
    upgradedAt: when,
  };

  return {
    tickets: [...list.map((t) => (t.ticketNumber === ticketNumber ? retired : t)), next],
    retired,
    issued: next,
  };
}

export interface UpgradeTrail {
  /** The pass that was given up. */
  from: string;
  /** The pass that replaced it. */
  to: string;
}

/**
 * What a buyer should see of their own booking, and what to say about the rest.
 *
 * An upgraded pass stays on the booking for good reason — the gate reads it to recognise the old
 * QR and tell a volunteer where the holder has moved to — but showing it to the buyer is another
 * matter. Its QR opens nothing, and it carries status REFUNDED, so any ordinary status label
 * calls it "Refunded": the exact opposite of what happened, since they paid MORE to get it
 * replaced. So it comes out of the list and is reported as a trail instead.
 *
 * A booking whose passes were genuinely refunded keeps showing them. There is nothing else to
 * show, and an empty page reads as a fault rather than as a refund.
 */
export function visiblePasses<T extends { ticketNumber: string; status?: string; upgradedTo?: string }>(
  tickets: readonly T[] | null | undefined,
): { tickets: T[]; upgraded: UpgradeTrail[] } {
  const all = tickets || [];
  const upgraded = all
    .filter((t) => t && t.status === 'REFUNDED' && t.upgradedTo)
    .map((t) => ({ from: t.ticketNumber, to: t.upgradedTo as string }));
  const live = all.filter((t) => t && t.status !== 'REFUNDED');
  return { tickets: live.length ? live : [...all], upgraded };
}

/**
 * What the gate says when somebody scans a pass that was upgraded away.
 *
 * It lives in scan.ts, with the other gate wording, and is re-exported here so the upgrade
 * code reads in one place. scan.ts deliberately imports nothing — keeping the sentence there
 * means the gate does not pull in pricing and coupons just to refuse a pass.
 */
export { upgradedScanMessage } from './scan';
