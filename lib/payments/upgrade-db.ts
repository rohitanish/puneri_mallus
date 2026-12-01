// The Supabase half of completing an upgrade.
//
// Every one of these is a thin wrapper over a query, so that upgrade-server.ts — where all the
// ordering and idempotency rules live — can be tested with fakes and never needs a database.
//
// Written as a factory taking the client rather than importing supabaseAdmin from server.ts,
// which would make the two files import each other.

import type { SupabaseClient } from '@supabase/supabase-js';
import { confirmInventory, voidTicketNumber } from './inventory';
import type { UpgradeBookingRow, UpgradeDeps, UpgradeRecord } from './upgrade-server';
import type { IssuedTicket } from './types';

/** Postgres' unique-violation code. A duplicate here means an earlier call already finished. */
const UNIQUE_VIOLATION = '23505';

export function upgradeDeps(
  db: SupabaseClient,
  log: (message: string, extra?: unknown) => void = () => undefined,
): UpgradeDeps {
  const rpc = { rpc: (fn: string, args: Record<string, unknown>) => db.rpc(fn, args) };

  return {
    async confirmReservation(reservationId) {
      const out = await confirmInventory(rpc, reservationId);
      return { alreadyConfirmed: out.alreadyConfirmed };
    },

    async loadBooking(bookingId) {
      const { data, error } = await db
        .from('ticket_bookings')
        .select('id, event_id, tickets_data, scan_version')
        .eq('id', bookingId)
        .maybeSingle();
      if (error) throw new Error(`UPGRADE_BOOKING_READ: ${error.message}`);
      return (data as UpgradeBookingRow | null) ?? null;
    },

    async saveTickets(bookingId, tickets, fromVersion) {
      // The same compare-and-set the gate uses, so an upgrade landing at the exact moment
      // somebody is scanning cannot overwrite an admission (or be overwritten by one).
      const { data, error } = await db
        .from('ticket_bookings')
        .update({ tickets_data: tickets as IssuedTicket[], scan_version: fromVersion + 1 })
        .eq('id', bookingId)
        .eq('scan_version', fromVersion)
        .select('id');
      if (error) throw new Error(`UPGRADE_BOOKING_WRITE: ${error.message}`);
      return Array.isArray(data) && data.length === 1;
    },

    /**
     * The seat's holder, but only when it is one of this booking's own reservations.
     *
     * Reading the id straight off the seat row and handing it back would make
     * void_ticket_number's own reservation check vacuous: a seat that had since been resold to
     * somebody else would be taken from the buyer now holding it. Checking it against the
     * booking's orders keeps that guard real while still coping with a pass that is itself the
     * result of an earlier upgrade — its seat is held by that upgrade's reservation, not by
     * the original sale's.
     */
    async reservationHoldingSeat(bookingId, categoryId, number) {
      const { data: seat, error: seatErr } = await db
        .from('ticket_numbers')
        .select('reservation_id')
        .eq('category_id', categoryId)
        .eq('number', number)
        .maybeSingle();
      if (seatErr) throw new Error(`UPGRADE_SEAT_READ: ${seatErr.message}`);

      const holder = (seat as { reservation_id?: string | null } | null)?.reservation_id;
      if (!holder) return null;

      const { data: orders, error: orderErr } = await db
        .from('payment_orders')
        .select('reservation_id')
        .eq('booking_id', bookingId);
      if (orderErr) throw new Error(`UPGRADE_ORDER_READ: ${orderErr.message}`);

      const ours = new Set(
        (orders || []).map((o) => (o as { reservation_id?: string | null }).reservation_id).filter(Boolean),
      );
      return ours.has(holder) ? holder : null;
    },

    async freeSeat(reservationId, categoryId, number) {
      return voidTicketNumber(rpc, reservationId, categoryId, number);
    },

    async recordUpgrade(row: UpgradeRecord) {
      const { error } = await db.from('ticket_upgrades').insert({
        booking_id: row.bookingId,
        event_id: row.eventId,
        from_category_id: row.fromCategoryId,
        to_category_id: row.toCategoryId,
        from_ticket_number: row.fromTicketNumber,
        to_ticket_number: row.toTicketNumber,
        amount_paise: row.amountPaise,
        price_difference: row.priceDifference,
        adjustment: row.adjustment,
        razorpay_order_id: row.razorpayOrderId,
        razorpay_payment_id: row.razorpayPaymentId,
        reservation_id: row.reservationId,
        actor: row.actor,
        actor_email: row.actorEmail,
        actor_id: row.actorId,
      });
      if (!error) return 'INSERTED';
      // The unique index on (event_id, to_ticket_number) is the idempotency key: hitting it
      // means another call for this same payment already completed the swap.
      if (error.code === UNIQUE_VIOLATION) return 'DUPLICATE';
      throw new Error(`UPGRADE_RECORD: ${error.message}`);
    },

    async findUpgrade(eventId, toTicketNumber) {
      const { data, error } = await db
        .from('ticket_upgrades')
        .select('booking_id')
        .eq('event_id', eventId)
        .eq('to_ticket_number', toTicketNumber)
        .maybeSingle();
      if (error) throw new Error(`UPGRADE_FIND: ${error.message}`);
      const row = data as { booking_id?: string } | null;
      return row?.booking_id ? { bookingId: row.booking_id } : null;
    },

    async addAmountPaid(bookingId, delta) {
      // Read-modify-write is safe here only because the caller runs it exactly once, gated on
      // the audit row having actually inserted. It is never called on a repeat.
      const { data, error } = await db
        .from('ticket_bookings')
        .select('amount_paid')
        .eq('id', bookingId)
        .maybeSingle();
      if (error) throw new Error(`UPGRADE_AMOUNT_READ: ${error.message}`);
      const current = Number((data as { amount_paid?: number } | null)?.amount_paid) || 0;
      const { error: writeErr } = await db
        .from('ticket_bookings')
        .update({ amount_paid: Math.round((current + delta) * 100) / 100 })
        .eq('id', bookingId);
      if (writeErr) throw new Error(`UPGRADE_AMOUNT_WRITE: ${writeErr.message}`);
    },

    async logScan(row) {
      // action 'UPGRADE' is deliberately not one of the admitting actions (see attendance.ts),
      // so it appears in the history without ever counting as somebody walking in.
      const { error } = await db.from('scan_log').insert({
        booking_id: row.bookingId,
        ticket_number: row.ticketNumber,
        event_id: row.eventId,
        admitted: 0,
        action: 'UPGRADE',
        actor_role: 'SYSTEM',
      });
      if (error) throw new Error(`UPGRADE_SCAN_LOG: ${error.message}`);
    },

    log,
    now: () => new Date(),
  };
}
