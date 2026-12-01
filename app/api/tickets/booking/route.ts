import { NextResponse } from 'next/server';
import clientPromise from '@/lib/mongodb';
import { ObjectId } from 'mongodb';
import { loadOwnedBooking } from '@/lib/payments/booking-access';
import { visiblePasses } from '@/lib/payments/upgrade';

export const dynamic = 'force-dynamic';

// The ticket page's data. Only the booking's owner (or an admin) can read it.
export async function GET(req: Request): Promise<NextResponse> {
  try {
    const bid = new URL(req.url).searchParams.get('bid');
    const result = await loadOwnedBooking(bid);
    if (result.error) return result.error;
    const view = result.view;

    // The passes this page shows are the LIVE ones.
    //
    // A pass that was upgraded away stays on the booking — the gate needs it there to recognise
    // the old QR and say so — but on the buyer's own page it is worse than useless: its QR no
    // longer opens anything, and it carries status REFUNDED, which the page would label
    // "Refunded" when the buyer in fact paid MORE. It is reported separately instead, in words
    // that say what actually happened.
    const { tickets, upgraded } = visiblePasses(view.tickets);

    // Poster image still lives in MongoDB; fall back gracefully if it can't be read.
    let image: string | null = null;
    try {
      const db = (await clientPromise).db('punerimallus');
      const ev = await db.collection('events').findOne({ _id: new ObjectId(view.eventId) }, { projection: { image: 1 } });
      image = (ev?.image as string) || null;
    } catch { /* poster is optional */ }

    return NextResponse.json({
      booking: { ...view, tickets, upgraded },
      image,
      baseUrl: (process.env.NEXT_PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
    });
  } catch (error) {
    console.error('Booking Fetch Error:', error);
    return NextResponse.json({ error: 'Failed to retrieve booking' }, { status: 500 });
  }
}
