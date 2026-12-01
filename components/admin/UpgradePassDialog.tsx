"use client";
import { useEffect, useState } from 'react';
import { ArrowRight, Loader2, Lock, TrendingUp, X } from 'lucide-react';
import { useAlert } from '@/context/AlertContext';
import TribeConfirm from '@/components/TribeConfirm';
import { cleanSurcharge, upgradeQuote } from '@/lib/payments/upgrade';
import { orderRef, waitForOrder } from '@/lib/payments/client';

/**
 * Moving one pass up to a better category, from the box office.
 *
 * The buyer pays the difference through Razorpay like any other sale — at a counter that means
 * the checkout opens here and they pay on this screen (card, or the UPI QR). Nothing about
 * their existing pass changes until the money actually arrives: if they walk away mid-payment
 * they simply have not upgraded, and the pass in their hand still works.
 */

interface Quote {
  difference: number;
  adjustment: number;
  base: number;
  fee: number;
  total: number;
  amountPaise: number;
  free: boolean;
}

interface Target {
  categoryId: string;
  name: string;
  price: number;
  seatsLeft: number | null;
  available: boolean;
  reason: string | null;
  quote: Quote;
}

interface Options {
  pass: { ticketNumber: string; categoryName: string; status: string };
  from: { id: string; name: string; price: number } | null;
  upgradable: boolean;
  reason: string | null;
  targets: Target[];
}

export default function UpgradePassDialog({
  booking,
  ticketNumber,
  onClose,
  onUpgraded,
}: {
  booking: { id: string; email?: string | null; full_name?: string | null };
  ticketNumber: string;
  onClose: () => void;
  onUpgraded: () => void;
}) {
  const { showAlert } = useAlert();
  const [options, setOptions] = useState<Options | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  // The target awaiting a yes. Held rather than acted on immediately so the confirmation can
  // itemise the money: at a counter the figure is read back to the guest before it is taken.
  const [pending, setPending] = useState<Target | null>(null);
  // Held as typed, not as a number: an operator clearing the box should see it empty rather
  // than a zero they have to delete before they can type.
  const [extra, setExtra] = useState('');

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch(
          `/api/tickets/upgrade?bookingId=${encodeURIComponent(booking.id)}&ticketNumber=${encodeURIComponent(ticketNumber)}`,
        );
        const data = await res.json().catch(() => ({}));
        if (!alive) return;
        if (!res.ok) {
          showAlert(data.error || 'Could not load upgrade options.', 'error');
          onClose();
          return;
        }
        setOptions(data);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booking.id, ticketNumber]);

  // The same sum the server will do, run again here purely so the figure on screen moves as
  // the operator types. What Razorpay is actually asked for is whatever comes back from the
  // POST below — this preview never decides a price.
  const quote = pending && options?.from
    ? upgradeQuote({ price: options.from.price }, { price: pending.price }, pending.quote.adjustment, cleanSurcharge(extra))
    : null;

  const run = async (target: Target, surcharge: number) => {
    setBusy(target.categoryId);
    try {
      const res = await fetch('/api/tickets/upgrade', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bookingId: booking.id,
          ticketNumber,
          toCategoryId: target.categoryId,
          ...(surcharge > 0 ? { surcharge } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        showAlert(data.error || 'Could not start the upgrade.', 'error');
        return;
      }

      // A path the organiser priced at zero needs no gateway: the server has already done it.
      if (data.free && data.upgraded) {
        showAlert(`Upgraded to ${data.upgrade?.to?.ticketNumber || target.name}.`, 'success');
        onUpgraded();
        onClose();
        return;
      }

      const rzp = new (window as unknown as { Razorpay: new (o: unknown) => { open: () => void; on: (e: string, f: (r: unknown) => void) => void } }).Razorpay({
        key: process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID,
        amount: data.amount,
        currency: 'INR',
        order_id: data.id,
        name: 'PUNERI MALLUS',
        description: `Upgrade ${ticketNumber} to ${target.name}`,
        theme: { color: '#FF0000' },
        prefill: { email: booking.email || undefined },
        handler: async (response: { razorpay_order_id: string; razorpay_payment_id: string; razorpay_signature: string }) => {
          let verified = false;
          try {
            const verify = await fetch('/api/razorpay/verify', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(response),
            });
            verified = (await verify.json().catch(() => ({}))).success === true;
          } catch {
            // Treated the same as a refusal: settle it against the server below.
          }

          if (verified) {
            showAlert(`Upgraded to ${target.name}. The new pass is on its way to them.`, 'success');
            onUpgraded();
            onClose();
            return;
          }

          // Verify did not confirm it, so ASK until the server settles the order.
          //
          // This used to say "the upgrade is being finalised" and stop there, which was a guess
          // dressed as reassurance: nothing else was coming. The webhook and the reconcile sweep
          // both run on the deployed site, so during local testing there is no backstop at all,
          // and a captured payment simply sat at CREATED — money taken, pass unchanged, and the
          // retry guard refusing every further attempt because the order never moved. Polling is
          // what every other checkout in this app already does; this one just never did it.
          showAlert('Payment received. Confirming the upgrade...', 'success');
          const settled = await waitForOrder(response.razorpay_order_id);
          onUpgraded();
          onClose();

          if (settled.status === 'FULFILLED') {
            showAlert(`Upgraded to ${target.name}. The new pass is on its way to them.`, 'success');
          } else if (settled.status === 'REFUND_INITIATED' || settled.status === 'REFUNDED') {
            showAlert(
              `The payment went through but the upgrade could not be completed, so it has been refunded in full. Their existing pass is unchanged. Ref: ${orderRef(response.razorpay_order_id)}`,
              'error',
            );
          } else {
            showAlert(
              `Payment taken but the upgrade has not completed (${settled.reason || settled.status}). Their existing pass still works. Ref: ${orderRef(response.razorpay_order_id)}`,
              'error',
            );
          }
        },
        modal: {
          ondismiss: () => {
            setBusy(null);
            // Deliberately NOT releasing the held seat here. The guest may have paid in a UPI
            // app with the window already shut; the fifteen-minute hold and the reconcile sweep
            // settle it correctly either way, and their original pass is untouched regardless.
            showAlert('Upgrade cancelled. Their existing pass is unchanged.', 'info');
          },
        },
      });
      rzp.on('payment.failed', () => {
        showAlert('Payment failed. Their existing pass is unchanged — you can try again.', 'error');
      });
      rzp.open();
    } catch {
      showAlert('Could not start the upgrade.', 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/80 backdrop-blur-sm p-4" onClick={onClose}>
      <div
        className="w-full max-w-lg rounded-2xl border border-white/10 bg-[#0a0a0a] shadow-2xl max-h-[85vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between p-5 border-b border-white/5">
          <div>
            <h3 className="text-sm font-bold uppercase tracking-widest text-zinc-200 flex items-center gap-2">
              <TrendingUp size={14} className="text-brandRed" /> Upgrade Pass
            </h3>
            <p className="mt-1 font-mono text-[11px] tracking-widest text-zinc-500">
              {ticketNumber}{options?.pass?.categoryName ? ` · ${options.pass.categoryName}` : ''}
            </p>
          </div>
          <button onClick={onClose} className="text-zinc-500 hover:text-zinc-200 transition-colors"><X size={18} /></button>
        </div>

        {loading ? (
          <div className="flex items-center justify-center gap-3 p-10 text-zinc-500">
            <Loader2 size={16} className="animate-spin" />
            <span className="text-[11px] uppercase tracking-widest">Loading options</span>
          </div>
        ) : !options ? null : !options.upgradable ? (
          <div className="p-6">
            <p className="text-sm text-amber-400/90">{options.reason || 'This pass cannot be upgraded.'}</p>
          </div>
        ) : options.targets.length === 0 ? (
          <div className="p-6">
            <p className="text-sm text-zinc-400">
              There is nothing above {options.from?.name || 'this category'} to upgrade to.
            </p>
          </div>
        ) : (
          <div className="p-4 space-y-2">
            {options.targets.map((t) => (
              <button
                key={t.categoryId}
                disabled={!t.available || busy !== null}
                onClick={() => { setExtra(''); setPending(t); }}
                className={`w-full text-left rounded-xl border p-4 transition-colors ${
                  t.available
                    ? 'border-white/10 hover:border-brandRed/50 hover:bg-brandRed/5'
                    : 'border-white/5 opacity-50 cursor-not-allowed'
                }`}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 text-[11px] uppercase tracking-widest text-zinc-500">
                      <span>{options.from?.name}</span>
                      <ArrowRight size={11} />
                      <span className="text-zinc-200 font-bold">{t.name}</span>
                    </div>
                    <p className="mt-1.5 text-[11px] text-zinc-500">
                      {t.available
                        ? <>Difference ₹{t.quote.difference}{t.quote.adjustment !== 0 && <> {t.quote.adjustment > 0 ? '+' : '−'} ₹{Math.abs(t.quote.adjustment)} adjustment</>} + ₹{t.quote.fee.toFixed(2)} fee</>
                        : <span className="text-amber-500/80">{t.reason}</span>}
                    </p>
                    {t.available && t.seatsLeft !== null && (
                      <p className="mt-0.5 text-[10px] text-zinc-600">{t.seatsLeft} {t.name} seats left</p>
                    )}
                  </div>
                  <div className="shrink-0 text-right">
                    {busy === t.categoryId ? (
                      <Loader2 size={16} className="animate-spin text-brandRed" />
                    ) : !t.available ? (
                      <Lock size={14} className="text-zinc-700" />
                    ) : (
                      <p className="font-mono text-base font-bold text-zinc-100">
                        {t.quote.free ? 'FREE' : `₹${t.quote.total.toFixed(2)}`}
                      </p>
                    )}
                  </div>
                </div>
              </button>
            ))}
            <p className="pt-2 text-[10px] leading-relaxed text-zinc-600">
              The guest pays here and the new pass goes out automatically — by email, and on
              WhatsApp too if they chose that when they bought. Their current pass keeps working
              until the payment goes through; if anything fails, nothing changes.
            </p>
          </div>
        )}
      </div>
    </div>

    {/* Taking money needs a yes, and it needs the figure read back first. Our own box rather
        than confirm(), which renders as "localhost:3000 says" in front of a paying guest and
        cannot show a breakdown. A sibling of the dialog, not a child, so dismissing it does
        not fall through and shut the dialog behind it. */}
    <TribeConfirm
      isOpen={!!pending}
      tone="action"
      icon={<TrendingUp size={32} />}
      title={quote?.free ? 'Upgrade at no charge' : 'Take payment'}
      loading={busy !== null}
      confirmLabel={quote?.free ? 'Upgrade for free' : `Take ₹${quote?.total.toFixed(2)}`}
      loadingLabel="Opening payment..."
      cancelLabel="Leave their pass as it is"
      onCancel={() => setPending(null)}
      onConfirm={() => { const t = pending; const s = cleanSurcharge(extra); setPending(null); if (t) run(t, s); }}
    >
      {pending && quote && (
        <div className="space-y-4 pt-1">
          <p className="text-sm font-bold leading-relaxed text-zinc-400">
            <span className="font-mono text-zinc-100">{ticketNumber}</span> moves from{' '}
            <span className="text-zinc-300">{options?.from?.name}</span> to{' '}
            <span className="text-sky-400">{pending.name}</span>, for{' '}
            <span className="text-zinc-300">{booking.full_name || booking.email || 'this guest'}</span>.
          </p>

          {/* Itemised, because the guest is standing there and will ask what the number is
              made of — and because an organiser's adjustment is invisible otherwise. */}
          <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4 text-[11px] font-bold uppercase tracking-widest">
            <div className="flex justify-between py-1 text-zinc-500">
              <span>Difference</span>
              <span className="font-mono text-zinc-300">₹{quote.difference.toFixed(2)}</span>
            </div>
            {quote.adjustment !== 0 && (
              <div className="flex justify-between py-1 text-zinc-500">
                <span>{quote.adjustment > 0 ? 'Rule' : 'Rule discount'}</span>
                <span className={`font-mono ${quote.adjustment > 0 ? 'text-amber-400' : 'text-green-400'}`}>
                  {quote.adjustment > 0 ? '+' : '−'} ₹{Math.abs(quote.adjustment).toFixed(2)}
                </span>
              </div>
            )}
            {quote.surcharge > 0 && (
              <div className="flex justify-between py-1 text-zinc-500">
                <span>Extra charge</span>
                <span className="font-mono text-amber-400">+ ₹{quote.surcharge.toFixed(2)}</span>
              </div>
            )}
            <div className="flex justify-between py-1 text-zinc-500">
              <span>Gateway fee</span>
              <span className="font-mono text-zinc-300">₹{quote.fee.toFixed(2)}</span>
            </div>
            <div className="mt-2 flex justify-between border-t border-white/10 pt-2.5 text-zinc-200">
              <span>They pay now</span>
              <span className="font-mono text-base text-white">
                {quote.free ? 'FREE' : `₹${quote.total.toFixed(2)}`}
              </span>
            </div>
          </div>

          {/* The one-off. Anything standing — a surcharge on every REGULAR to PREMIUM, say —
              belongs in the event's upgrade rule instead, where it is recorded as policy and
              applies without anyone having to remember it. This is for the case in front of
              you: a reprint, a handling charge, a seat somebody haggled over. It is stored
              with the upgrade and signed with the name of whoever is logged in. */}
          <label className="block">
            <span className="mb-1.5 block text-[10px] font-black uppercase tracking-widest text-zinc-500">
              Extra charge (optional)
            </span>
            <div className="flex items-center gap-2 rounded-xl border border-white/10 bg-black/40 px-3 focus-within:border-sky-500/50">
              <span className="font-mono text-sm text-zinc-500">₹</span>
              <input
                type="number"
                min="0"
                step="1"
                inputMode="decimal"
                value={extra}
                onChange={(e) => setExtra(e.target.value)}
                placeholder="0"
                className="w-full bg-transparent py-3 font-mono text-sm text-zinc-100 outline-none placeholder:text-zinc-700"
              />
            </div>
            <span className="mt-1.5 block text-[10px] font-bold leading-relaxed text-zinc-600">
              Added to this upgrade only. Leave blank for the normal price.
            </span>
          </label>

          <p className="text-[11px] font-bold leading-relaxed text-zinc-500">
            {ticketNumber} stops working at the gate and a fresh {pending.name} pass is issued.
            The old seat goes back on sale. Nothing changes unless the payment goes through.
          </p>
        </div>
      )}
    </TribeConfirm>
    </>
  );
}
