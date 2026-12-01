import { SpecialCard } from '@/components/site/special-card';
import { createServerSupabaseClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

export default async function Page() {
  const { data, error } = await createServerSupabaseClient().rpc('hanafy_public_specials', {
    target_hostname: 'www.waynespizzaofworcester.com',
  });
  if (error) throw new Error(error.message);
  return <main>{data.map((special) => <SpecialCard key={special.id} special={special} />)}</main>;
}
