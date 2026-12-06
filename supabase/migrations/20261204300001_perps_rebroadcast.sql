-- Rebroadcast of a wallet-signed perps transaction until it lands or its blockhash dies (plan chartrunner-cli
-- plan/plaene/perps-rebroadcast.json, approved by Julian 2026-12-04). Measured 2026-12-04: an order sent once with
-- maxRetries 0 (lib/perps/rpc.ts) never reached the chain and expired; the Solana docs ("Retrying Transactions") advise
-- apps to rebroadcast themselves under load. The server keeps the signed bytes of a sent intent (never for 'register':
-- Phoenix sends that one with its onboarder signature) and resends the SAME bytes at most every 2 s while the intent is
-- pending; the same signature can land only once. The bytes are cleared once the intent is landed or failed.
-- Writes stay service-role-only functions; clients keep reading their own rows (the bytes of their own transaction,
-- public once sent).

alter table public.perps_intents
  add column signed_tx text check (signed_tx is null or (length(signed_tx) <= 4000 and signed_tx ~ '^[A-Za-z0-9+/]+={0,2}$')),
  add column last_sent_at timestamptz;

-- 1. Store the signed bytes of a claimed intent right before the first send (only while it is 'executing', i.e. claimed).
create or replace function public.perps_store_signed(p_intent uuid, p_user uuid, p_signed_tx text)
returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.perps_intents
     set signed_tx = p_signed_tx,
         last_sent_at = now()
   where id = p_intent and user_id = p_user and kind <> 'register' and status = 'executing';
end $$;
revoke all on function public.perps_store_signed(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.perps_store_signed(uuid, uuid, text) to service_role;

-- 2. Take the bytes for one resend: only for a pending intent whose last send is at least p_min_gap old. The update is
--    the lock: of several status calls at the same moment, one gets the bytes, the others null.
create or replace function public.perps_take_resend(p_intent uuid, p_user uuid, p_min_gap interval default interval '2 seconds')
returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_tx text;
begin
  update public.perps_intents
     set last_sent_at = now()
   where id = p_intent and user_id = p_user and status = 'pending' and signed_tx is not null
     and (last_sent_at is null or last_sent_at <= now() - p_min_gap)
  returning signed_tx into v_tx;
  return v_tx;
end $$;
revoke all on function public.perps_take_resend(uuid, uuid, interval) from public, anon, authenticated;
grant execute on function public.perps_take_resend(uuid, uuid, interval) to service_role;

-- 3. perps_finish as in 20261108600001, and a finished intent drops its signed bytes.
create or replace function public.perps_finish(
  p_intent uuid, p_user uuid, p_status text, p_signature text, p_error text
) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_status not in ('pending', 'landed', 'failed') then
    raise exception 'invalid_status';
  end if;
  update public.perps_intents
     set status = p_status,
         signature = coalesce(p_signature, signature),
         error = case when p_error is null then null
                      when p_error in ('quote_expired', 'expired', 'rejected', 'send_failed', 'tx_failed', 'superseded') then p_error
                      else 'tx_failed' end,
         signed_tx = case when p_status in ('landed', 'failed') then null else signed_tx end
   where id = p_intent and user_id = p_user and status in ('created', 'executing', 'pending');
end $$;
revoke all on function public.perps_finish(uuid, uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.perps_finish(uuid, uuid, text, text, text) to service_role;
