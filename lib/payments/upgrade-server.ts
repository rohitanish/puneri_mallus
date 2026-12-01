// Completing a paid upgrade: the swap itself.
//
// This runs AFTER Razorpay has confirmed the money. Everything it does is ordered around one
// rule: the buyer must never be left without a valid pass. So the new seat is made permanent
// first, the pass is swapped on the booking second, and the old seat is given back LAST. A
// crash at any point leaves the buyer holding either their old pass or their new one, never
// neither.
//
// It is also called more than once on purpose. A webhook, a browser callback and the
// five-minute reconcile can all arrive for the same payment, so every step is written to be
// safe to repeat:
//
//   confirm reservation  - already idempotent in the database
//   swap on the booking  - detects its own work via upgradedTo and skips
//   free the old seat    - returns 0 the second time, which is not an error
//   record the upgrade   - unique on (event_id, to_ticket_number); a duplicate means done
//   add to amount_paid   - tied to that insert, so it happens exactly once
//
// Kept free of Supabase so each of those can be tested with fakes.

import { buildIssuedTickets } from './fulfil';
import { applyUpgrade, type UpgradablePass } from './upgrade';
import { ticketNumberValue } from './inventory';
import type { IssuedTicket, PaymentOrder } from './types';

/** How many times to retry the booking write when someone else is editing it. */
const MAX_SWAP_RETRIES = 4;

export interface UpgradeBookingRow {
  id: string;
  event_id: string | null;
  tickets_data: IssuedTicket[] | null;
  scan_version: number | null;
}

export interface UpgradeRecord {
  bookingId: string;
  eventId: string;
  fromCategoryId: string | null;
  toCategoryId: string | null;
  fromTicketNumber: string;
  toTicketNumber: string;
  amountPaise: number;
  priceDifference: number | null;
  adjustment: number | null;
  razorpayOrderId: string | null;
  razorpayPaymentId: string | null;
  reservationId: string | null;
  actor: 'CUSTOMER' | 'ADMIN';
  actorEmail: string | null;
  actorId: string | null;
}

export interface UpgradeDeps {
  /** Make the newly bought seat permanent. Idempotent. */
  confirmReservation(reservationId: string): Promise<{ alreadyConfirmed: boolean }>;

  loadBooking(bookingId: string): Promise<UpgradeBookingRow | null>;
  /** Compare-and-set on scan_version. False means somebody else wrote first; read and retry. */
  saveTickets(bookingId: string, tickets: IssuedTicket[], fromVersion: number): Promise<boolean>;

  /**
   * Which reservation is holding this seat, but ONLY if it is one of this booking's own.
   *
   * The ownership check is the point. Reading the id straight off the seat row would make the
   * release check vacuous, so a seat that had already been resold to somebody else would be
   * taken from the buyer now holding it. Returns null when the seat is not ours to free.
   */
  reservationHoldingSeat(bookingId: string, categoryId: string, number: number): Promise<string | null>;
  /** Give one seat back. False (or 0 rows) when it was already freed. */
  freeSeat(reservationId: string, categoryId: string, number: number): Promise<boolean>;

  /** The audit row. 'DUPLICATE' means this exact upgrade was already recorded. */
  recordUpgrade(row: UpgradeRecord): Promise<'INSERTED' | 'DUPLICATE'>;
  findUpgrade(eventId: string, toTicketNumber: string): Promise<{ bookingId: string } | null>;

  /** Add what the buyer just paid to the booking's running total. */
  addAmountPaid(bookingId: string, delta: number): Promise<void>;
  /**
   * A breadcrumb on the OLD pass's history saying it was upgraded.
   *
   * It deliberately carries no detail: scan_log has no column for one, and the pairing it
   * would hold — which pass replaced which, for how much — is already the whole point of the
   * ticket_upgrades row written just above. Two half-records would only disagree eventually.
   */
  logScan(row: { bookingId: string; eventId: string | null; ticketNumber: string }): Promise<void>;

  log(message: string, extra?: unknown): void;
  now(): Date;
}

export class UpgradeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UpgradeError';
  }
}

export interface UpgradeOutcome {
  bookingId: string;
  from: string;
  to: string;
  /** False when this call found the work already done by an earlier one. */
  changed: boolean;
  seatFreed: boolean;
}

/**
 * Finish a paid TICKET_UPGRADE order. Returns the booking it upgraded.
 *
 * Throws rather than half-finishing. fulfilOrder catches that, puts the order back to PAID and
 * lets the next webhook retry or reconcile sweep try again — which is the right outcome,
 * because every step here is safe to repeat and a partial upgrade is the one thing we cannot
 * leave behind.
 */
export async function completeUpgrade(
  order: PaymentOrder,
  paymentId: string,
  deps: UpgradeDeps,
): Promise<UpgradeOutcome> {
  const bookingId = order.booking_id;
  if (!bookingId) throw new UpgradeError('UPGRADE_NO_BOOKING: the order does not say which booking to upgrade');

  const eventId = order.event_id;
  if (!eventId) throw new UpgradeError('UPGRADE_NO_EVENT');

  const reservationId = order.reservation_id;
  const allocations = order.allocated_tickets;
  if (!reservationId || !allocations || allocations.length === 0) {
    throw new UpgradeError('UPGRADE_NO_RESERVATION: no seat was held for this upgrade');
  }

  const line = (order.cart || [])[0];
  const fromNumber = line?.upgradeFrom;
  const fromCategoryId = line?.upgradeFromCategoryId;
  if (!line || !fromNumber || !fromCategoryId) {
    throw new UpgradeError('UPGRADE_NO_SOURCE_PASS: the order does not say which pass it replaces');
  }

  // The reservation records exactly one seat for an upgrade. More or fewer means the order is
  // corrupt, and guessing would hand the buyer the wrong pass.
  const seats = allocations.reduce((n, a) => n + (a.numbers?.length ?? 0), 0);
  if (seats !== 1) {
    throw new UpgradeError(`UPGRADE_BAD_ALLOCATION: expected exactly 1 seat, found ${seats}`);
  }

  // 1. The seat the buyer just paid for becomes permanently theirs.
  await deps.confirmReservation(reservationId);

  // 2. What the new pass is called. buildIssuedTickets already knows how to format a number
  //    from the category's prefix and width, so an upgraded pass is numbered by exactly the
  //    same code as every other pass rather than by a second copy of the rule.
  const issued = buildIssuedTickets(order, allocations)[0];
  if (!issued?.ticketNumber) throw new UpgradeError('UPGRADE_NO_PASS_NUMBER');

  // 3. Has an earlier call already finished this? The audit row is written last, so finding
  //    one means every step below it also completed.
  const done = await deps.findUpgrade(eventId, issued.ticketNumber);
  if (done) {
    deps.log('UPGRADE_ALREADY_DONE', { orderId: order.razorpay_order_id, to: issued.ticketNumber });
    return { bookingId: done.bookingId, from: fromNumber, to: issued.ticketNumber, changed: false, seatFreed: false };
  }

  // 4. Swap the pass over on the booking, under the same compare-and-set the gate uses.
  const swapped = await swapOnBooking(bookingId, fromNumber, issued, deps);

  // 5. ONLY NOW does the old seat go back on sale. Everything above has to have worked first:
  //    until this line the buyer holds two valid passes, which is recoverable. Freeing the old
  //    seat before the new pass existed would leave them holding none, which is not.
  let seatFreed = false;
  const number = ticketNumberValue(fromNumber, prefixOf(fromNumber));
  if (number !== null) {
    const holder = await deps.reservationHoldingSeat(bookingId, fromCategoryId, number);
    if (holder) {
      try {
        seatFreed = await deps.freeSeat(holder, fromCategoryId, number);
      } catch (e) {
        // Logged, never thrown. The buyer has their upgrade; a seat that did not go back on
        // sale is a counting problem for an admin, not a reason to fail a completed payment
        // and risk the whole swap being retried.
        deps.log('UPGRADE_SEAT_RELEASE_FAILED', { bookingId, fromNumber, e });
      }
    } else {
      deps.log('UPGRADE_SEAT_NOT_OURS', { bookingId, fromNumber, fromCategoryId });
    }
  }

  // 6. The audit row, which is also the idempotency key for everything above.
  const recorded = await deps.recordUpgrade({
    bookingId,
    eventId,
    fromCategoryId,
    toCategoryId: issued.categoryId ?? null,
    fromTicketNumber: fromNumber,
    toTicketNumber: issued.ticketNumber,
    amountPaise: order.amount_paise,
    // The parts, not just the total. amount_paise alone cannot be explained once the category
    // prices have moved on, which they will between now and anyone asking.
    priceDifference: typeof line.upgradeDifference === 'number' ? line.upgradeDifference : null,
    // The standing rule and the counter's one-off added together, because what priced this
    // upgrade is their sum and the column exists so that price_difference + adjustment still
    // explains the amount years later. The two parts stay separable on the order's cart line.
    adjustment:
      typeof line.upgradeAdjustment === 'number' || typeof line.upgradeSurcharge === 'number'
        ? (line.upgradeAdjustment ?? 0) + (line.upgradeSurcharge ?? 0)
        : null,
    razorpayOrderId: order.razorpay_order_id,
    razorpayPaymentId: paymentId,
    reservationId,
    // The order carries who operated the tool. Falling back to the buyer is right for an
    // upgrade the buyer started themselves, and for any order written before this was recorded.
    actor: line.upgradeActor === 'ADMIN' ? 'ADMIN' : 'CUSTOMER',
    actorEmail: line.upgradeActorEmail ?? order.receipt_email,
    actorId: line.upgradeActorId ?? order.user_id,
  });

  // 7. Tied to that insert, so a retried call cannot add the money twice.
  if (recorded === 'INSERTED' && order.base_amount > 0) {
    try {
      await deps.addAmountPaid(bookingId, order.base_amount);
    } catch (e) {
      deps.log('UPGRADE_AMOUNT_PAID_FAILED', { bookingId, e });
    }
  }

  try {
    await deps.logScan({ bookingId, eventId, ticketNumber: fromNumber });
  } catch (e) {
    deps.log('UPGRADE_SCAN_LOG_FAILED', { bookingId, e });
  }

  return { bookingId, from: fromNumber, to: issued.ticketNumber, changed: swapped, seatFreed };
}

/**
 * Retire the old pass and add the new one on the booking, retrying if somebody else writes
 * first. Returns false when an earlier call had already done it.
 */
async function swapOnBooking(
  bookingId: string,
  fromNumber: string,
  issued: IssuedTicket,
  deps: UpgradeDeps,
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_SWAP_RETRIES; attempt += 1) {
    const booking = await deps.loadBooking(bookingId);
    if (!booking) throw new UpgradeError(`UPGRADE_BOOKING_GONE: ${bookingId}`);

    const tickets = (booking.tickets_data || []) as IssuedTicket[];
    const old = tickets.find((t) => t.ticketNumber === fromNumber);
    if (!old) throw new UpgradeError(`UPGRADE_PASS_NOT_IN_BOOKING: ${fromNumber}`);

    // Already swapped by an earlier call for this same payment.
    if (old.upgradedTo === issued.ticketNumber) return false;
    // Swapped to something ELSE: two upgrades raced on one pass. Refusing is the only safe
    // answer — the buyer has moved on and this payment must be looked at by a person.
    if (old.upgradedTo) {
      throw new UpgradeError(`UPGRADE_ALREADY_MOVED: ${fromNumber} was upgraded to ${old.upgradedTo}`);
    }
    // Somebody walked in on the old pass between paying and this running.
    if (old.status === 'CHECKED_IN' || (Math.floor(Number(old.admitted)) || 0) > 0) {
      throw new UpgradeError(`UPGRADE_PASS_ADMITTED: ${fromNumber} has already been used at the gate`);
    }

    const applied = applyUpgrade(tickets as UpgradablePass[], fromNumber, {
      categoryId: issued.categoryId ?? '',
      categoryName: issued.categoryName,
      ticketNumber: issued.ticketNumber,
    }, deps.now());
    if (!applied) throw new UpgradeError(`UPGRADE_PASS_NOT_IN_BOOKING: ${fromNumber}`);

    const ok = await deps.saveTickets(bookingId, applied.tickets as IssuedTicket[], booking.scan_version || 0);
    if (ok) return true;
    deps.log('UPGRADE_SWAP_RETRY', { bookingId, attempt: attempt + 1 });
  }
  throw new UpgradeError(`UPGRADE_SWAP_CONTENDED: could not write ${bookingId} after ${MAX_SWAP_RETRIES} tries`);
}

/** The non-numeric lead of a pass number, used to read its number off ("GA-013" -> "GA-"). */
function prefixOf(ticketNumber: string): string {
  const m = /^(.*?)(\d+)$/.exec(ticketNumber);
  return m ? m[1] : '';
}
