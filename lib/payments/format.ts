// Pure formatting helpers shared by the ticket PDF, the ticket page and the checkout page,
// so a date, an amount or a QR link looks and behaves the same everywhere. No server-only imports.

import { GATEWAY_FEE_RATE, grossUpToPaise } from './pricing';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * Event dates are stored as text such as "OCT 18, 2026". Returns a readable "Sun, 18 Oct 2026",
 * or the original text when it can't be understood (never throws, never shows "Invalid Date").
 */
export function formatEventDate(date?: string | null): string {
  const raw = (date || '').trim();
  if (!raw) return 'To be announced';
  const m = raw.match(/^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/);
  const monthIdx = m ? MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()) : -1;
  if (!m || monthIdx === -1) return raw;
  const d = new Date(Date.UTC(Number(m[3]), monthIdx, Number(m[2])));
  if (Number.isNaN(d.getTime()) || d.getUTCDate() !== Number(m[2])) return raw;
  // Built by hand (not toLocaleDateString) so the output is identical on every server's ICU data.
  return `${WEEKDAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTH_LABELS[monthIdx]} ${d.getUTCFullYear()}`;
}

export function formatEventTime(time?: string | null): string {
  const raw = (time || '').trim();
  return raw || 'To be announced';
}

/** Amount in rupees with two decimals and Indian digit grouping, e.g. "Rs. 1,234.50". */
export function formatRupees(amount: number): string {
  const n = Number.isFinite(amount) ? amount : 0;
  return `Rs. ${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * A rupee figure to sit next to a ₹ sign on screen.
 *
 * Whole amounts stay whole (₹400, ₹1,500) because trailing zeroes are noise on a price list;
 * anything fractional gets both decimals, so a group pass reads "₹0.40 each" rather than the
 * half-finished-looking "₹0.4".
 */
export function formatAmount(amount: number): string {
  const n = Number.isFinite(amount) ? amount : 0;
  return n.toLocaleString('en-IN', {
    minimumFractionDigits: Number.isInteger(n) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

/** "1 Oct 2026, 9:41 pm" in Indian time, whatever timezone the server runs in. */
export function formatIst(value: Date | string | number): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Asia/Kolkata' });
}

/**
 * The link encoded in every pass QR code, read by the gate scanner at /gate.
 *
 * `signature` is an HMAC the server adds (see ticket-signature.ts) so a hand-made QR is
 * refused at the gate; it is optional here only because passes printed before signing existed
 * still have to scan. This function stays free of the secret itself so it can run in the
 * browser — the signature is handed to it, never computed here.
 */
export function buildScanUrl(baseUrl: string, bookingId: string, ticketNumber: string, signature?: string | null): string {
  const base = baseUrl.replace(/\/+$/, '');
  const sig = signature ? `&sig=${encodeURIComponent(signature)}` : '';
  return `${base}/gate?bid=${encodeURIComponent(bookingId)}&tno=${encodeURIComponent(ticketNumber)}${sig}`;
}

export interface ReceiptLine {
  name: string;
  qty: number;
  unitPrice: number;
  amount: number;
}

export interface Receipt {
  lines: ReceiptLine[];
  subtotal: number;      // rupees, after member rate, before points and fee
  pointsApplied: number; // rupees
  base: number;          // subtotal - points
  /**
   * Rupees off, when the buyer paid less than the passes list for.
   *
   * An upgraded pass is listed at what its category is worth, but the buyer reached it by
   * paying for a cheaper one and then topping up — and that top-up can be discounted, or
   * waived entirely by an organiser's rule, or the original pass can have been bought at the
   * member rate. Without a line for the difference the receipt simply ended with a total lower
   * than its own subtotal and nothing in between to explain it.
   *
   * Zero on every ordinary booking, where the total is exactly the grossed-up subtotal.
   */
  adjustment: number;
  /**
   * Rupees the box office added on top of what the passes list for.
   *
   * Today that is an upgrade surcharge: a handling charge, a reprint, something agreed at the
   * counter. It has to have a line of its own because the alternative is the fee line
   * swallowing it — a 500 rupee charge printing as a 560 rupee "gateway fee" on a document the
   * buyer keeps, which is both wrong and the sort of thing that gets screenshotted.
   *
   * Zero on every ordinary booking.
   */
  extraCharge: number;
  fee: number;           // gateway fee in rupees
  total: number;         // what the buyer paid, in rupees
}

/**
 * Builds the receipt from the passes. When the real amount charged is known (paise from the order)
 * it is used as the total, so the receipt always matches the Razorpay charge to the paisa.
 * Otherwise the total is derived with the same formula the checkout uses.
 */
export function buildReceipt(
  tickets: { categoryName: string; unitPrice: number; free?: boolean; couponCode?: string }[],
  pointsApplied: number,
  totalPaidPaise?: number | null,
  extraCharge = 0,
): Receipt {
  const byName = new Map<string, ReceiptLine>();
  for (const t of tickets) {
    // A coupon's free pass sits in the same category as the paid ones at the same price of
    // nothing, so without the code in the key two different gifts would merge into one line.
    // Saying which code paid for it is also the only place the buyer sees their discount land
    // on a specific seat.
    const free = t.free === true;
    const name = free ? `${t.categoryName} (free${t.couponCode ? ` - ${t.couponCode}` : ''})` : t.categoryName;
    const key = `${name}|${t.unitPrice}|${free ? 'F' : 'P'}`;
    const line = byName.get(key) || { name, qty: 0, unitPrice: t.unitPrice, amount: 0 };
    line.qty += 1;
    line.amount = Math.round((line.amount + t.unitPrice) * 100) / 100;
    byName.set(key, line);
  }
  const lines = [...byName.values()];
  const subtotal = Math.round(lines.reduce((s, l) => s + l.amount, 0) * 100) / 100;
  const points = Math.min(Math.max(0, pointsApplied || 0), subtotal);
  const base = Math.round((subtotal - points) * 100) / 100;
  const paise = totalPaidPaise && totalPaidPaise > 0 ? totalPaidPaise : grossUpToPaise(base);
  const total = paise / 100;

  // Anything the box office added on top, taken out before the fee is worked out. Capped at
  // the excess over the subtotal so it can never drive the fee negative, and zero whenever the
  // buyer paid less than list — there the surcharge has already been absorbed into a smaller
  // discount below, and the fee there is exact.
  const extra = Number.isFinite(extraCharge) && extraCharge > 0
    ? Math.min(Math.round(extraCharge * 100) / 100, Math.max(0, Math.round((total - base) * 100) / 100))
    : 0;

  // Normally the charge is the subtotal grossed up, so the whole difference is the gateway's
  // cut. Left exactly as it was, to the paisa, for every receipt that has ever been issued —
  // extra is zero unless somebody deliberately added a charge.
  if (total >= base) {
    const fee = Math.max(0, Math.round((total - base - extra) * 100) / 100);
    return { lines, subtotal, pointsApplied: points, base, adjustment: 0, extraCharge: extra, fee, total };
  }

  // Paid LESS than the passes list for. Undo the gross-up at the rate checkout applied it to
  // find what actually reached us, and the shortfall against the subtotal is the discount.
  // Splitting it this way keeps the fee honest too, rather than clamping it to zero and
  // leaving the receipt unable to add up at all.
  const net = Math.round(total * (1 - GATEWAY_FEE_RATE) * 100) / 100;
  return {
    lines,
    subtotal,
    pointsApplied: points,
    base,
    adjustment: Math.max(0, Math.round((base - net) * 100) / 100),
    extraCharge: 0,
    fee: Math.max(0, Math.round((total - net) * 100) / 100),
    total,
  };
}

/** jsPDF's built-in fonts only cover Latin-1 and a few punctuation marks; drop anything else instead of printing garbage. */
export function pdfSafe(text: string): string {
  return (text || '').replace(/[^ -~ -ÿ–—‘’“”•…]/g, '').replace(/\s+/g, ' ').trim();
}
