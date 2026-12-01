// Completing a paid upgrade.
//
// A webhook, a browser callback and the five-minute reconcile can all arrive for the same
// payment, and any of them can die halfway. So almost every test here is about repetition and
// interruption rather than the happy path: calling twice must not free two seats or charge the
// booking twice, and a crash at any step must leave the buyer holding a valid pass.

import { describe, expect, it, vi } from 'vitest';
import {
  completeUpgrade,
  UpgradeError,
  type UpgradeBookingRow,
  type UpgradeDeps,
  type UpgradeRecord,
} from '@/lib/payments/upgrade-server';
import type { IssuedTicket, PaymentOrder } from '@/lib/payments/types';

const NOW = new Date('2026-12-01T10:00:00.000Z');

const order = (over: Partial<PaymentOrder> = {}): PaymentOrder => ({
  razorpay_order_id: 'order_up1',
  razorpay_payment_id: null,
  user_id: 'user-1',
  payment_type: 'TICKET_UPGRADE',
  plan: null,
  event_id: 'evt_1',
  cart: [{
    categoryId: 'fan',
    name: 'FANPIT',
    prefix: 'FANPIT-',
    qty: 1,
    unitPrice: 20,
    numberWidth: 3,
    upgradeFrom: 'REGULAR-055',
    upgradeFromCategoryId: 'reg',
    upgradeDifference: 20,
    upgradeAdjustment: 0,
  }],
  event_snapshot: null,
  points_to_redeem: 0,
  is_member_at_order: false,
  receipt_email: 'buyer@example.com',
  base_amount: 20,
  amount_paise: 2048,
  currency: 'INR',
  status: 'PROCESSING',
  status_reason: null,
  processing_started_at: null,
  allocated_tickets: [{ categoryId: 'fan', qty: 1, endSold: 12, numbers: [12] }],
  booking_id: 'book-1',
  loyalty_applied: false,
  reservation_id: 'res_up1',
  ledger_recorded: false,
  email_status: 'PENDING',
  email_attempts: 0,
  email_error: null,
  last_emailed_at: null,
  fulfilled_via: null,
  fulfilled_at: null,
  refunded_amount_paise: 0,
  created_at: NOW.toISOString(),
  ...over,
});

const originalPass = (over: Partial<IssuedTicket> = {}): IssuedTicket => ({
  categoryId: 'reg',
  categoryName: 'REGULAR',
  ticketNumber: 'REGULAR-055',
  status: 'ISSUED',
  ...over,
});

interface World {
  deps: UpgradeDeps;
  booking: UpgradeBookingRow;
  upgrades: UpgradeRecord[];
  freed: { reservationId: string; categoryId: string; number: number }[];
  amountAdded: number[];
  calls: string[];
  confirmed: string[];
}

function world(over: {
  tickets?: IssuedTicket[];
  seatOwner?: string | null;
  saveFailsTimes?: number;
  freeSeatThrows?: boolean;
} = {}): World {
  const booking: UpgradeBookingRow = {
    id: 'book-1',
    event_id: 'evt_1',
    tickets_data: over.tickets ?? [originalPass()],
    scan_version: 3,
  };
  const upgrades: UpgradeRecord[] = [];
  const freed: World['freed'] = [];
  const amountAdded: number[] = [];
  const calls: string[] = [];
  const confirmed: string[] = [];
  let saveFailsLeft = over.saveFailsTimes ?? 0;
  const freedSeats = new Set<string>();

  const deps: UpgradeDeps = {
    async confirmReservation(reservationId) {
      calls.push('confirmReservation');
      confirmed.push(reservationId);
      return { alreadyConfirmed: false };
    },
    async loadBooking(id) {
      calls.push('loadBooking');
      return id === booking.id ? { ...booking, tickets_data: [...(booking.tickets_data || [])] } : null;
    },
    async saveTickets(id, tickets, fromVersion) {
      calls.push('saveTickets');
      if (saveFailsLeft > 0) { saveFailsLeft -= 1; return false; }
      if ((booking.scan_version || 0) !== fromVersion) return false;
      booking.tickets_data = tickets;
      booking.scan_version = (booking.scan_version || 0) + 1;
      return true;
    },
    async reservationHoldingSeat() {
      calls.push('reservationHoldingSeat');
      return over.seatOwner === undefined ? 'res_original' : over.seatOwner;
    },
    async freeSeat(reservationId, categoryId, number) {
      calls.push('freeSeat');
      if (over.freeSeatThrows) throw new Error('database said no');
      const key = `${categoryId}:${number}`;
      if (freedSeats.has(key)) return false; // already gone, exactly as the database reports
      freedSeats.add(key);
      freed.push({ reservationId, categoryId, number });
      return true;
    },
    async recordUpgrade(row) {
      calls.push('recordUpgrade');
      if (upgrades.some((u) => u.eventId === row.eventId && u.toTicketNumber === row.toTicketNumber)) {
        return 'DUPLICATE';
      }
      upgrades.push(row);
      return 'INSERTED';
    },
    async findUpgrade(eventId, toTicketNumber) {
      calls.push('findUpgrade');
      const hit = upgrades.find((u) => u.eventId === eventId && u.toTicketNumber === toTicketNumber);
      return hit ? { bookingId: hit.bookingId } : null;
    },
    async addAmountPaid(_id, delta) {
      calls.push('addAmountPaid');
      amountAdded.push(delta);
    },
    async logScan() { calls.push('logScan'); },
    log: () => undefined,
    now: () => NOW,
  };

  return { deps, booking, upgrades, freed, amountAdded, calls, confirmed };
}

const passesOf = (w: World) => (w.booking.tickets_data || []);
const find = (w: World, n: string) => passesOf(w).find((t) => t.ticketNumber === n);

// ==========================================================================================
describe('the happy path', () => {
  it('retires the old pass, issues the new one and frees the old seat', async () => {
    const w = world();
    const out = await completeUpgrade(order(), 'pay_1', w.deps);

    expect(out).toMatchObject({ bookingId: 'book-1', from: 'REGULAR-055', to: 'FANPIT-012', changed: true, seatFreed: true });

    expect(find(w, 'REGULAR-055')).toMatchObject({ status: 'REFUNDED', upgradedTo: 'FANPIT-012' });
    expect(find(w, 'FANPIT-012')).toMatchObject({ status: 'ISSUED', upgradedFrom: 'REGULAR-055', categoryName: 'FANPIT' });
  });

  it('numbers the new pass with the target category’s own prefix and width', async () => {
    const w = world();
    await completeUpgrade(order({
      cart: [{ categoryId: 'fan', name: 'FANPIT', prefix: 'FP-', qty: 1, unitPrice: 20, numberWidth: 4,
               upgradeFrom: 'REGULAR-055', upgradeFromCategoryId: 'reg' }],
      allocated_tickets: [{ categoryId: 'fan', qty: 1, endSold: 7, numbers: [7] }],
    }), 'pay_1', w.deps);
    expect(find(w, 'FP-0007')).toBeTruthy();
  });

  it('gives the old seat back to the reservation that was holding it', async () => {
    const w = world();
    await completeUpgrade(order(), 'pay_1', w.deps);
    expect(w.freed).toEqual([{ reservationId: 'res_original', categoryId: 'reg', number: 55 }]);
  });

  it('records the upgrade with the money and both pass numbers', async () => {
    const w = world();
    await completeUpgrade(order(), 'pay_xyz', w.deps);
    expect(w.upgrades).toHaveLength(1);
    expect(w.upgrades[0]).toMatchObject({
      bookingId: 'book-1',
      eventId: 'evt_1',
      fromTicketNumber: 'REGULAR-055',
      toTicketNumber: 'FANPIT-012',
      amountPaise: 2048,
      razorpayPaymentId: 'pay_xyz',
      razorpayOrderId: 'order_up1',
    });
  });

  it('adds what was paid to the booking total', async () => {
    const w = world();
    await completeUpgrade(order(), 'pay_1', w.deps);
    expect(w.amountAdded).toEqual([20]);
  });

  it('leaves the buyer’s other passes alone', async () => {
    const sibling = originalPass({ ticketNumber: 'REGULAR-056' });
    const w = world({ tickets: [originalPass(), sibling] });
    await completeUpgrade(order(), 'pay_1', w.deps);
    expect(find(w, 'REGULAR-056')).toEqual(sibling);
  });
});

// ==========================================================================================
describe('the order things happen in', () => {
  it('makes the new seat permanent BEFORE touching the booking', async () => {
    const w = world();
    await completeUpgrade(order(), 'pay_1', w.deps);
    expect(w.calls.indexOf('confirmReservation')).toBeLessThan(w.calls.indexOf('saveTickets'));
  });

  it('frees the old seat only AFTER the new pass exists on the booking', async () => {
    // The whole safety design in one assertion. Reversed, a crash in between would leave the
    // buyer with no valid pass and their seat sold to somebody else.
    const w = world();
    await completeUpgrade(order(), 'pay_1', w.deps);
    expect(w.calls.indexOf('saveTickets')).toBeLessThan(w.calls.indexOf('freeSeat'));
  });

  it('records the upgrade LAST, so it is a true idempotency key', async () => {
    // Written first, a retry would short-circuit before freeing the old seat and the seat
    // would be lost for good.
    const w = world();
    await completeUpgrade(order(), 'pay_1', w.deps);
    expect(w.calls.indexOf('freeSeat')).toBeLessThan(w.calls.indexOf('recordUpgrade'));
  });
});

// ==========================================================================================
describe('being called more than once', () => {
  it('is safe to run twice and changes nothing the second time', async () => {
    const w = world();
    const first = await completeUpgrade(order(), 'pay_1', w.deps);
    const second = await completeUpgrade(order(), 'pay_1', w.deps);

    expect(first.changed).toBe(true);
    expect(second.changed).toBe(false);
    expect(second.bookingId).toBe('book-1');
  });

  it('never frees two seats', async () => {
    const w = world();
    await completeUpgrade(order(), 'pay_1', w.deps);
    await completeUpgrade(order(), 'pay_1', w.deps);
    expect(w.freed).toHaveLength(1);
  });

  it('never charges the booking twice', async () => {
    const w = world();
    await completeUpgrade(order(), 'pay_1', w.deps);
    await completeUpgrade(order(), 'pay_1', w.deps);
    expect(w.amountAdded).toEqual([20]);
  });

  it('never writes two audit rows', async () => {
    const w = world();
    await completeUpgrade(order(), 'pay_1', w.deps);
    await completeUpgrade(order(), 'pay_1', w.deps);
    expect(w.upgrades).toHaveLength(1);
  });

  it('never issues the new pass twice', async () => {
    const w = world();
    await completeUpgrade(order(), 'pay_1', w.deps);
    await completeUpgrade(order(), 'pay_1', w.deps);
    expect(passesOf(w).filter((t) => t.ticketNumber === 'FANPIT-012')).toHaveLength(1);
  });
});

// ==========================================================================================
describe('recovering from a crash halfway', () => {
  it('finishes an upgrade that swapped the pass but never recorded itself', async () => {
    // The webhook died between saveTickets and recordUpgrade. The reconcile sweep retries.
    const w = world();
    const half = { ...w.deps, recordUpgrade: async () => { throw new Error('died'); } } as UpgradeDeps;
    await expect(completeUpgrade(order(), 'pay_1', half)).rejects.toThrow('died');

    // The pass IS swapped, but nothing is recorded, so the retry must still complete it.
    expect(find(w, 'REGULAR-055')?.upgradedTo).toBe('FANPIT-012');
    expect(w.upgrades).toHaveLength(0);

    const retry = await completeUpgrade(order(), 'pay_1', w.deps);
    expect(retry.bookingId).toBe('book-1');
    expect(w.upgrades).toHaveLength(1);
    expect(w.amountAdded).toEqual([20]);
  });

  it('does not re-free a seat the crashed run already freed', async () => {
    const w = world();
    const half = { ...w.deps, recordUpgrade: async () => { throw new Error('died'); } } as UpgradeDeps;
    await expect(completeUpgrade(order(), 'pay_1', half)).rejects.toThrow();
    expect(w.freed).toHaveLength(1);

    await completeUpgrade(order(), 'pay_1', w.deps);
    expect(w.freed).toHaveLength(1); // the database reported it was already gone
  });

  it('completes even if the old seat could not be freed at all', async () => {
    // A seat that did not go back on sale is an admin's counting problem. It is NOT a reason
    // to fail a payment that already succeeded and leave the swap to be retried for ever.
    const w = world({ freeSeatThrows: true });
    const out = await completeUpgrade(order(), 'pay_1', w.deps);
    expect(out.seatFreed).toBe(false);
    expect(out.to).toBe('FANPIT-012');
    expect(w.upgrades).toHaveLength(1);
  });

  it('completes without freeing anything when the seat is no longer ours', async () => {
    const w = world({ seatOwner: null });
    const out = await completeUpgrade(order(), 'pay_1', w.deps);
    expect(out.seatFreed).toBe(false);
    expect(w.freed).toHaveLength(0);
    expect(find(w, 'FANPIT-012')).toBeTruthy();
  });
});

// ==========================================================================================
describe('two writers at once', () => {
  it('retries when somebody else writes the booking first', async () => {
    const w = world({ saveFailsTimes: 2 });
    const out = await completeUpgrade(order(), 'pay_1', w.deps);
    expect(out.changed).toBe(true);
    expect(w.calls.filter((c) => c === 'saveTickets')).toHaveLength(3);
  });

  it('gives up rather than looping for ever', async () => {
    const w = world({ saveFailsTimes: 99 });
    await expect(completeUpgrade(order(), 'pay_1', w.deps)).rejects.toThrow(/UPGRADE_SWAP_CONTENDED/);
  });
});

// ==========================================================================================
describe('refusing what it must not do', () => {
  it('refuses when the pass walked through the gate before the payment landed', async () => {
    const w = world({ tickets: [originalPass({ status: 'CHECKED_IN' })] });
    await expect(completeUpgrade(order(), 'pay_1', w.deps)).rejects.toThrow(/UPGRADE_PASS_ADMITTED/);
    expect(w.freed).toHaveLength(0);
  });

  it('refuses when the pass was partly admitted', async () => {
    const w = world({ tickets: [originalPass({ admitted: 1 })] });
    await expect(completeUpgrade(order(), 'pay_1', w.deps)).rejects.toThrow(/UPGRADE_PASS_ADMITTED/);
  });

  it('refuses when the pass was already upgraded to something ELSE', async () => {
    const w = world({ tickets: [originalPass({ status: 'REFUNDED', upgradedTo: 'PREMIUM-003' })] });
    await expect(completeUpgrade(order(), 'pay_1', w.deps)).rejects.toThrow(/UPGRADE_ALREADY_MOVED/);
  });

  it('refuses when the pass is not in the booking at all', async () => {
    const w = world({ tickets: [originalPass({ ticketNumber: 'REGULAR-099' })] });
    await expect(completeUpgrade(order(), 'pay_1', w.deps)).rejects.toThrow(/UPGRADE_PASS_NOT_IN_BOOKING/);
  });

  it('refuses an order with no booking to upgrade', async () => {
    const w = world();
    await expect(completeUpgrade(order({ booking_id: null }), 'pay_1', w.deps)).rejects.toThrow(/UPGRADE_NO_BOOKING/);
  });

  it('refuses an order with no seat held', async () => {
    const w = world();
    await expect(completeUpgrade(order({ reservation_id: null }), 'pay_1', w.deps)).rejects.toThrow(/UPGRADE_NO_RESERVATION/);
    await expect(completeUpgrade(order({ allocated_tickets: [] }), 'pay_1', w.deps)).rejects.toThrow(/UPGRADE_NO_RESERVATION/);
  });

  it('refuses an order that does not say which pass it replaces', async () => {
    const w = world();
    const noSource = order({ cart: [{ categoryId: 'fan', name: 'FANPIT', prefix: 'FANPIT-', qty: 1, unitPrice: 20 }] });
    await expect(completeUpgrade(noSource, 'pay_1', w.deps)).rejects.toThrow(/UPGRADE_NO_SOURCE_PASS/);
  });

  it('refuses an order holding more than one seat', async () => {
    // An upgrade is one pass for one pass. Two seats means the order is corrupt, and guessing
    // which one the buyer gets would be worse than refusing.
    const w = world();
    const twoSeats = order({ allocated_tickets: [{ categoryId: 'fan', qty: 2, endSold: 13, numbers: [12, 13] }] });
    await expect(completeUpgrade(twoSeats, 'pay_1', w.deps)).rejects.toThrow(/UPGRADE_BAD_ALLOCATION/);
  });

  it('never touches the booking when it refuses', async () => {
    const w = world({ tickets: [originalPass({ status: 'CHECKED_IN' })] });
    const before = JSON.stringify(w.booking);
    await expect(completeUpgrade(order(), 'pay_1', w.deps)).rejects.toThrow();
    // confirmReservation ran (the seat is paid for and theirs), but nothing was swapped.
    expect(find(w, 'FANPIT-012')).toBeUndefined();
    expect(JSON.parse(before).tickets_data[0].status).toBe('CHECKED_IN');
  });

  it('throws UpgradeError, so fulfilOrder puts the order back to PAID for the next sweep', async () => {
    const w = world({ tickets: [originalPass({ status: 'CHECKED_IN' })] });
    await expect(completeUpgrade(order(), 'pay_1', w.deps)).rejects.toBeInstanceOf(UpgradeError);
  });
});

// ==========================================================================================
describe('what the buyer is left holding', () => {
  it('always has at least one valid pass, at every step of the way', async () => {
    // Walk the whole sequence and assert the invariant after each possible failure point.
    const steps: (keyof UpgradeDeps)[] = ['confirmReservation', 'saveTickets', 'freeSeat', 'recordUpgrade'];
    for (const failAt of steps) {
      const w = world();
      const broken = { ...w.deps, [failAt]: vi.fn().mockRejectedValue(new Error(`died at ${failAt}`)) } as UpgradeDeps;
      await completeUpgrade(order(), 'pay_1', broken).catch(() => undefined);

      const live = passesOf(w).filter((t) => t.status !== 'REFUNDED');
      expect(live.length, `no valid pass left after failing at ${failAt}`).toBeGreaterThanOrEqual(1);
    }
  });
});


// ==========================================================================================
// The audit row has to answer "why that price?" long after the category prices have moved.
// amount_paise alone cannot: 2048 paise is a result, not an explanation.
describe('what the audit row can explain afterwards', () => {
  it('records the difference and the adjustment that produced the price', async () => {
    const w = world();
    await completeUpgrade(order(), 'pay_1', w.deps);
    expect(w.upgrades[0]).toMatchObject({ priceDifference: 20, adjustment: 0, amountPaise: 2048 });
  });

  it('keeps a negative adjustment, so a discounted path stays explainable', async () => {
    // REGULAR 1049 -> FANPIT 1999 is a 950 difference; the organiser knocked 200 off it.
    const w = world();
    const discounted = order({
      cart: [{ categoryId: 'fan', name: 'FANPIT', prefix: 'FANPIT-', qty: 1, unitPrice: 750,
               numberWidth: 3, upgradeFrom: 'REGULAR-055', upgradeFromCategoryId: 'reg',
               upgradeDifference: 950, upgradeAdjustment: -200 }],
    });
    await completeUpgrade(discounted, 'pay_2', w.deps);
    expect(w.upgrades[0]).toMatchObject({ priceDifference: 950, adjustment: -200 });
  });

  it('writes null rather than a wrong number when an older order never carried them', async () => {
    // An order created before this field existed. Null is honest; zero would claim the
    // organiser priced it at exactly the difference, which we do not actually know.
    const w = world();
    const legacy = order({
      cart: [{ categoryId: 'fan', name: 'FANPIT', prefix: 'FANPIT-', qty: 1, unitPrice: 20,
               numberWidth: 3, upgradeFrom: 'REGULAR-055', upgradeFromCategoryId: 'reg' }],
    });
    await completeUpgrade(legacy, 'pay_3', w.deps);
    expect(w.upgrades[0].priceDifference).toBeNull();
    expect(w.upgrades[0].adjustment).toBeNull();
  });

  it('records a free upgrade as free without losing why it was free', async () => {
    const w = world();
    const freeUpg = order({
      amount_paise: 0,
      base_amount: 0,
      cart: [{ categoryId: 'fan', name: 'FANPIT', prefix: 'FANPIT-', qty: 1, unitPrice: 0,
               numberWidth: 3, upgradeFrom: 'REGULAR-055', upgradeFromCategoryId: 'reg',
               upgradeDifference: 350, upgradeAdjustment: -350 }],
    });
    await completeUpgrade(freeUpg, 'free_1', w.deps);
    expect(w.upgrades[0]).toMatchObject({ amountPaise: 0, priceDifference: 350, adjustment: -350 });
  });
});


// ==========================================================================================
// Who the audit row names. The box office is the only way to upgrade anyone today, so an
// actor that always read CUSTOMER would have been wrong on every single row ever written.
describe('who the audit row says did it', () => {
  const adminCart = (over = {}) => [{
    categoryId: 'fan', name: 'FANPIT', prefix: 'FANPIT-', qty: 1, unitPrice: 20, numberWidth: 3,
    upgradeFrom: 'REGULAR-055', upgradeFromCategoryId: 'reg', ...over,
  }];

  it('names the admin who did it at the counter, not the customer who holds the pass', async () => {
    const w = world();
    await completeUpgrade(order({
      cart: adminCart({ upgradeActor: 'ADMIN', upgradeActorEmail: 'desk@punerimallus.com', upgradeActorId: 'admin-7' }),
    }), 'pay_a', w.deps);
    expect(w.upgrades[0]).toMatchObject({
      actor: 'ADMIN', actorEmail: 'desk@punerimallus.com', actorId: 'admin-7',
    });
  });

  it('names the buyer when the buyer upgraded their own pass', async () => {
    const w = world();
    await completeUpgrade(order({ cart: adminCart({ upgradeActor: 'CUSTOMER' }) }), 'pay_b', w.deps);
    expect(w.upgrades[0]).toMatchObject({
      actor: 'CUSTOMER', actorEmail: 'buyer@example.com', actorId: 'user-1',
    });
  });

  it('falls back to the buyer on an order written before the actor was recorded', async () => {
    const w = world();
    await completeUpgrade(order({ cart: adminCart() }), 'pay_c', w.deps);
    expect(w.upgrades[0]).toMatchObject({ actor: 'CUSTOMER', actorEmail: 'buyer@example.com' });
  });

  it('never lets an unrecognised actor through as ADMIN', async () => {
    // The value rides in on the order row. Anything that is not exactly ADMIN is the buyer,
    // so a malformed or tampered order cannot forge box-office authority in the audit trail.
    const w = world();
    await completeUpgrade(order({
      cart: adminCart({ upgradeActor: 'SUPERUSER' as unknown as 'ADMIN' }),
    }), 'pay_d', w.deps);
    expect(w.upgrades[0].actor).toBe('CUSTOMER');
  });
});

// ==========================================================================================
// A counter one-off and the organiser standing rule both move the price, and the audit row
// has a single column for it. What it stores therefore has to be their sum, or
// price_difference + adjustment stops explaining the amount -- which is the only reason the
// column exists. The two parts stay separable on the order cart line.
describe('an extra charge in the audit row', () => {
  const upgradeOrder = (over: Record<string, unknown>) => order({
    cart: [{ categoryId: 'fan', name: 'FANPIT', prefix: 'FANPIT-', qty: 1, unitPrice: 0,
             numberWidth: 3, upgradeFrom: 'REGULAR-055', upgradeFromCategoryId: 'reg',
             ...over }],
  });

  it('adds the counter charge to the organiser rule', async () => {
    const w = world();
    await completeUpgrade(
      upgradeOrder({ upgradeDifference: 950, upgradeAdjustment: -200, upgradeSurcharge: 50 }),
      'pay_s1', w.deps,
    );
    expect(w.upgrades[0]).toMatchObject({ priceDifference: 950, adjustment: -150 });
  });

  it('records it even when there was no rule to add it to', async () => {
    const w = world();
    await completeUpgrade(
      upgradeOrder({ upgradeDifference: 950, upgradeSurcharge: 100 }),
      'pay_s2', w.deps,
    );
    expect(w.upgrades[0]).toMatchObject({ priceDifference: 950, adjustment: 100 });
  });

  it('still writes null when an order carried neither, rather than inventing a zero', async () => {
    const w = world();
    await completeUpgrade(upgradeOrder({}), 'pay_s3', w.deps);
    expect(w.upgrades[0].adjustment).toBeNull();
  });

  it('leaves an upgrade with no extra charge reading exactly as before', async () => {
    const w = world();
    await completeUpgrade(
      upgradeOrder({ upgradeDifference: 950, upgradeAdjustment: -200 }),
      'pay_s4', w.deps,
    );
    expect(w.upgrades[0]).toMatchObject({ adjustment: -200 });
  });
});
