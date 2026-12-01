import { describe, expect, it, vi } from 'vitest';
import { deliverOrderEmail, DeliveryDeps } from '@/lib/payments/delivery';
import { PaymentOrder } from '@/lib/payments/types';
import { makeOrder } from './fakes';

function world(order: PaymentOrder) {
  const o = { ...order };
  let now = new Date('2026-09-30T10:00:00Z');
  const deps: DeliveryDeps = {
    getOrder: vi.fn(async () => ({ ...o })),
    updateOrder: vi.fn(async (_id, patch) => void Object.assign(o, patch)),
    sendTicketEmail: vi.fn(async () => undefined),
    sendMembershipEmail: vi.fn(async () => undefined),
    sendMartEmail: vi.fn(async () => undefined),
    markBookingEmail: vi.fn(async () => undefined),
    log: vi.fn(),
    now: () => now,
  };
  return { o, deps, advance: (ms: number) => (now = new Date(now.getTime() + ms)) };
}

const fulfilled = makeOrder({ status: 'FULFILLED', booking_id: 'b1', razorpay_payment_id: 'pay_1' });

describe('deliverOrderEmail', () => {
  it('sends once and records it', async () => {
    const w = world(fulfilled);
    expect((await deliverOrderEmail('order_1', w.deps)).status).toBe('SENT');
    expect((await deliverOrderEmail('order_1', w.deps)).status).toBe('ALREADY_SENT');
    expect(w.deps.sendTicketEmail).toHaveBeenCalledTimes(1);
    expect(w.deps.markBookingEmail).toHaveBeenCalledWith('b1', 'SENT', 1, expect.any(String));
  });

  it('records a failed send so it can be retried, then succeeds on retry', async () => {
    const w = world(fulfilled);
    (w.deps.sendTicketEmail as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('Resend 500'));
    const first = await deliverOrderEmail('order_1', w.deps);
    expect(first.status).toBe('FAILED');
    expect(w.o.email_status).toBe('FAILED');
    expect(w.o.email_error).toMatch(/Resend 500/);
    expect((await deliverOrderEmail('order_1', w.deps)).status).toBe('SENT');
    expect(w.o.email_attempts).toBe(2);
  });

  it('stops automatic retries after 5 attempts but still allows a manual resend', async () => {
    const w = world({ ...fulfilled, email_status: 'FAILED', email_attempts: 5 });
    expect((await deliverOrderEmail('order_1', w.deps)).status).toBe('GAVE_UP');
    expect((await deliverOrderEmail('order_1', w.deps, { force: true })).status).toBe('SENT');
  });

  it('does not email for unpaid, refunded or flagged orders', async () => {
    for (const status of ['CREATED', 'NEEDS_ATTENTION', 'REFUNDED'] as const) {
      const w = world({ ...fulfilled, status });
      expect((await deliverOrderEmail('order_1', w.deps, { force: true })).status).toBe('NOT_READY');
    }
  });

  it('rate-limits user resends', async () => {
    const w = world({ ...fulfilled, email_status: 'SENT', last_emailed_at: '2026-09-30T09:59:40Z' });
    expect((await deliverOrderEmail('order_1', w.deps, { force: true, minIntervalMs: 60_000 })).status).toBe('RATE_LIMITED');
    w.advance(60_000);
    expect((await deliverOrderEmail('order_1', w.deps, { force: true, minIntervalMs: 60_000 })).status).toBe('SENT');
  });

  it('admin can resend to a corrected email', async () => {
    const w = world(fulfilled);
    await deliverOrderEmail('order_1', w.deps, { force: true, overrideEmail: 'fixed@example.com' });
    expect(w.deps.sendTicketEmail).toHaveBeenCalledWith(expect.anything(), 'fixed@example.com');
    expect(w.o.receipt_email).toBe('fixed@example.com');
  });

  it('marks SKIPPED when there is no address at all', async () => {
    const w = world({ ...fulfilled, receipt_email: null });
    expect((await deliverOrderEmail('order_1', w.deps)).status).toBe('SKIPPED');
  });

  it('sends the right email per product', async () => {
    const m = world({ ...fulfilled, payment_type: 'LIFETIME', booking_id: null });
    await deliverOrderEmail('order_1', m.deps);
    expect(m.deps.sendMembershipEmail).toHaveBeenCalledWith('buyer@example.com', 'order_1', 'pay_1');
    const mart = world({ ...fulfilled, payment_type: 'MART', plan: 'YEARLY', booking_id: null });
    await deliverOrderEmail('order_1', mart.deps);
    expect(mart.deps.sendMartEmail).toHaveBeenCalledWith('buyer@example.com', 'YEARLY', 'order_1', 'pay_1');
  });
});

// ==========================================================================================
describe('upgrade emails', () => {
  const upgradeOrder = makeOrder({
    status: 'FULFILLED',
    booking_id: 'b1',
    razorpay_payment_id: 'pay_up',
    payment_type: 'TICKET_UPGRADE',
  });

  function upgradeWorld(order: PaymentOrder, withSender = true) {
    const w = world(order);
    if (withSender) (w.deps as DeliveryDeps).sendUpgradeEmail = vi.fn(async () => undefined);
    return w;
  }

  it('sends the upgrade email, not the ordinary passes email', async () => {
    const w = upgradeWorld(upgradeOrder);
    expect((await deliverOrderEmail('order_1', w.deps)).status).toBe('SENT');
    expect(w.deps.sendUpgradeEmail).toHaveBeenCalledTimes(1);
    expect(w.deps.sendTicketEmail).not.toHaveBeenCalled();
  });

  it('FAILS rather than silently reporting success when no sender is configured', async () => {
    // The bug this guards: with no branch for the type, an upgrade order sailed through to the
    // success path and was recorded as SENT having sent nothing. The buyer paid and heard
    // nothing, and the retry logic believed its work was done.
    const w = upgradeWorld(upgradeOrder, false);
    const result = await deliverOrderEmail('order_1', w.deps);
    expect(result.status).toBe('FAILED');
    expect(w.o.email_status).toBe('FAILED');
    expect(w.o.email_status).not.toBe('SENT');
  });

  it('sends the new pass on WhatsApp through the same approved template', async () => {
    // The buyer asked for this booking's passes on WhatsApp when they bought them, and an
    // upgrade reissues one of those passes. It goes out the same way, on the SAME Meta-approved
    // template: its parameters are only name, event, date, venue, link and booking reference, so
    // there is nothing in it to change and nothing in it that mentions the upgrade. The
    // congratulations wording is the email's job, where no approval is needed.
    const w = upgradeWorld({ ...upgradeOrder, whatsapp_opt_in: true, whatsapp_to: '919999999999' });
    (w.deps as DeliveryDeps).sendTicketWhatsApp = vi.fn(async () => ({ status: 'SENT' as const, messageId: 'wamid.up' }));
    await deliverOrderEmail('order_1', w.deps);
    expect(w.deps.sendTicketWhatsApp).toHaveBeenCalledTimes(1);
    expect(w.o.whatsapp_status).toBe('SENT');
    expect(w.o.whatsapp_message_id).toBe('wamid.up');
  });

  it('sends the upgrade email BEFORE the WhatsApp', async () => {
    // Order matters: WhatsApp is best-effort and runs only after the email is recorded, so a
    // Meta outage can never cost the buyer the email that proves the upgrade happened.
    const seen: string[] = [];
    const w = upgradeWorld({ ...upgradeOrder, whatsapp_opt_in: true, whatsapp_to: '919999999999' });
    (w.deps.sendUpgradeEmail as ReturnType<typeof vi.fn>).mockImplementation(async () => void seen.push('email'));
    (w.deps as DeliveryDeps).sendTicketWhatsApp = vi.fn(async () => { seen.push('whatsapp'); return { status: 'SENT' as const }; });
    await deliverOrderEmail('order_1', w.deps);
    expect(seen).toEqual(['email', 'whatsapp']);
  });

  it('does not WhatsApp an upgrade when that booking never opted in', async () => {
    const w = upgradeWorld({ ...upgradeOrder, whatsapp_opt_in: false, whatsapp_to: null });
    (w.deps as DeliveryDeps).sendTicketWhatsApp = vi.fn(async () => ({ status: 'SENT' as const }));
    await deliverOrderEmail('order_1', w.deps);
    expect(w.deps.sendTicketWhatsApp).not.toHaveBeenCalled();
  });

  it('sends the upgrade WhatsApp once, even when the email is resent', async () => {
    const w = upgradeWorld({ ...upgradeOrder, whatsapp_opt_in: true, whatsapp_to: '919999999999' });
    (w.deps as DeliveryDeps).sendTicketWhatsApp = vi.fn(async () => ({ status: 'SENT' as const }));
    await deliverOrderEmail('order_1', w.deps);
    await deliverOrderEmail('order_1', w.deps, { force: true });
    expect(w.deps.sendTicketWhatsApp).toHaveBeenCalledTimes(1);
  });

  it('a WhatsApp failure never fails the upgrade itself', async () => {
    const w = upgradeWorld({ ...upgradeOrder, whatsapp_opt_in: true, whatsapp_to: '919999999999' });
    (w.deps as DeliveryDeps).sendTicketWhatsApp = vi.fn(async () => { throw new Error('Meta 500'); });
    expect((await deliverOrderEmail('order_1', w.deps)).status).toBe('SENT');
    expect(w.o.email_status).toBe('SENT');
  });

  it('still refuses WhatsApp for a membership or a mart order', async () => {
    // The template is the PASSES template. Only passes, and upgraded passes, may use it.
    for (const payment_type of ['LIFETIME', 'MART'] as const) {
      const w = world({ ...fulfilled, payment_type, booking_id: null, whatsapp_opt_in: true, whatsapp_to: '919999999999' });
      (w.deps as DeliveryDeps).sendTicketWhatsApp = vi.fn(async () => ({ status: 'SENT' as const }));
      await deliverOrderEmail('order_1', w.deps);
      expect(w.deps.sendTicketWhatsApp).not.toHaveBeenCalled();
    }
  });

  it('still sends passes on WhatsApp for an ordinary ticket order', async () => {
    const w = world({ ...fulfilled, whatsapp_opt_in: true, whatsapp_to: '919999999999' });
    (w.deps as DeliveryDeps).sendTicketWhatsApp = vi.fn(async () => ({ status: 'SENT' as const }));
    await deliverOrderEmail('order_1', w.deps);
    expect(w.deps.sendTicketWhatsApp).toHaveBeenCalledTimes(1);
  });

  it('retries a failed upgrade email like any other', async () => {
    const w = upgradeWorld(upgradeOrder);
    (w.deps.sendUpgradeEmail as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('Resend 500'));
    expect((await deliverOrderEmail('order_1', w.deps)).status).toBe('FAILED');
    expect((await deliverOrderEmail('order_1', w.deps)).status).toBe('SENT');
  });

  it('refuses a payment type it has no email for, rather than claiming it sent one', async () => {
    const w = world({ ...fulfilled, payment_type: 'SOMETHING_NEW' as PaymentOrder['payment_type'] });
    expect((await deliverOrderEmail('order_1', w.deps)).status).toBe('FAILED');
  });
});
