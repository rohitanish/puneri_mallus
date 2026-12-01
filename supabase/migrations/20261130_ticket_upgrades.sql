-- Ticket upgrades: moving a pass up to a better category.
--
-- ============================================================================================
-- This migration is PURELY ADDITIVE. It creates two new tables and nothing else.
--
-- It does NOT touch event_ticket_categories, ticket_numbers, inventory_reservations,
-- ticket_bookings, payment_orders, or any existing function. No reserve, confirm, release,
-- void or scan behaviour changes. A sale in flight while this runs is unaffected, and the
-- site works exactly as before until the upgrade routes are deployed.
-- ============================================================================================
--
-- How an upgrade works, for whoever reads this next:
--
--   The buyer holds REGULAR-055 and wants FANPIT. We reserve a FANPIT seat through the ORDINARY
--   reserve_order_inventory path, take the difference through Razorpay, issue FANPIT-012, and
--   only THEN free REGULAR-055 with the ordinary void_ticket_number. Every step is a mechanism
--   that already exists and is already tested; upgrading invents no new way to move a seat.
--
--   The order matters and is the whole safety design. If the payment fails, the held FANPIT
--   seat expires through the normal fifteen-minute sweeper and the buyer still holds a
--   perfectly good REGULAR-055. Freeing the old seat first would take a seat away from
--   somebody who still owns it.
--
-- Safe to run more than once.

begin;

-- 1. What an upgrade path costs ------------------------------------------------------------------
--
-- The base price of every upgrade is always (new category price - old category price). This
-- table holds only the organiser's TWEAK on top of that, per pair, so an event with no rows
-- here still upgrades correctly at the plain difference. Only the pairs somebody deliberately
-- priced need a row.
create table if not exists public.ticket_upgrade_rules (
  id                uuid primary key default gen_random_uuid(),
  event_id          text not null,
  from_category_id  uuid not null references public.event_ticket_categories (id) on delete cascade,
  to_category_id    uuid not null references public.event_ticket_categories (id) on delete cascade,
  -- Rupees added to the difference. Negative takes money off; the application clamps the final
  -- price at zero, because an upgrade is never something we owe the buyer.
  adjustment        numeric(10, 2) not null default 0,
  -- Lets an organiser close one specific path (REGULAR to PREMIUM, say) while leaving both
  -- categories on sale and every other path open.
  active            boolean not null default true,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  -- A pass cannot be upgraded to where it already is.
  constraint ticket_upgrade_rules_distinct check (from_category_id <> to_category_id)
);

-- One rule per direction. Upgrading REGULAR to FANPIT and FANPIT to REGULAR are different
-- rows; only the first is ever a real upgrade, but the constraint does not need to know that.
create unique index if not exists ticket_upgrade_rules_pair_idx
  on public.ticket_upgrade_rules (from_category_id, to_category_id);

create index if not exists ticket_upgrade_rules_event_idx
  on public.ticket_upgrade_rules (event_id);


-- 2. The record of every upgrade that happened ---------------------------------------------------
--
-- Written once the swap has completed. This is the audit trail: an upgrade moves money AND
-- moves a seat, and afterwards somebody will need to answer "who paid what, which seat went
-- back, and which pass replaced it". The booking's own tickets_data carries upgradedTo and
-- upgradedFrom for the gate, but it cannot answer the money half.
create table if not exists public.ticket_upgrades (
  id                   uuid primary key default gen_random_uuid(),
  booking_id           uuid not null references public.ticket_bookings (id) on delete cascade,
  event_id             text not null,

  from_category_id     uuid references public.event_ticket_categories (id) on delete set null,
  to_category_id       uuid references public.event_ticket_categories (id) on delete set null,
  from_ticket_number   text not null,
  to_ticket_number     text not null,

  -- What the buyer was charged, in paise, exactly as Razorpay was asked for it. Zero is legal:
  -- an adjustment generous enough to cancel the difference makes an upgrade free.
  amount_paise         integer not null default 0 check (amount_paise >= 0),
  -- The three numbers that priced it, kept so a quote can be explained months later even if
  -- the category prices have since changed.
  price_difference     numeric(10, 2),
  adjustment           numeric(10, 2),

  razorpay_order_id    text,
  razorpay_payment_id  text,
  -- The reservation that held the new seat, so an upgrade can be traced back into
  -- inventory_reservations and ticket_numbers like any other sale.
  reservation_id       text,

  -- Who did it: the buyer on the site, or an admin at the box office.
  actor                text not null default 'CUSTOMER' check (actor in ('CUSTOMER', 'ADMIN')),
  actor_email          text,
  actor_id             uuid,

  created_at           timestamptz not null default now()
);

create index if not exists ticket_upgrades_booking_idx on public.ticket_upgrades (booking_id);
create index if not exists ticket_upgrades_event_idx   on public.ticket_upgrades (event_id, created_at desc);

-- One upgrade per issued pass. Belt and braces against a double-submit or a retried request
-- producing two rows for one swap: the pass number it produced is unique by construction.
create unique index if not exists ticket_upgrades_to_number_idx
  on public.ticket_upgrades (event_id, to_ticket_number);


-- 3. Locked to the service role ------------------------------------------------------------------
-- Same treatment as every other ticketing table: RLS on, no policies, nothing reachable from
-- the browser. All access goes through the server routes, which check admin rights themselves.
alter table public.ticket_upgrade_rules enable row level security;
alter table public.ticket_upgrades      enable row level security;

revoke all on table public.ticket_upgrade_rules from anon, authenticated;
revoke all on table public.ticket_upgrades      from anon, authenticated;

grant all on table public.ticket_upgrade_rules to service_role;
grant all on table public.ticket_upgrades      to service_role;


insert into public.app_schema_markers (name) values ('ticket_upgrades_v1')
  on conflict (name) do update set applied_at = now();

commit;

-- Check:
--   select count(*) from public.ticket_upgrade_rules;   -- 0 on a fresh install, and that is fine
--   select count(*) from public.ticket_upgrades;        -- 0
--   select name, applied_at from public.app_schema_markers where name = 'ticket_upgrades_v1';
--
-- Nothing else should have changed:
--   select count(*) from public.inventory_reservations where state = 'HELD' and expires_at < now();
