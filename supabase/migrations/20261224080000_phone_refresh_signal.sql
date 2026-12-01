alter table public.pos_refresh_signals drop constraint pos_refresh_signals_topic_check;
alter table public.pos_refresh_signals add constraint pos_refresh_signals_topic_check
  check (topic in ('runtime', 'display', 'phone'));

-- Publish only a version number. The authorized phone-board endpoint supplies
-- caller information after a register sees the version change.
create trigger pos_phone_refresh after insert or update or delete on public.phone_calls
for each row execute function public.wayne_notify_pos_refresh('phone');

insert into public.pos_refresh_signals(workspace_id, topic, signal_key)
select distinct workspace_id, 'phone', '' from public.phone_calls where workspace_id is not null
on conflict (workspace_id, topic, signal_key) do nothing;
