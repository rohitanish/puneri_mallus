import { NextResponse } from 'next/server';
import { checkAdminAccess } from '@/lib/admin';
import { supabaseAdmin } from '@/lib/payments/server';
import { MAX_UPGRADE_ADJUSTMENT, upgradeQuote, upgradeTargets, type UpgradeCategory, type UpgradeRule } from '@/lib/payments/upgrade';

export const dynamic = 'force-dynamic';

/**
 * Pricing for upgrade paths.
 *
 *   GET    ?eventId=            every possible path, with what it currently costs
 *   POST   { eventId, fromCategoryId, toCategoryId, adjustment, active }   set one path
 *   DELETE ?eventId=&from=&to=  back to the plain price difference
 *
 * The base price of an upgrade is ALWAYS the difference between the two categories. A rule row
 * only holds the organiser's tweak on top, so an event with no rows at all still upgrades
 * correctly and only the paths somebody deliberately priced need storing. Deleting a rule is
 * therefore a reset, not a removal of the path.
 */

// Shared with the per-upgrade surcharge, so a standing rule and a one-off cannot disagree
// about what counts as an absurd figure.
const MAX_ADJUSTMENT = MAX_UPGRADE_ADJUSTMENT;

async function categoriesFor(eventId: string): Promise<UpgradeCategory[]> {
  const { data, error } = await supabaseAdmin()
    .from('event_ticket_categories')
    .select('id, name, prefix, price, capacity, sold, released, active, comp_only')
    .eq('event_id', eventId)
    .order('price', { ascending: true });
  if (error) throw new Error(error.message);
  return (data || []) as UpgradeCategory[];
}

async function rulesFor(eventId: string): Promise<UpgradeRule[]> {
  const { data, error } = await supabaseAdmin()
    .from('ticket_upgrade_rules')
    .select('from_category_id, to_category_id, adjustment, active')
    .eq('event_id', eventId);
  if (error) throw new Error(error.message);
  return ((data || []) as Record<string, unknown>[]).map((r) => ({
    fromCategoryId: String(r.from_category_id),
    toCategoryId: String(r.to_category_id),
    adjustment: Number(r.adjustment) || 0,
    active: r.active !== false,
  }));
}

// ============================================================================================
export async function GET(req: Request) {
  const { isAdmin, user } = await checkAdminAccess();
  if (!user) return NextResponse.json({ error: 'Please log in.' }, { status: 401 });
  if (!isAdmin) return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });

  const eventId = new URL(req.url).searchParams.get('eventId');
  if (!eventId) return NextResponse.json({ error: 'eventId is required' }, { status: 400 });

  try {
    const [categories, rules] = await Promise.all([categoriesFor(eventId), rulesFor(eventId)]);

    // Every upgrade that is possible at all, priced as it stands. Built from upgradeTargets so
    // the admin screen and the buyer's page can never disagree about what a path costs.
    const paths = categories.flatMap((from) =>
      upgradeTargets(from, categories, rules).map((t) => {
        const rule = rules.find(
          (r) => r.fromCategoryId === String(from.id) && r.toCategoryId === String(t.category.id),
        );
        return {
          from: { id: from.id, name: from.name, price: from.price },
          to: { id: t.category.id, name: t.category.name, price: t.category.price },
          difference: t.quote.difference,
          adjustment: rule?.adjustment ?? 0,
          configured: !!rule,
          active: rule?.active !== false,
          quote: t.quote,
          seatsLeft: t.seatsLeft,
          available: t.available,
          stop: t.stop,
        };
      }),
    );

    return NextResponse.json({ categories, paths });
  } catch (e) {
    console.error('UPGRADE_RULES_GET:', e);
    return NextResponse.json({ error: 'Could not load upgrade pricing.' }, { status: 500 });
  }
}

// ============================================================================================
export async function POST(req: Request) {
  const { isAdmin, user } = await checkAdminAccess();
  if (!user) return NextResponse.json({ error: 'Please log in.' }, { status: 401 });
  if (!isAdmin) return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });

  const body = await req.json().catch(() => ({}));
  const { eventId, fromCategoryId, toCategoryId } = body as Record<string, unknown>;
  if (typeof eventId !== 'string' || typeof fromCategoryId !== 'string' || typeof toCategoryId !== 'string') {
    return NextResponse.json({ error: 'eventId, fromCategoryId and toCategoryId are required' }, { status: 400 });
  }
  if (fromCategoryId === toCategoryId) {
    return NextResponse.json({ error: 'A pass cannot be upgraded to the category it is already in.' }, { status: 400 });
  }

  const adjustment = Number(body.adjustment);
  if (!Number.isFinite(adjustment) || Math.abs(adjustment) > MAX_ADJUSTMENT) {
    return NextResponse.json({ error: `Adjustment must be a number between -${MAX_ADJUSTMENT} and ${MAX_ADJUSTMENT}.` }, { status: 400 });
  }
  const active = body.active !== false;

  try {
    const categories = await categoriesFor(eventId);
    const from = categories.find((c) => String(c.id) === fromCategoryId);
    const to = categories.find((c) => String(c.id) === toCategoryId);
    if (!from || !to) return NextResponse.json({ error: 'Those categories are not part of this event.' }, { status: 404 });

    // The hierarchy is the price order, so a rule that is not an upgrade cannot be saved — it
    // would sit in the table looking configured and never do anything.
    if (!(Number(to.price) > Number(from.price))) {
      return NextResponse.json(
        { error: `${to.name} is not above ${from.name} in price, so it is not an upgrade.` },
        { status: 400 },
      );
    }

    const quote = upgradeQuote(from, to, adjustment);

    const { error } = await supabaseAdmin()
      .from('ticket_upgrade_rules')
      .upsert(
        {
          event_id: eventId,
          from_category_id: fromCategoryId,
          to_category_id: toCategoryId,
          adjustment,
          active,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'from_category_id,to_category_id' },
      );
    if (error) throw new Error(error.message);

    return NextResponse.json({
      success: true,
      quote,
      note: quote.free
        ? `${from.name} to ${to.name} is now FREE — buyers will not be charged anything to upgrade.`
        : `${from.name} to ${to.name} now costs ₹${quote.total.toFixed(2)} (₹${quote.base} + ₹${quote.fee.toFixed(2)} fee).`,
    });
  } catch (e) {
    console.error('UPGRADE_RULES_POST:', e);
    return NextResponse.json({ error: 'Could not save that upgrade price.' }, { status: 500 });
  }
}

// ============================================================================================
export async function DELETE(req: Request) {
  const { isAdmin, user } = await checkAdminAccess();
  if (!user) return NextResponse.json({ error: 'Please log in.' }, { status: 401 });
  if (!isAdmin) return NextResponse.json({ error: 'Admin access required.' }, { status: 403 });

  const q = new URL(req.url).searchParams;
  const eventId = q.get('eventId');
  const from = q.get('from');
  const to = q.get('to');
  if (!eventId || !from || !to) {
    return NextResponse.json({ error: 'eventId, from and to are required' }, { status: 400 });
  }

  try {
    const { error } = await supabaseAdmin()
      .from('ticket_upgrade_rules')
      .delete()
      .eq('event_id', eventId)
      .eq('from_category_id', from)
      .eq('to_category_id', to);
    if (error) throw new Error(error.message);
    // Removing the row does not close the path: it goes back to the plain price difference.
    return NextResponse.json({ success: true, note: 'Back to the plain price difference.' });
  } catch (e) {
    console.error('UPGRADE_RULES_DELETE:', e);
    return NextResponse.json({ error: 'Could not reset that upgrade price.' }, { status: 500 });
  }
}
