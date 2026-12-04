begin;

-- Start new keyed deliveries as immediate sales. If a delivery already has an
-- authorization from the previous release, keep its remaining keyed tenders in
-- the same capture flow so the driver can finish it normally.
do $$
declare
  definition text := pg_get_functiondef('public.wayne_begin_payarc_keyed_payment(uuid,uuid,text,integer,integer,uuid)'::regprocedure);
  anchor text := '    if hold and exists (';
begin
  if strpos(definition,anchor)=0 then
    raise exception 'Review keyed Payarc capture mode before restoring immediate capture';
  end if;
  execute replace(definition,anchor,$patch$
    hold := hold and exists (
      select 1 from public.payments other where other.order_id=o.id and other.status='authorized'
        and coalesce((other.metadata->>'payarc_driver_capture')::boolean,false)
    );
$patch$||anchor);
end $$;

commit;
