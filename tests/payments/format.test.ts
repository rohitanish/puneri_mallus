import { describe, expect, it } from 'vitest';
import { buildReceipt, buildScanUrl, formatAmount, formatEventDate, formatIst, formatRupees, pdfSafe } from '@/lib/payments/format';
import { grossUpToPaise } from '@/lib/payments/pricing';

describe('formatEventDate', () => {
  it('turns the stored text into a readable date with the weekday', () => {
    expect(formatEventDate('OCT 18, 2026')).toBe('Sun, 18 Oct 2026');
    expect(formatEventDate('Dec 5, 2026')).toBe('Sat, 5 Dec 2026');
  });
  it('never shows "Invalid Date": unreadable text is returned as typed, empty becomes a placeholder', () => {
    expect(formatEventDate('Diwali weekend')).toBe('Diwali weekend');
    expect(formatEventDate('FEB 31, 2026')).toBe('FEB 31, 2026'); // not a real day
    expect(formatEventDate('')).toBe('To be announced');
    expect(formatEventDate(undefined)).toBe('To be announced');
  });
});

describe('formatRupees', () => {
  it('always uses two decimals and Indian grouping', () => {
    expect(formatRupees(500)).toBe('Rs. 500.00');
    expect(formatRupees(424.15)).toBe('Rs. 424.15');
    expect(formatRupees(123456.5)).toBe('Rs. 1,23,456.50');
    expect(formatRupees(NaN)).toBe('Rs. 0.00');
  });
});

describe('formatIst', () => {
  it('shows Indian time regardless of the server timezone', () => {
    expect(formatIst('2026-10-01T16:10:00Z')).toMatch(/1 Oct 2026, 9:40\s?pm/i);
    expect(formatIst('nonsense')).toBe('');
  });
});

describe('buildScanUrl', () => {
  it('matches the link the gate scanner reads and tolerates a trailing slash', () => {
    expect(buildScanUrl('https://punerimallus.com/', 'abc-123', 'VIP011')).toBe('https://punerimallus.com/gate?bid=abc-123&tno=VIP011');
    // With the server's signature, which is what newly issued passes carry.
    expect(buildScanUrl('https://punerimallus.com', 'abc-123', 'VIP011', 'deadbeefdeadbeef')).toBe(
      'https://punerimallus.com/gate?bid=abc-123&tno=VIP011&sig=deadbeefdeadbeef',
    );
  });
});

describe('buildReceipt', () => {
  const vip = (price: number) => ({ categoryName: 'VIP', unitPrice: price });

  it('groups passes by category and price', () => {
    const r = buildReceipt([vip(500), vip(500), { categoryName: 'General', unitPrice: 200 }], 0);
    expect(r.lines).toEqual([
      { name: 'VIP', qty: 2, unitPrice: 500, amount: 1000 },
      { name: 'General', qty: 1, unitPrice: 200, amount: 200 },
    ]);
    expect(r.subtotal).toBe(1200);
  });

  it("keeps a coupon's free pass on its own line, named after the code", () => {
    // Same category, same price of nothing: without the code in the key, two gifts from two
    // different coupons would merge, and the buyer would never see which code paid for what.
    const r = buildReceipt([
      vip(500),
      { categoryName: 'VIP', unitPrice: 0, free: true, couponCode: 'TRIBE20' },
      { categoryName: 'VIP', unitPrice: 0, free: true, couponCode: 'FOUNDER' },
    ], 0);
    expect(r.lines).toEqual([
      { name: 'VIP', qty: 1, unitPrice: 500, amount: 500 },
      { name: 'VIP (free - TRIBE20)', qty: 1, unitPrice: 0, amount: 0 },
      { name: 'VIP (free - FOUNDER)', qty: 1, unitPrice: 0, amount: 0 },
    ]);
    expect(r.subtotal).toBe(500);
  });

  it('still groups several passes from the same coupon together', () => {
    const r = buildReceipt([
      { categoryName: 'VIP', unitPrice: 0, free: true, couponCode: 'TRIBE20' },
      { categoryName: 'VIP', unitPrice: 0, free: true, couponCode: 'TRIBE20' },
    ], 0);
    expect(r.lines).toEqual([{ name: 'VIP (free - TRIBE20)', qty: 2, unitPrice: 0, amount: 0 }]);
  });

  it('derives the total with the same formula as checkout when the charge is unknown', () => {
    const r = buildReceipt([vip(500), vip(500)], 0);
    expect(r.total).toBe(grossUpToPaise(1000) / 100);
    expect(r.fee).toBeCloseTo(r.total - 1000, 2);
  });

  it('uses the real amount charged when it is known, so the receipt matches Razorpay exactly', () => {
    const r = buildReceipt([vip(424.15), vip(424.15)], 100, 76600);
    expect(r.subtotal).toBe(848.3);
    expect(r.base).toBe(748.3);
    expect(r.total).toBe(766);
    expect(r.fee).toBe(17.7);
    expect(r.base + r.fee).toBeCloseTo(r.total, 2);
  });

  it('never applies more points than the subtotal', () => {
    expect(buildReceipt([vip(100)], 500).pointsApplied).toBe(100);
    expect(buildReceipt([vip(100)], -5).pointsApplied).toBe(0);
  });
});

describe('pdfSafe', () => {
  it('keeps normal text and drops characters the PDF font cannot draw', () => {
    expect(pdfSafe('Onam Night - Baner, Pune')).toBe('Onam Night - Baner, Pune');
    expect(pdfSafe('Café  Mallu—Night')).toBe('Café Mallu—Night');
    expect(pdfSafe('Party 🎉 മലയാളം')).toBe('Party');
  });
});

describe('formatAmount', () => {
  it('leaves whole rupees whole', () => {
    expect(formatAmount(2)).toBe('2');
    expect(formatAmount(400)).toBe('400');
    expect(formatAmount(1500)).toBe('1,500');
    expect(formatAmount(100000)).toBe('1,00,000');  // Indian grouping
  });

  it('gives a fractional amount both decimals', () => {
    // A group pass of 5 at Rs.2 is Rs.0.40 each. "0.4" looked like a rendering fault.
    expect(formatAmount(0.4)).toBe('0.40');
    expect(formatAmount(166.67)).toBe('166.67');
    expect(formatAmount(424.15)).toBe('424.15');
    expect(formatAmount(0.5)).toBe('0.50');
  });

  it('rounds to two decimals rather than trailing off', () => {
    expect(formatAmount(166.666)).toBe('166.67');
    expect(formatAmount(0.333)).toBe('0.33');
  });

  it('copes with nothing sensible', () => {
    expect(formatAmount(0)).toBe('0');
    expect(formatAmount(NaN)).toBe('0');
    expect(formatAmount(Infinity)).toBe('0');
  });
});


// ==========================================================================================
// A receipt has to add up. The invariant, on every receipt we have ever issued:
//
//     subtotal - points - discount + fee === total
//
// Upgrades broke it. An upgraded pass is listed at what its category is worth, but the buyer
// got there by buying a cheaper one and topping up — and that top-up can be discounted, or
// waived by an organiser's rule, or the first pass bought at the member rate. The total then
// came out BELOW its own subtotal with nothing in between, on the document the buyer keeps.
describe('the receipt always balances', () => {
  const balances = (r: ReturnType<typeof buildReceipt>) =>
    Math.abs(Math.round((r.subtotal - r.pointsApplied - r.adjustment + r.fee) * 100) / 100 - r.total) < 0.011;

  const fanPit = [{ categoryName: 'FAN PIT', unitPrice: 1999 }];

  it('leaves an ordinary booking exactly as it always was', () => {
    const r = buildReceipt([{ categoryName: 'REGULAR', unitPrice: 1049 }], 0, grossUpToPaise(1049));
    expect(r.adjustment).toBe(0);
    expect(r.subtotal).toBe(1049);
    expect(balances(r)).toBe(true);
  });

  it('balances when the upgrade was paid for in full', () => {
    const r = buildReceipt(fanPit, 0, grossUpToPaise(1049) + grossUpToPaise(950));
    expect(r.adjustment).toBe(0);
    expect(balances(r)).toBe(true);
  });

  it('names the waived amount when the organiser made the upgrade free', () => {
    // They hold a 1999 pass having paid only for a 1049 one. The 950 they did not pay is a
    // discount, and recovering it exactly is the test: a balanced receipt that invented the
    // wrong number would be no better than an unbalanced one.
    const r = buildReceipt(fanPit, 0, grossUpToPaise(1049));
    expect(r.adjustment).toBeCloseTo(950, 1);
    expect(r.fee).toBeGreaterThan(0);
    expect(balances(r)).toBe(true);
  });

  it('recovers a member discount carried through an upgrade', () => {
    // REGULAR at the member rate of 900 instead of 1049, then upgraded for the full 950.
    const r = buildReceipt(fanPit, 0, grossUpToPaise(900) + grossUpToPaise(950));
    expect(r.adjustment).toBeCloseTo(149, 0);
    expect(balances(r)).toBe(true);
  });

  it('never reports a negative fee or a negative discount', () => {
    for (const paise of [1, 100, 50000, grossUpToPaise(1999), 500000]) {
      const r = buildReceipt(fanPit, 0, paise);
      expect(r.fee).toBeGreaterThanOrEqual(0);
      expect(r.adjustment).toBeGreaterThanOrEqual(0);
      expect(balances(r)).toBe(true);
    }
  });

  it('still balances with Tribe Points on top of a discount', () => {
    const r = buildReceipt(fanPit, 200, grossUpToPaise(1049));
    expect(r.pointsApplied).toBe(200);
    expect(balances(r)).toBe(true);
  });

  it('balances when the amount paid is unknown and has to be derived', () => {
    const r = buildReceipt(fanPit, 0, null);
    expect(r.adjustment).toBe(0);
    expect(balances(r)).toBe(true);
  });
});

// ==========================================================================================
// Money charged ON TOP of what the passes list for.
//
// The receipt balanced without this, which is exactly why it went unnoticed: the whole extra
// charge simply landed in the gateway fee line. A Rs500 handling charge printed as a Rs560
// "payment gateway fee" on a document the buyer keeps.
describe('an extra charge on the receipt', () => {
  const FANPIT = 1999;
  const passes = [{ categoryName: 'FANPIT', unitPrice: FANPIT }];
  // What a REGULAR buyer who upgraded to FANPIT has paid in total, grossed up, in paise.
  const PAID_PLAIN = 204731;

  it('gives the charge its own line instead of hiding it in the fee', () => {
    const plain = buildReceipt(passes, 0, PAID_PLAIN);
    const charged = buildReceipt(passes, 0, PAID_PLAIN + 10000, 100);
    expect(charged.extraCharge).toBe(100);
    // The fee moves only by the gateway's own cut on the extra, never by the extra itself.
    expect(charged.fee - plain.fee).toBeLessThan(5);
  });

  it('still adds up, top to bottom, with the charge in it', () => {
    const r = buildReceipt(passes, 0, PAID_PLAIN + 50000, 500);
    const sum = r.subtotal - r.pointsApplied - r.adjustment + r.extraCharge + r.fee;
    expect(Math.round(sum * 100) / 100).toBe(r.total);
  });

  it('is zero on every receipt that never had one', () => {
    expect(buildReceipt(passes, 0, PAID_PLAIN).extraCharge).toBe(0);
    expect(buildReceipt(passes, 0).extraCharge).toBe(0);
  });

  it('leaves an ordinary receipt identical to the paisa', () => {
    // Passing zero must change nothing at all about a receipt already in somebody's inbox.
    expect(buildReceipt(passes, 0, PAID_PLAIN, 0)).toEqual(buildReceipt(passes, 0, PAID_PLAIN));
  });

  it('never drives the fee negative, however wrong the figure handed in', () => {
    const r = buildReceipt(passes, 0, PAID_PLAIN, 99999);
    expect(r.fee).toBeGreaterThanOrEqual(0);
    expect(r.extraCharge).toBeLessThanOrEqual(Math.round((r.total - r.base) * 100) / 100);
    const sum = r.subtotal - r.pointsApplied - r.adjustment + r.extraCharge + r.fee;
    expect(Math.round(sum * 100) / 100).toBe(r.total);
  });

  it('shows nothing extra when the buyer in fact paid less than list', () => {
    // A waived upgrade with a small charge on top still nets out to a discount. The discount
    // line already accounts for it, and the fee there is exact.
    const r = buildReceipt(passes, 0, 117677, 100);
    expect(r.extraCharge).toBe(0);
    expect(r.adjustment).toBeGreaterThan(0);
    const sum = r.subtotal - r.pointsApplied - r.adjustment + r.extraCharge + r.fee;
    expect(Math.round(sum * 100) / 100).toBe(r.total);
  });

  it('ignores a nonsense figure rather than printing one', () => {
    expect(buildReceipt(passes, 0, PAID_PLAIN, NaN).extraCharge).toBe(0);
    expect(buildReceipt(passes, 0, PAID_PLAIN, -50).extraCharge).toBe(0);
  });
});
