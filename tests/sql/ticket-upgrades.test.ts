// The upgrade migration, executed for real against an in-process PostgreSQL.
//
// Tickets are on public sale while this ships, so the claim that matters most is not that the
// new tables work — it is that NOTHING ELSE CHANGED. The migration adds two tables and touches
// no existing one, so a reservation, a confirmation, a void and the seat counters must behave
// exactly as they did before it ran. Most of this file is that proof.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { freshDb, seedCategory, seedUser, type Fixture } from './pg';
import type { Allocation } from '@/lib/payments/types';

const MIGRATIONS = join(import.meta.dirname ?? __dirname, '..', '..', 'supabase', 'migrations');
const sqlFile = (name: string) => readFileSync(join(MIGRATIONS, name), 'utf8');
const UPGRADES = '20261130_ticket_upgrades.sql';

let f: Fixture;

beforeEach(async () => {
  f = await freshDb();
  // The production chain, in the order production applied it.
  await f.db.exec(sqlFile('20261114_coupons.sql'));
  await f.db.exec(sqlFile('20261115_ticket_bundles.sql'));
  await f.db.exec(sqlFile('20261117_bundle_sold_counter.sql'));
  await f.db.exec(sqlFile('20261119_holds_wait_for_the_money.sql'));
});

afterEach(async () => {
  await f.close();
});

const applyUpgrades = () => f.db.exec(sqlFile(UPGRADES));

const items = (rows: { categoryId: string; qty: number }[]) => JSON.stringify(rows);

const reserve = (resId: string, userId: string | null, rows: { categoryId: string; qty: number }[], maxSingle = 7) =>
  f.val<Allocation[]>(`select reserve_order_inventory($1,$2,$3::jsonb,0,900,$4,2,2) as alloc`,
    [resId, userId, items(rows), maxSingle]);

const seatsOf = async (categoryId: string) =>
  (await f.all<{ number: number }>(
    `select number from ticket_numbers where category_id = $1 order by number`, [categoryId])).map((r) => r.number);

const counters = (categoryId: string) =>
  f.one<{ sold: number; released: number }>(
    `select sold, released from event_ticket_categories where id = $1`, [categoryId]);

const seedBooking = (eventId = 'evt_test') =>
  f.val<string>(
    `insert into ticket_bookings (event_id, email, tickets_data) values ($1,$2,'[]'::jsonb) returning id`,
    [eventId, 'buyer@example.com'],
  );

// ==========================================================================================
describe('the migration itself', () => {
  it('applies on top of the whole chain and leaves its marker', async () => {
    await applyUpgrades();
    expect(await f.val<number>(`select count(*) from app_schema_markers where name = 'ticket_upgrades_v1'`)).toBe(1);
  });

  it('can be run twice without complaining', async () => {
    await applyUpgrades();
    await applyUpgrades();
    expect(await f.val<number>(`select count(*) from app_schema_markers where name = 'ticket_upgrades_v1'`)).toBe(1);
  });

  it('creates both tables empty', async () => {
    await applyUpgrades();
    expect(await f.val<number>('select count(*) from ticket_upgrade_rules')).toBe(0);
    expect(await f.val<number>('select count(*) from ticket_upgrades')).toBe(0);
  });

  it('turns row level security on for both, like every other ticketing table', async () => {
    await applyUpgrades();
    const rows = await f.all<{ relname: string; relrowsecurity: boolean }>(
      `select relname, relrowsecurity from pg_class
        where relname in ('ticket_upgrade_rules','ticket_upgrades')`,
    );
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.relrowsecurity).toBe(true);
  });
});

// ==========================================================================================
describe('what it must NOT have changed', () => {
  // Tickets are selling while this ships. Every one of these passed before the migration and
  // has to pass identically after it.

  it('leaves every existing ticketing function exactly as it found it', async () => {
    const before = await f.all<{ nm: string; src: string }>(
      `select proname as nm, md5(prosrc) as src from pg_proc
        where proname in ('reserve_order_inventory','confirm_order_inventory','release_order_inventory',
                          'void_ticket_number','expire_stale_holds','refresh_category_counts')
        order by proname, src`,
    );
    await applyUpgrades();
    const after = await f.all<{ nm: string; src: string }>(
      `select proname as nm, md5(prosrc) as src from pg_proc
        where proname in ('reserve_order_inventory','confirm_order_inventory','release_order_inventory',
                          'void_ticket_number','expire_stale_holds','refresh_category_counts')
        order by proname, src`,
    );
    expect(after).toEqual(before);
    expect(after.length).toBeGreaterThan(0);
  });

  it('leaves the existing tables’ columns untouched', async () => {
    const shape = () => f.all<{ table_name: string; column_name: string; data_type: string }>(
      `select table_name, column_name, data_type from information_schema.columns
        where table_schema = 'public'
          and table_name in ('event_ticket_categories','ticket_numbers','inventory_reservations','ticket_bookings')
        order by table_name, column_name`,
    );
    const before = await shape();
    await applyUpgrades();
    expect(await shape()).toEqual(before);
  });

  it('still reserves, numbers and confirms a normal sale', async () => {
    await applyUpgrades();
    const user = await seedUser(f);
    const cat = await seedCategory(f, { capacity: 10, prefix: 'REG-', price: 100 });

    const alloc = await reserve('res_normal', user, [{ categoryId: cat, qty: 2 }]);
    expect(alloc[0].numbers).toEqual([1, 2]);

    await f.val(`select confirm_order_inventory('res_normal')`);
    expect(await seatsOf(cat)).toEqual([1, 2]);
    expect(await counters(cat)).toMatchObject({ sold: 2 });
  });

  it('still refuses to oversell a category', async () => {
    await applyUpgrades();
    const user = await seedUser(f);
    const cat = await seedCategory(f, { capacity: 2, prefix: 'TINY-' });

    await reserve('res_a', user, [{ categoryId: cat, qty: 2 }]);
    const err = await f.fails(`select reserve_order_inventory('res_b',$1,$2::jsonb,0,900,7,2,2)`,
      [await seedUser(f), items([{ categoryId: cat, qty: 1 }])]);
    expect(err).toMatch(/SOLD_OUT/);
  });

  it('still frees one seat on a void, and puts the number back on sale', async () => {
    await applyUpgrades();
    const user = await seedUser(f);
    const cat = await seedCategory(f, { capacity: 10, prefix: 'REG-' });

    await reserve('res_void', user, [{ categoryId: cat, qty: 2 }]);
    await f.val(`select confirm_order_inventory('res_void')`);

    const freed = await f.val<number>(`select void_ticket_number('res_void', $1, 1)`, [cat]);
    expect(Number(freed)).toBe(1);
    expect(await seatsOf(cat)).toEqual([2]);

    // and the next buyer gets the freed number back
    const alloc = await reserve('res_next', await seedUser(f), [{ categoryId: cat, qty: 1 }]);
    expect(alloc[0].numbers).toEqual([1]);
  });

  it('still releases a whole reservation', async () => {
    await applyUpgrades();
    const user = await seedUser(f);
    const cat = await seedCategory(f, { capacity: 10, prefix: 'REG-' });

    await reserve('res_rel', user, [{ categoryId: cat, qty: 3 }]);
    expect(await seatsOf(cat)).toEqual([1, 2, 3]);
    await f.val(`select release_order_inventory('res_rel')`);
    expect(await seatsOf(cat)).toEqual([]);
  });

  it('still enforces the seven-pass account limit', async () => {
    await applyUpgrades();
    const user = await seedUser(f);
    const cat = await seedCategory(f, { capacity: 100, prefix: 'REG-' });
    const err = await f.fails(`select reserve_order_inventory('res_cap',$1,$2::jsonb,0,900,7,2,2)`,
      [user, items([{ categoryId: cat, qty: 8 }])]);
    expect(err).toMatch(/LIMIT_SINGLE:7/);
  });
});

// ==========================================================================================
describe('the upgrade rules table', () => {
  beforeEach(applyUpgrades);

  const rule = (from: string, to: string, adjustment = 0, active = true) =>
    f.val<string>(
      `insert into ticket_upgrade_rules (event_id, from_category_id, to_category_id, adjustment, active)
       values ('evt_test',$1,$2,$3,$4) returning id`,
      [from, to, adjustment, active],
    );

  it('stores an adjustment for a pair', async () => {
    const reg = await seedCategory(f, { name: 'REGULAR', price: 100 });
    const fan = await seedCategory(f, { name: 'FANPIT', price: 120 });
    await rule(reg, fan, 50);
    expect(Number(await f.val(`select adjustment from ticket_upgrade_rules`))).toBe(50);
  });

  it('allows a negative adjustment, for a path priced below the raw gap', async () => {
    const reg = await seedCategory(f, { name: 'REGULAR', price: 100 });
    const prem = await seedCategory(f, { name: 'PREMIUM', price: 200 });
    await rule(reg, prem, -40);
    expect(Number(await f.val(`select adjustment from ticket_upgrade_rules`))).toBe(-40);
  });

  it('refuses a rule from a category to itself', async () => {
    const reg = await seedCategory(f, { name: 'REGULAR' });
    const err = await f.fails(
      `insert into ticket_upgrade_rules (event_id, from_category_id, to_category_id) values ('evt_test',$1,$1)`,
      [reg],
    );
    expect(err).toMatch(/ticket_upgrade_rules_distinct/);
  });

  it('allows only one rule per direction', async () => {
    const reg = await seedCategory(f, { name: 'REGULAR' });
    const fan = await seedCategory(f, { name: 'FANPIT' });
    await rule(reg, fan, 10);
    const err = await f.fails(
      `insert into ticket_upgrade_rules (event_id, from_category_id, to_category_id, adjustment)
       values ('evt_test',$1,$2,99)`, [reg, fan]);
    expect(err).toMatch(/ticket_upgrade_rules_pair_idx|duplicate key/);
  });

  it('keeps the two directions apart', async () => {
    const reg = await seedCategory(f, { name: 'REGULAR' });
    const fan = await seedCategory(f, { name: 'FANPIT' });
    await rule(reg, fan, 10);
    await rule(fan, reg, 20); // nonsense as an upgrade, but the table does not care
    expect(await f.val<number>('select count(*) from ticket_upgrade_rules')).toBe(2);
  });

  it('takes its rules with it when a category is deleted', async () => {
    const reg = await seedCategory(f, { name: 'REGULAR' });
    const fan = await seedCategory(f, { name: 'FANPIT' });
    await rule(reg, fan, 10);
    await f.db.query('delete from event_ticket_categories where id = $1', [fan]);
    expect(await f.val<number>('select count(*) from ticket_upgrade_rules')).toBe(0);
  });
});

// ==========================================================================================
describe('the record of what happened', () => {
  beforeEach(applyUpgrades);

  const record = async (over: Record<string, unknown> = {}) => {
    const booking = (over.booking_id as string) ?? (await seedBooking());
    return f.val<string>(
      `insert into ticket_upgrades
         (booking_id, event_id, from_ticket_number, to_ticket_number, amount_paise, actor)
       values ($1,'evt_test',$2,$3,$4,$5) returning id`,
      [booking, over.from ?? 'REGULAR-055', over.to ?? 'FANPIT-012', over.amount_paise ?? 2048, over.actor ?? 'CUSTOMER'],
    );
  };

  it('records a completed upgrade', async () => {
    await record();
    const row = await f.one<{ from_ticket_number: string; to_ticket_number: string; amount_paise: number }>(
      'select from_ticket_number, to_ticket_number, amount_paise from ticket_upgrades');
    expect(row).toMatchObject({ from_ticket_number: 'REGULAR-055', to_ticket_number: 'FANPIT-012', amount_paise: 2048 });
  });

  it('allows a free upgrade, where the adjustment cancelled the difference', async () => {
    await record({ amount_paise: 0 });
    expect(await f.val<number>('select count(*) from ticket_upgrades')).toBe(1);
  });

  it('refuses a negative charge — an upgrade never owes the buyer money', async () => {
    const err = await f.fails(
      `insert into ticket_upgrades (booking_id, event_id, from_ticket_number, to_ticket_number, amount_paise)
       values ($1,'evt_test','A-1','B-1',-100)`, [await seedBooking()]);
    expect(err).toMatch(/amount_paise/);
  });

  it('refuses an actor it does not recognise', async () => {
    const err = await f.fails(
      `insert into ticket_upgrades (booking_id, event_id, from_ticket_number, to_ticket_number, actor)
       values ($1,'evt_test','A-1','B-1','ROBOT')`, [await seedBooking()]);
    expect(err).toMatch(/actor/);
  });

  it('cannot record two upgrades producing the same new pass', async () => {
    // A double-submit or a retried request must not be able to claim one seat twice.
    await record({ to: 'FANPIT-012' });
    const err = await f.fails(
      `insert into ticket_upgrades (booking_id, event_id, from_ticket_number, to_ticket_number)
       values ($1,'evt_test','REGULAR-099','FANPIT-012')`, [await seedBooking()]);
    expect(err).toMatch(/ticket_upgrades_to_number_idx|duplicate key/);
  });

  it('lets two different events both have a FANPIT-012', async () => {
    await record({ to: 'FANPIT-012' });
    const other = await f.val<string>(
      `insert into ticket_bookings (event_id, email, tickets_data) values ('evt_other','b@example.com','[]') returning id`);
    await f.db.query(
      `insert into ticket_upgrades (booking_id, event_id, from_ticket_number, to_ticket_number)
       values ($1,'evt_other','REGULAR-001','FANPIT-012')`, [other]);
    expect(await f.val<number>('select count(*) from ticket_upgrades')).toBe(2);
  });

  it('goes away with its booking', async () => {
    const booking = await seedBooking();
    await record({ booking_id: booking });
    await f.db.query('delete from ticket_bookings where id = $1', [booking]);
    expect(await f.val<number>('select count(*) from ticket_upgrades')).toBe(0);
  });

  it('keeps the record when a category is deleted, since the money still happened', async () => {
    const fan = await seedCategory(f, { name: 'FANPIT' });
    const booking = await seedBooking();
    await f.db.query(
      `insert into ticket_upgrades (booking_id, event_id, from_ticket_number, to_ticket_number, to_category_id)
       values ($1,'evt_test','REGULAR-055','FANPIT-012',$2)`, [booking, fan]);
    await f.db.query('delete from event_ticket_categories where id = $1', [fan]);
    expect(await f.val<number>('select count(*) from ticket_upgrades')).toBe(1);
    expect(await f.val('select to_category_id from ticket_upgrades')).toBeNull();
  });
});

// ==========================================================================================
describe('the upgrade swap, done the way the route will do it', () => {
  // The ordering proof. Nothing here is new machinery: the target seat is reserved with the
  // ordinary reserve, and the old seat is freed with the ordinary void — in that order.
  beforeEach(applyUpgrades);

  it('takes the new seat BEFORE the old one is given back', async () => {
    const user = await seedUser(f);
    const reg = await seedCategory(f, { capacity: 10, prefix: 'REGULAR-', price: 100 });
    const fan = await seedCategory(f, { capacity: 10, prefix: 'FANPIT-', price: 120 });

    await reserve('res_orig', user, [{ categoryId: reg, qty: 1 }]);
    await f.val(`select confirm_order_inventory('res_orig')`);
    expect(await seatsOf(reg)).toEqual([1]);

    // 1. hold the FANPIT seat. The REGULAR seat is still the buyer's.
    //    maxSingle is one above the cap: the buyer momentarily holds both, and an upgrade is
    //    net zero so it must not be refused for a limit it does not really cross.
    await reserve('res_upgrade', user, [{ categoryId: fan, qty: 1 }], 8);
    expect(await seatsOf(reg)).toEqual([1]);
    expect(await seatsOf(fan)).toEqual([1]);

    // 2. money clears, the new pass is issued
    await f.val(`select confirm_order_inventory('res_upgrade')`);

    // 3. ONLY NOW the old seat goes back
    expect(Number(await f.val(`select void_ticket_number('res_orig', $1, 1)`, [reg]))).toBe(1);

    expect(await seatsOf(reg)).toEqual([]);
    expect(await seatsOf(fan)).toEqual([1]);

    // void_ticket_number deletes the number row and calls refresh_category_counts, which sets
    // sold to the live row count and released back to 0. So the seat the upgrade gave up shows
    // as a FALLING sold, not a rising released — seats in use (sold - released) is what the
    // dashboard reads, and it is 0 here and 1 in the category they moved to.
    expect(await counters(reg)).toMatchObject({ sold: 0, released: 0 });
    expect(await counters(fan)).toMatchObject({ sold: 1, released: 0 });
  });

  it('leaves the buyer holding their original pass when the payment never lands', async () => {
    // The whole safety property: a failed upgrade is simply not an upgrade.
    const user = await seedUser(f);
    const reg = await seedCategory(f, { capacity: 10, prefix: 'REGULAR-', price: 100 });
    const fan = await seedCategory(f, { capacity: 10, prefix: 'FANPIT-', price: 120 });

    await reserve('res_orig', user, [{ categoryId: reg, qty: 1 }]);
    await f.val(`select confirm_order_inventory('res_orig')`);

    await reserve('res_upgrade', user, [{ categoryId: fan, qty: 1 }], 8);
    // payment fails -> the hold is released, exactly as an abandoned checkout is
    await f.val(`select release_order_inventory('res_upgrade')`);

    expect(await seatsOf(reg)).toEqual([1]);   // still theirs
    expect(await seatsOf(fan)).toEqual([]);    // given back to the next buyer
    expect(await counters(reg)).toMatchObject({ sold: 1, released: 0 });
  });

  it('refuses the upgrade when the target is full, before any money moves', async () => {
    const user = await seedUser(f);
    const reg = await seedCategory(f, { capacity: 10, prefix: 'REGULAR-' });
    const fan = await seedCategory(f, { capacity: 1, prefix: 'FANPIT-' });

    await reserve('res_orig', user, [{ categoryId: reg, qty: 1 }]);
    await f.val(`select confirm_order_inventory('res_orig')`);
    await reserve('res_someone_else', await seedUser(f), [{ categoryId: fan, qty: 1 }]);

    const err = await f.fails(`select reserve_order_inventory('res_upgrade',$1,$2::jsonb,0,900,8,2,2)`,
      [user, items([{ categoryId: fan, qty: 1 }])]);
    expect(err).toMatch(/SOLD_OUT/);

    // and the buyer is exactly where they started
    expect(await seatsOf(reg)).toEqual([1]);
  });

  it('puts the freed seat back on sale for the next buyer', async () => {
    const user = await seedUser(f);
    const reg = await seedCategory(f, { capacity: 10, prefix: 'REGULAR-' });
    const fan = await seedCategory(f, { capacity: 10, prefix: 'FANPIT-' });

    await reserve('res_orig', user, [{ categoryId: reg, qty: 1 }]);
    await f.val(`select confirm_order_inventory('res_orig')`);
    await reserve('res_upgrade', user, [{ categoryId: fan, qty: 1 }], 8);
    await f.val(`select confirm_order_inventory('res_upgrade')`);
    await f.val(`select void_ticket_number('res_orig', $1, 1)`, [reg]);

    const alloc = await reserve('res_next', await seedUser(f), [{ categoryId: reg, qty: 1 }]);
    expect(alloc[0].numbers).toEqual([1]);
  });
});
