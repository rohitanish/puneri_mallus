// Moving a pass up a category.
//
// The rules that matter most here are the ones that protect somebody who is NOT upgrading:
// a pass must keep working until the new one exists, a sold-out target must be refused before
// any money is taken, and nothing may wander sideways or downwards through the categories.

import { describe, expect, it } from 'vitest';
import { applyScan, type ScanTicket } from '@/lib/payments/scan';
import {
  MAX_UPGRADE_ADJUSTMENT,
  applyUpgrade,
  checkUpgrade,
  cleanSurcharge,
  parseSurcharge,
  passUpgradeStop,
  targetUpgradeStop,
  upgradeQuote,
  upgradeRuleFor,
  upgradeTargets,
  upgradedScanMessage,
  visiblePasses,
  type UpgradablePass,
  type UpgradeCategory,
  type UpgradeRule,
} from '@/lib/payments/upgrade';

const cat = (over: Partial<UpgradeCategory> & { id: string; name: string; price: number }): UpgradeCategory => ({
  capacity: 100,
  sold: 10,
  released: 0,
  active: true,
  comp_only: false,
  ...over,
});

const REGULAR = cat({ id: 'reg', name: 'REGULAR', prefix: 'REGULAR-', price: 100 });
const FANPIT = cat({ id: 'fan', name: 'FANPIT', prefix: 'FANPIT-', price: 120 });
const PREMIUM = cat({ id: 'prem', name: 'PREMIUM', prefix: 'PREMIUM-', price: 200 });
const ALL = [REGULAR, FANPIT, PREMIUM];

const pass = (over: Partial<UpgradablePass> = {}): UpgradablePass => ({
  categoryId: 'reg',
  categoryName: 'REGULAR',
  ticketNumber: 'REGULAR-055',
  status: 'ISSUED',
  ...over,
});

describe('what an upgrade costs', () => {
  it('is the difference in price, grossed up by the gateway fee', () => {
    const q = upgradeQuote(REGULAR, FANPIT);
    expect(q.difference).toBe(20);
    expect(q.base).toBe(20);
    expect(q.amountPaise).toBe(2048); // 20 / (1 - 0.0236)
    expect(q.total).toBe(20.48);
    expect(q.fee).toBe(0.48);
    expect(q.free).toBe(false);
  });

  it('adds the admin’s per-pair adjustment on top', () => {
    const q = upgradeQuote(REGULAR, FANPIT, 50);
    expect(q.difference).toBe(20);
    expect(q.adjustment).toBe(50);
    expect(q.base).toBe(70);
    expect(q.total).toBe(71.69);
  });

  it('lets a negative adjustment make a path cheaper than the raw gap', () => {
    const q = upgradeQuote(REGULAR, PREMIUM, -40);
    expect(q.difference).toBe(100);
    expect(q.base).toBe(60);
  });

  it('never goes below zero, however generous the adjustment', () => {
    // We do not owe the buyer money. An adjustment that wipes out the difference makes the
    // upgrade free; it does not turn into a refund.
    const q = upgradeQuote(REGULAR, FANPIT, -500);
    expect(q.base).toBe(0);
    expect(q.amountPaise).toBe(0);
    expect(q.free).toBe(true);
  });

  it('charges nothing at all when the adjustment exactly cancels the difference', () => {
    const q = upgradeQuote(REGULAR, FANPIT, -20);
    expect(q.base).toBe(0);
    expect(q.free).toBe(true);
    expect(q.fee).toBe(0);
  });

  it('shows the buyer exactly what Razorpay will be asked for', () => {
    // The one thing that must never drift: rounding rupees and rounding paise are two
    // different roundings, and the buyer must not be shown one number and charged another.
    for (const adjustment of [0, 1, 7, 13, 49, 50, 99, 333]) {
      const q = upgradeQuote(REGULAR, PREMIUM, adjustment);
      expect(Math.round(q.total * 100)).toBe(q.amountPaise);
      expect(Math.round((q.base + q.fee) * 100)).toBe(q.amountPaise);
    }
  });

  it('treats a missing adjustment as no adjustment', () => {
    expect(upgradeQuote(REGULAR, FANPIT, undefined as unknown as number).base).toBe(20);
    expect(upgradeQuote(REGULAR, FANPIT, NaN).base).toBe(20);
  });
});

describe('the hierarchy is the price order', () => {
  it('allows a move up', () => {
    expect(targetUpgradeStop(REGULAR, FANPIT)).toBeNull();
    expect(targetUpgradeStop(FANPIT, PREMIUM)).toBeNull();
    expect(targetUpgradeStop(REGULAR, PREMIUM)).toBeNull();
  });

  it('refuses a move down', () => {
    expect(targetUpgradeStop(PREMIUM, REGULAR)).toBe('NOT_HIGHER');
    expect(targetUpgradeStop(FANPIT, REGULAR)).toBe('NOT_HIGHER');
  });

  it('refuses a sideways move between equally priced categories', () => {
    // Free movement between same-price categories would let a pass hop around the venue at
    // no cost, which is a seat-allocation game, not an upgrade.
    const other = cat({ id: 'other', name: 'SIDE', price: 100 });
    expect(targetUpgradeStop(REGULAR, other)).toBe('NOT_HIGHER');
  });

  it('refuses the category the pass is already in', () => {
    expect(targetUpgradeStop(REGULAR, REGULAR)).toBe('SAME_CATEGORY');
  });
});

describe('targets that cannot take the pass', () => {
  it('refuses a paused category', () => {
    expect(targetUpgradeStop(REGULAR, cat({ ...FANPIT, active: false }))).toBe('TARGET_CLOSED');
  });

  it('refuses a complimentary-only category', () => {
    expect(targetUpgradeStop(REGULAR, cat({ ...FANPIT, comp_only: true }))).toBe('TARGET_CLOSED');
  });

  it('refuses a sold-out category BEFORE any money is taken', () => {
    const full = cat({ ...FANPIT, capacity: 50, sold: 50, released: 0 });
    expect(targetUpgradeStop(REGULAR, full)).toBe('TARGET_SOLD_OUT');
  });

  it('counts released seats, so a refund re-opens the path', () => {
    const reopened = cat({ ...FANPIT, capacity: 50, sold: 50, released: 1 });
    expect(targetUpgradeStop(REGULAR, reopened)).toBeNull();
  });

  it('treats an uncapped category as never full', () => {
    expect(targetUpgradeStop(REGULAR, cat({ ...FANPIT, capacity: null, sold: 9999 }))).toBeNull();
  });

  it('refuses a path the admin has switched off', () => {
    const rules: UpgradeRule[] = [{ fromCategoryId: 'reg', toCategoryId: 'fan', adjustment: 0, active: false }];
    expect(targetUpgradeStop(REGULAR, FANPIT, rules)).toBe('PATH_CLOSED');
    // and the other paths are untouched
    expect(targetUpgradeStop(REGULAR, PREMIUM, rules)).toBeNull();
  });
});

describe('admin rules', () => {
  const rules: UpgradeRule[] = [
    { fromCategoryId: 'reg', toCategoryId: 'fan', adjustment: 50 },
    { fromCategoryId: 'reg', toCategoryId: 'prem', adjustment: 0, active: false },
  ];

  it('finds the rule for a pair', () => {
    expect(upgradeRuleFor(rules, 'reg', 'fan')?.adjustment).toBe(50);
  });

  it('returns undefined for a pair nobody configured, so it falls back to the plain difference', () => {
    expect(upgradeRuleFor(rules, 'fan', 'prem')).toBeUndefined();
    expect(upgradeQuote(FANPIT, PREMIUM, upgradeRuleFor(rules, 'fan', 'prem')?.adjustment ?? 0).base).toBe(80);
  });

  it('returns null — distinct from undefined — for a path that was deliberately closed', () => {
    expect(upgradeRuleFor(rules, 'reg', 'prem')).toBeNull();
  });

  it('works with no rules at all, so an event needs no configuration', () => {
    expect(upgradeRuleFor(undefined, 'reg', 'fan')).toBeUndefined();
    expect(upgradeRuleFor([], 'reg', 'fan')).toBeUndefined();
    expect(targetUpgradeStop(REGULAR, FANPIT, [])).toBeNull();
  });

  it('does not let one direction’s rule leak into the other', () => {
    expect(upgradeRuleFor(rules, 'fan', 'reg')).toBeUndefined();
  });
});

describe('listing what a pass can move to', () => {
  it('offers only the categories above it, cheapest first', () => {
    const targets = upgradeTargets(REGULAR, ALL);
    expect(targets.map((t) => t.category.name)).toEqual(['FANPIT', 'PREMIUM']);
  });

  it('offers nothing from the top category', () => {
    expect(upgradeTargets(PREMIUM, ALL)).toEqual([]);
  });

  it('keeps an unavailable target in the list, with its reason', () => {
    // Dropping it silently leaves the admin wondering where PREMIUM went.
    const full = cat({ ...PREMIUM, capacity: 10, sold: 10 });
    const targets = upgradeTargets(REGULAR, [REGULAR, FANPIT, full]);
    expect(targets.map((t) => t.category.name)).toEqual(['FANPIT', 'PREMIUM']);
    expect(targets.find((t) => t.category.name === 'PREMIUM')).toMatchObject({
      stop: 'TARGET_SOLD_OUT',
      available: false,
    });
    expect(targets.find((t) => t.category.name === 'FANPIT')?.available).toBe(true);
  });

  it('prices each target with its own rule', () => {
    const rules: UpgradeRule[] = [{ fromCategoryId: 'reg', toCategoryId: 'prem', adjustment: 25 }];
    const targets = upgradeTargets(REGULAR, ALL, rules);
    expect(targets.find((t) => t.category.name === 'FANPIT')?.quote.base).toBe(20);
    expect(targets.find((t) => t.category.name === 'PREMIUM')?.quote.base).toBe(125);
  });

  it('survives a missing or empty category list', () => {
    expect(upgradeTargets(REGULAR, null)).toEqual([]);
    expect(upgradeTargets(null, ALL)).toEqual([]);
  });
});

describe('passes that cannot be upgraded', () => {
  it('allows an ordinary issued pass', () => {
    expect(passUpgradeStop(pass())).toBeNull();
  });

  it('refuses one that has already been through the gate', () => {
    expect(passUpgradeStop(pass({ status: 'CHECKED_IN' }))).toBe('ADMITTED');
  });

  it('refuses one that is partly through the gate', () => {
    expect(passUpgradeStop(pass({ admitted: 1 }))).toBe('ADMITTED');
  });

  it('refuses a voided pass', () => {
    expect(passUpgradeStop(pass({ status: 'REFUNDED' }))).toBe('VOIDED');
  });

  it('refuses a coupon’s free pass', () => {
    expect(passUpgradeStop(pass({ free: true }))).toBe('FREE_PASS');
  });

  it('refuses a group pass, by flag or by size', () => {
    expect(passUpgradeStop(pass({ group: true }))).toBe('GROUP_PASS');
    expect(passUpgradeStop(pass({ groupSize: 5 }))).toBe('GROUP_PASS');
  });

  it('refuses a complimentary pass', () => {
    expect(passUpgradeStop(pass(), { isComp: true })).toBe('COMP_PASS');
  });

  it('refuses a pass too old to know its own category', () => {
    expect(passUpgradeStop(pass({ categoryId: undefined }))).toBe('UNKNOWN_CATEGORY');
  });

  it('refuses once sales have closed', () => {
    expect(passUpgradeStop(pass(), { salesOpen: false })).toBe('SALES_CLOSED');
    expect(passUpgradeStop(pass(), { salesOpen: true })).toBeNull();
  });

  it('says "already upgraded" rather than "voided" for one that moved on', () => {
    // Both are REFUNDED. Only one of them means the holder did something right.
    const moved = pass({ status: 'REFUNDED', upgradedTo: 'FANPIT-012' });
    expect(passUpgradeStop(moved)).toBe('ALREADY_UPGRADED');
  });
});

describe('upgrading an upgraded pass', () => {
  it('lets the NEW pass move up again, REGULAR → FANPIT → PREMIUM', () => {
    const swapped = applyUpgrade([pass()], 'REGULAR-055', {
      categoryId: 'fan',
      categoryName: 'FANPIT',
      ticketNumber: 'FANPIT-012',
    })!;
    expect(passUpgradeStop(swapped.issued)).toBeNull();
    expect(checkUpgrade(swapped.issued, FANPIT, PREMIUM).ok).toBe(true);
  });

  it('but never lets the retired one be upgraded a second time', () => {
    const swapped = applyUpgrade([pass()], 'REGULAR-055', {
      categoryId: 'fan',
      categoryName: 'FANPIT',
      ticketNumber: 'FANPIT-012',
    })!;
    expect(checkUpgrade(swapped.retired, REGULAR, PREMIUM).ok).toBe(false);
    expect(checkUpgrade(swapped.retired, REGULAR, PREMIUM).passStop).toBe('ALREADY_UPGRADED');
  });
});

describe('the whole decision', () => {
  it('passes a good upgrade through with its price', () => {
    const check = checkUpgrade(pass(), REGULAR, FANPIT);
    expect(check.ok).toBe(true);
    expect(check.quote?.amountPaise).toBe(2048);
    expect(check.reason).toBeNull();
  });

  it('reports the pass problem before looking at the target at all', () => {
    const check = checkUpgrade(pass({ status: 'CHECKED_IN' }), REGULAR, FANPIT);
    expect(check.ok).toBe(false);
    expect(check.passStop).toBe('ADMITTED');
    expect(check.quote).toBeNull();
  });

  it('gives a sentence for every refusal, never a bare code', () => {
    const cases = [
      checkUpgrade(pass({ status: 'CHECKED_IN' }), REGULAR, FANPIT),
      checkUpgrade(pass({ free: true }), REGULAR, FANPIT),
      checkUpgrade(pass({ groupSize: 4 }), REGULAR, FANPIT),
      checkUpgrade(pass(), REGULAR, cat({ ...FANPIT, capacity: 1, sold: 1 })),
      checkUpgrade(pass(), REGULAR, REGULAR),
      checkUpgrade(pass(), PREMIUM, REGULAR),
      checkUpgrade(pass(), REGULAR, null),
    ];
    for (const c of cases) {
      expect(c.ok).toBe(false);
      expect(c.reason).toBeTruthy();
      expect(c.reason).not.toMatch(/_/); // a code leaking into the UI, not a sentence
    }
  });

  it('names the pass it was upgraded to, so the holder knows which QR to open', () => {
    const check = checkUpgrade(pass({ status: 'REFUNDED', upgradedTo: 'FANPIT-012' }), REGULAR, PREMIUM);
    expect(check.reason).toContain('FANPIT-012');
  });
});

describe('making the swap', () => {
  const issued = { categoryId: 'fan', categoryName: 'FANPIT', ticketNumber: 'FANPIT-012' };

  it('retires the old pass and adds the new one', () => {
    const before = [pass(), pass({ ticketNumber: 'REGULAR-056' })];
    const after = applyUpgrade(before, 'REGULAR-055', issued)!;

    expect(after.retired.status).toBe('REFUNDED');
    expect(after.retired.upgradedTo).toBe('FANPIT-012');
    expect(after.issued.ticketNumber).toBe('FANPIT-012');
    expect(after.issued.status).toBe('ISSUED');
    expect(after.issued.upgradedFrom).toBe('REGULAR-055');
    expect(after.tickets).toHaveLength(3);
  });

  it('leaves every other pass in the booking completely alone', () => {
    const sibling = pass({ ticketNumber: 'REGULAR-056' });
    const after = applyUpgrade([pass(), sibling], 'REGULAR-055', issued)!;
    expect(after.tickets.find((t) => t.ticketNumber === 'REGULAR-056')).toEqual(sibling);
  });

  it('never mutates the array it was given', () => {
    // The caller writes the result back under a scan_version compare-and-set and needs the
    // original to compare against. applyScan has the same contract.
    const before = [pass()];
    const snapshot = JSON.stringify(before);
    applyUpgrade(before, 'REGULAR-055', issued);
    expect(JSON.stringify(before)).toBe(snapshot);
    expect(before[0].status).toBe('ISSUED');
  });

  it('stamps the same moment on both halves', () => {
    const at = new Date('2026-12-01T10:00:00.000Z');
    const after = applyUpgrade([pass()], 'REGULAR-055', issued, at)!;
    expect(after.retired.upgradedAt).toBe('2026-12-01T10:00:00.000Z');
    expect(after.issued.upgradedAt).toBe('2026-12-01T10:00:00.000Z');
  });

  it('returns null for a pass that is not in the booking, rather than inventing one', () => {
    expect(applyUpgrade([pass()], 'FANPIT-999', issued)).toBeNull();
  });

  it('does not carry a coupon or group marking onto the new pass', () => {
    // These would be wrong on a pass the holder has just paid real money for.
    const freebie = { ...pass({ free: true }), couponCode: 'FREE5' };
    const after = applyUpgrade([freebie], 'REGULAR-055', issued)!;
    expect(after.issued.free).toBeUndefined();
    expect((after.issued as { couponCode?: string }).couponCode).toBeUndefined();
  });
});

describe('what the gate says', () => {
  it('tells the scanner the pass was upgraded, and to which one', () => {
    const msg = upgradedScanMessage({ upgradedTo: 'FANPIT-012' });
    expect(msg).toContain('UPGRADED');
    expect(msg).toContain('FANPIT-012');
    // "refunded" would be alarming and wrong: they paid MORE, they got nothing back.
    expect(msg).not.toMatch(/refund/i);
  });

  it('says nothing for an ordinary voided pass, which keeps its existing message', () => {
    expect(upgradedScanMessage({ upgradedTo: undefined })).toBeNull();
    expect(upgradedScanMessage(null)).toBeNull();
  });
});

describe('scanning an upgraded pass at the gate', () => {
  const issued = { categoryId: 'fan', categoryName: 'FANPIT', ticketNumber: 'FANPIT-012' };
  const swapped = () => applyUpgrade([pass()], 'REGULAR-055', issued)!;

  it('refuses the old QR and names the new one', () => {
    const result = applyScan(swapped().tickets as ScanTicket[], 'REGULAR-055');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('UPGRADED');
    expect(result.message).toContain('FANPIT-012');
    expect(result.upgradedTo).toBe('FANPIT-012');
  });

  it('keeps the REFUNDED code, so the gate route and page behave exactly as before', () => {
    // The code is what maps to HTTP 410 and what the gate page branches on. An upgraded pass
    // is refused for the same reason a voided one is; only the wording differs.
    const result = applyScan(swapped().tickets as ScanTicket[], 'REGULAR-055');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('REFUNDED');
  });

  it('admits the NEW pass normally', () => {
    const result = applyScan(swapped().tickets as ScanTicket[], 'FANPIT-012');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.admittedNow).toBe(1);
      expect(result.ticket.status).toBe('CHECKED_IN');
    }
  });

  it('still says "refunded" for a pass that was genuinely voided, not upgraded', () => {
    const voided: ScanTicket[] = [{ ...pass(), status: 'REFUNDED' } as ScanTicket];
    const result = applyScan(voided, 'REGULAR-055');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toMatch(/refunded/i);
    expect(result.message).not.toContain('UPGRADED');
    expect(result.upgradedTo).toBeUndefined();
  });
});

describe('the safety property', () => {
  it('the original pass is untouched until the new one actually exists', () => {
    // This is the whole design. A buyer whose payment fails has simply not upgraded, and
    // applyUpgrade is the ONLY thing that retires their pass. It runs after the new number
    // has been issued, never before.
    const before = [pass()];
    expect(before[0].status).toBe('ISSUED');
    expect(passUpgradeStop(before[0])).toBeNull();

    // nothing about quoting, listing or checking changes the pass
    upgradeQuote(REGULAR, FANPIT, 50);
    upgradeTargets(REGULAR, ALL);
    checkUpgrade(before[0], REGULAR, FANPIT);

    expect(before[0].status).toBe('ISSUED');
    expect(before[0].upgradedTo).toBeUndefined();
  });
});

// ==========================================================================================
// The hierarchy IS the price order, with no ranking of its own, so a fourth category needs no
// code at all — but "REGULAR to FANPIT" is the example everyone pictures, and the real event
// has more tiers than that. These walk every ordered pair, so VIP SEATING, or a fifth tier
// added next year, is covered by construction rather than by hope.
describe('any category to any dearer one', () => {
  const VIP = cat({ id: 'vip', name: 'VIP SEATING', prefix: 'VIP-', price: 350 });
  const FOUR = [REGULAR, FANPIT, PREMIUM, VIP];
  const ASC = [REGULAR, FANPIT, PREMIUM, VIP]; // 100, 120, 200, 350

  it('offers every dearer category, cheapest first, from wherever the buyer is', () => {
    expect(upgradeTargets(REGULAR, FOUR).map((t) => t.category.name)).toEqual(['FANPIT', 'PREMIUM', 'VIP SEATING']);
    expect(upgradeTargets(FANPIT, FOUR).map((t) => t.category.name)).toEqual(['PREMIUM', 'VIP SEATING']);
    expect(upgradeTargets(PREMIUM, FOUR).map((t) => t.category.name)).toEqual(['VIP SEATING']);
    expect(upgradeTargets(VIP, FOUR)).toEqual([]);
  });

  it('allows every upward pair and refuses every sideways or downward one', () => {
    for (let i = 0; i < ASC.length; i++) {
      for (let j = 0; j < ASC.length; j++) {
        const stop = targetUpgradeStop(ASC[i], ASC[j]);
        const pair = ASC[i].name + ' -> ' + ASC[j].name;
        if (j > i) expect(stop, pair).toBeNull();
        else if (j === i) expect(stop, pair).toBe('SAME_CATEGORY');
        else expect(stop, pair).toBe('NOT_HIGHER');
      }
    }
  });

  it('prices every upward pair as its own difference, not as a walk through the tiers', () => {
    // PREMIUM to VIP costs 150. The buyer already paid for where they are standing.
    expect(upgradeQuote(FANPIT, PREMIUM).base).toBe(80);
    expect(upgradeQuote(PREMIUM, VIP).base).toBe(150);
    expect(upgradeQuote(FANPIT, VIP).base).toBe(230);
    expect(upgradeQuote(REGULAR, VIP).base).toBe(250);
    // Two steps cost the same as going straight there, so the route cannot be gamed either way.
    expect(upgradeQuote(REGULAR, FANPIT).base + upgradeQuote(FANPIT, VIP).base).toBe(upgradeQuote(REGULAR, VIP).base);
  });

  it('prices a chained upgrade from where the pass actually is now', () => {
    // REGULAR -> FANPIT today, FANPIT -> VIP next week. The second quote has to read FANPIT as
    // the starting point, or the buyer pays for the first step twice.
    const first = applyUpgrade([pass()], 'REGULAR-055', {
      categoryId: 'fan', categoryName: 'FANPIT', ticketNumber: 'FANPIT-012',
    });
    const holding = first!.tickets.find((t) => t.ticketNumber === 'FANPIT-012')!;
    const second = checkUpgrade(holding as UpgradablePass, FANPIT, VIP);
    expect(second.ok).toBe(true);
    expect(second.quote!.base).toBe(230);
  });

  it('lets an admin adjust one pair without disturbing the others', () => {
    const rules: UpgradeRule[] = [{ fromCategoryId: 'prem', toCategoryId: 'vip', adjustment: -50 }];
    expect(upgradeQuote(PREMIUM, VIP, upgradeRuleFor(rules, 'prem', 'vip')?.adjustment ?? 0).base).toBe(100);
    expect(upgradeQuote(FANPIT, VIP, upgradeRuleFor(rules, 'fan', 'vip')?.adjustment ?? 0).base).toBe(230);
    expect(upgradeQuote(REGULAR, FANPIT, upgradeRuleFor(rules, 'reg', 'fan')?.adjustment ?? 0).base).toBe(20);
  });

  it('closes one path without closing the category or the other paths into it', () => {
    const rules: UpgradeRule[] = [{ fromCategoryId: 'fan', toCategoryId: 'vip', adjustment: 0, active: false }];
    expect(targetUpgradeStop(FANPIT, VIP, rules)).toBe('PATH_CLOSED');
    expect(targetUpgradeStop(REGULAR, VIP, rules)).toBeNull();
    expect(targetUpgradeStop(PREMIUM, VIP, rules)).toBeNull();
    expect(upgradeTargets(FANPIT, FOUR, rules).find((t) => t.category.id === 'vip')!.available).toBe(false);
  });

  it('still lists a sold-out dearer tier, marked unavailable, with the rest unaffected', () => {
    const fullVip = cat({ ...VIP, capacity: 20, sold: 20, released: 0 });
    const targets = upgradeTargets(REGULAR, [REGULAR, FANPIT, PREMIUM, fullVip]);
    expect(targets.map((t) => t.category.name)).toEqual(['FANPIT', 'PREMIUM', 'VIP SEATING']);
    expect(targets.find((t) => t.category.id === 'vip')!.stop).toBe('TARGET_SOLD_OUT');
    expect(targets.filter((t) => t.available).map((t) => t.category.name)).toEqual(['FANPIT', 'PREMIUM']);
  });
});

// ==========================================================================================
// What the buyer sees of their own booking. An upgraded pass has to STAY on the booking for
// the gate, and has to LEAVE the buyer's page, and the reason is the same in both places: its
// stored status is REFUNDED, which is true of the seat and badly wrong about the money.
describe('what the buyer sees of their own booking', () => {
  const live = { ticketNumber: 'FANPIT-012', status: 'ISSUED' };
  const movedUp = { ticketNumber: 'REGULAR-055', status: 'REFUNDED', upgradedTo: 'FANPIT-012' };
  const refunded = { ticketNumber: 'REGULAR-056', status: 'REFUNDED' };

  it('hides the pass that was upgraded away and names what replaced it', () => {
    const out = visiblePasses([movedUp, live]);
    expect(out.tickets.map((t) => t.ticketNumber)).toEqual(['FANPIT-012']);
    expect(out.upgraded).toEqual([{ from: 'REGULAR-055', to: 'FANPIT-012' }]);
  });

  it('never calls an upgrade a refund', () => {
    // The whole point. A buyer who paid MORE must not be told they got money back.
    const out = visiblePasses([movedUp, live]);
    expect(out.upgraded).toHaveLength(1);
    expect(out.tickets.some((t) => t.status === 'REFUNDED')).toBe(false);
  });

  it('reports a genuine refund as a refund, with no upgrade trail', () => {
    const out = visiblePasses([refunded, live]);
    expect(out.upgraded).toEqual([]);
    expect(out.tickets.map((t) => t.ticketNumber)).toEqual(['FANPIT-012']);
  });

  it('leaves an ordinary booking completely alone', () => {
    const two = [live, { ticketNumber: 'FANPIT-013', status: 'ISSUED' }];
    const out = visiblePasses(two);
    expect(out.tickets).toEqual(two);
    expect(out.upgraded).toEqual([]);
  });

  it('still shows something when every pass is dead, rather than render an empty page', () => {
    const out = visiblePasses([refunded]);
    expect(out.tickets).toEqual([refunded]);
  });

  it('follows a chain of upgrades, listing each step', () => {
    // REGULAR -> FANPIT -> VIP. Both old numbers are off the list, both are accounted for.
    const chain = [
      { ticketNumber: 'REGULAR-055', status: 'REFUNDED', upgradedTo: 'FANPIT-012' },
      { ticketNumber: 'FANPIT-012', status: 'REFUNDED', upgradedTo: 'VIP-003' },
      { ticketNumber: 'VIP-003', status: 'ISSUED' },
    ];
    const out = visiblePasses(chain);
    expect(out.tickets.map((t) => t.ticketNumber)).toEqual(['VIP-003']);
    expect(out.upgraded).toEqual([
      { from: 'REGULAR-055', to: 'FANPIT-012' },
      { from: 'FANPIT-012', to: 'VIP-003' },
    ]);
  });

  it('keeps a checked-in pass visible', () => {
    const used = { ticketNumber: 'FANPIT-012', status: 'CHECKED_IN' };
    expect(visiblePasses([used]).tickets).toEqual([used]);
  });

  it('copes with nothing at all', () => {
    expect(visiblePasses(null)).toEqual({ tickets: [], upgraded: [] });
    expect(visiblePasses([])).toEqual({ tickets: [], upgraded: [] });
  });

  it('never mutates the booking it was given', () => {
    const input = [movedUp, live];
    visiblePasses(input);
    expect(input).toEqual([movedUp, live]);
  });
});

// ==========================================================================================
// An extra charge typed at the counter. It is the only number in the upgrade route that
// arrives from a browser, so what it is allowed to be matters more than what it does.
describe('an extra charge added at the counter', () => {
  const reg = cat({ id: 'reg', name: 'REGULAR', price: 1049 });
  const fan = cat({ id: 'fan', name: 'FANPIT', price: 1999 });

  describe('cleanSurcharge', () => {
    it('takes an ordinary amount as given', () => {
      expect(cleanSurcharge(100)).toBe(100);
      expect(cleanSurcharge('250.50')).toBe(250.5);
    });

    it('refuses to go negative, so the box cannot become a discount tool', () => {
      // A discount is a different decision with different authority behind it, and belongs
      // in the per-path rule where it is stored as policy rather than typed once.
      expect(cleanSurcharge(-100)).toBe(0);
      expect(cleanSurcharge('-0.01')).toBe(0);
    });

    it('treats nothing, blank and nonsense as no charge', () => {
      expect(cleanSurcharge(undefined)).toBe(0);
      expect(cleanSurcharge(null)).toBe(0);
      expect(cleanSurcharge('')).toBe(0);
      expect(cleanSurcharge('abc')).toBe(0);
      expect(cleanSurcharge(NaN)).toBe(0);
      expect(cleanSurcharge(Infinity)).toBe(0);
      expect(cleanSurcharge({})).toBe(0);
    });

    it('rounds to paise, so the charge cannot disagree with what was shown', () => {
      expect(cleanSurcharge(10.005)).toBe(10.01);
      expect(cleanSurcharge(10.004)).toBe(10);
      expect(cleanSurcharge(1 / 3)).toBe(0.33);
    });

    it('caps a slipped keystroke rather than charging a fortune', () => {
      expect(cleanSurcharge(99999999)).toBe(MAX_UPGRADE_ADJUSTMENT);
    });
  });

  describe('what it does to the quote', () => {
    it('adds to what the guest pays', () => {
      const plain = upgradeQuote(reg, fan);
      const withFee = upgradeQuote(reg, fan, 0, 100);
      expect(withFee.base).toBe(plain.base + 100);
      expect(withFee.total).toBeGreaterThan(plain.total);
    });

    it('is grossed up with everything else, not bolted on after the fee', () => {
      // Charging the gateway cut on the difference but not on the surcharge would quietly
      // eat the fee on the extra, which is the whole reason checkout grosses up at all.
      const q = upgradeQuote(reg, fan, 0, 100);
      expect(q.total).toBe(q.base + q.fee);
      expect(q.amountPaise).toBe(Math.round(q.total * 100));
    });

    it('reports the difference, the rule and the counter separately', () => {
      const q = upgradeQuote(reg, fan, -200, 50);
      expect(q.difference).toBe(950);
      expect(q.adjustment).toBe(-200);
      expect(q.surcharge).toBe(50);
      expect(q.base).toBe(800);
    });

    it('brings a waived upgrade back above zero', () => {
      // The rule cancels the difference; the counter still wants a handling charge. Free is
      // not a floor once somebody deliberately adds to it.
      const free = upgradeQuote(reg, fan, -950);
      expect(free.free).toBe(true);
      const charged = upgradeQuote(reg, fan, -950, 100);
      expect(charged.free).toBe(false);
      expect(charged.base).toBe(100);
    });

    it('cannot be used to pay less than the upgrade is worth', () => {
      const q = upgradeQuote(reg, fan, 0, -500);
      expect(q.surcharge).toBe(0);
      expect(q.base).toBe(950);
    });

    it('leaves every existing quote exactly as it was', () => {
      // Nobody passes a fourth argument today. The default has to be inert to the paisa.
      expect(upgradeQuote(reg, fan, -200)).toMatchObject(upgradeQuote(reg, fan, -200, 0));
      expect(upgradeQuote(reg, fan).amountPaise).toBe(upgradeQuote(reg, fan, 0, 0).amountPaise);
    });
  });

  it('reaches the quote through checkUpgrade, which is what the route calls', () => {
    const ok = checkUpgrade(pass({}), reg, fan, [], { salesOpen: true, surcharge: 150 });
    expect(ok.ok).toBe(true);
    expect(ok.quote?.surcharge).toBe(150);
    expect(ok.quote?.base).toBe(1100);
  });

  it('does not let a surcharge talk a shut path open', () => {
    // Paying more is not a reason to be allowed through a closed door.
    const shut = checkUpgrade(pass({}), reg, fan, [], { salesOpen: false, surcharge: 500 });
    expect(shut.ok).toBe(false);
  });
});

// ==========================================================================================
// Who is allowed to change a price.
//
// parseSurcharge guards the only value in the upgrade route that arrives from a browser, so
// it is pulled out of the handler specifically to be exercised here: a guard on money that
// no test can reach is a guard nobody can check.
describe('who may add an extra charge', () => {
  const ADMIN = { isAdmin: true };
  const BUYER = { isAdmin: false };

  const value = (r: ReturnType<typeof parseSurcharge>) => (r.ok ? r.value : null);
  const status = (r: ReturnType<typeof parseSurcharge>) => (r.ok ? null : r.status);

  describe('a buyer acting on their own booking', () => {
    it('is allowed through when asking for no charge at all', () => {
      // The customer path is real and must keep working; it simply cannot set a price.
      for (const nothing of [undefined, null, '', 0]) {
        expect(value(parseSurcharge(nothing, BUYER))).toBe(0);
      }
    });

    it('is refused outright for any charge, however small', () => {
      expect(status(parseSurcharge(100, BUYER))).toBe(403);
      expect(status(parseSurcharge(0.01, BUYER))).toBe(403);
    });

    it('is refused even with no admin flag present at all', () => {
      expect(status(parseSurcharge(100, {}))).toBe(403);
    });

    it('cannot talk the price DOWN either', () => {
      expect(status(parseSurcharge(-500, BUYER))).toBe(400);
    });
  });

  describe('the box office', () => {
    it('may add an ordinary charge', () => {
      expect(value(parseSurcharge(100, ADMIN))).toBe(100);
      expect(value(parseSurcharge('250.50', ADMIN))).toBe(250.5);
    });

    it('may not use it as a discount', () => {
      // Refused rather than clamped to zero: somebody sending this wants to pay less, and
      // should be told no rather than quietly charged the full price.
      expect(status(parseSurcharge(-100, ADMIN))).toBe(400);
    });

    it('is held to the cap', () => {
      expect(value(parseSurcharge(MAX_UPGRADE_ADJUSTMENT, ADMIN))).toBe(MAX_UPGRADE_ADJUSTMENT);
      expect(status(parseSurcharge(MAX_UPGRADE_ADJUSTMENT + 1, ADMIN))).toBe(400);
      expect(status(parseSurcharge(99999999, ADMIN))).toBe(400);
    });

    it('gets paise, never floating dust', () => {
      expect(value(parseSurcharge(1 / 3, ADMIN))).toBe(0.33);
      expect(value(parseSurcharge(0.005, ADMIN))).toBe(0.01);
    });
  });

  it('refuses anything that is not a real number', () => {
    for (const junk of [NaN, Infinity, -Infinity, 'abc', {}]) {
      expect(status(parseSurcharge(junk, ADMIN))).toBe(400);
    }
  });

  it('answers with a refusal or a figure, never both and never neither', () => {
    for (const input of [undefined, 0, 100, -1, NaN, 'abc', 1e9]) {
      for (const who of [ADMIN, BUYER]) {
        const r = parseSurcharge(input, who);
        if (r.ok) {
          expect(typeof r.value).toBe('number');
          expect(r.value).toBeGreaterThanOrEqual(0);
        } else {
          expect([400, 403]).toContain(r.status);
          expect(r.error.length).toBeGreaterThan(0);
        }
      }
    }
  });
});
