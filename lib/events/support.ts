// How to reach a human about a ticket.
//
// One definition, because the same number has to appear on the booking page, on the printed
// pass and in the PDF receipt — and a pass that is already in somebody's inbox cannot be
// corrected. A number that is right on the website and stale on the ticket is worse than no
// number at all: it is the ticket people have in their hand at the gate.

/** Digits only, international, for tel: and wa.me links. */
export const SUPPORT_PHONE_E164 = '919175981863';

/** How it is printed, in the grouping Indian numbers are normally read in. */
export const SUPPORT_PHONE = '+91 91759 81863';

export const SUPPORT_EMAIL = 'hello@punerimallus.com';

/**
 * The registered address, written once.
 *
 * Kept here with the phone and the email for the reason this file exists: an address that is
 * right on the contact page and stale on an invoice is worse than one that is simply missing.
 * Stored as lines rather than a blob so it can be laid out properly on a card and still joined
 * back into a single string wherever one line is all there is room for.
 */
export const SUPPORT_ADDRESS_LINES = [
  'RH No A9, Golden Orchid Hsg Society',
  'Plot No 136, Chikhali Sector No 11',
  'Moshi High Street Link Rd',
  'Pune, Maharashtra 411019',
] as const;

export const SUPPORT_ADDRESS = SUPPORT_ADDRESS_LINES.join(', ');

/** Opens the address in whatever map app the visitor has. */
export const SUPPORT_MAP_HREF = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(SUPPORT_ADDRESS)}`;

export const SUPPORT_TEL_HREF = `tel:+${SUPPORT_PHONE_E164}`;
export const SUPPORT_WHATSAPP_HREF = `https://wa.me/${SUPPORT_PHONE_E164}`;

/**
 * VIP and bulk passes are not sold through the box office: they are arranged by hand, because
 * they usually come with seating, timing or invoicing that a checkout cannot ask about. Said
 * plainly on the pass list so nobody concludes we have none.
 *
 * Upgrades sit on the same line for the same reason. Moving a pass up a category is a real
 * supported thing — the seat is swapped, the old QR stops working and a new one is issued — but
 * the buyer cannot start it themselves yet, so the way to ask is to ring. Saying so here stops
 * somebody who already holds a REGULAR concluding they have to buy a second pass outright.
 */
export const VIP_ENQUIRY = {
  title: 'Looking for VIP or bulk passes?',
  body: `Those are arranged personally. Call or WhatsApp ${SUPPORT_PHONE} and we will sort it out.`,
  upgrade:
    'Want to upgrade a pass you already have? Call or WhatsApp the same number — you pay only '
    + 'the difference and we send you a fresh pass.',
} as const;

/** Shown on the terms screen, where someone stuck has not yet reached anything else. */
export const HELP_NOTE = {
  title: 'Something not working?',
  body: 'Tell us on the contact page and we will come back to you.',
} as const;

/** The single line the PDF prints in its footer. Kept short: it has to fit one line on A4. */
export const PDF_SUPPORT_LINE = `Questions?  ${SUPPORT_PHONE}   |   ${SUPPORT_EMAIL}   |   punerimallus.com`;
