import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requirePermission } from "@/lib/auth/access";
import { hasPermission } from "@/lib/auth/permissions";
import { createServerSupabaseClient, createServiceSupabaseClient } from "@/lib/supabase/server";
import { formatCents } from "@/lib/menu/schemas";
import { spokenDatabaseMessage } from "@/lib/errors/database";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

async function recordPayout(form: FormData) {
  "use server";
  const access = await requirePermission("payments.manage", "/admin/payments");
  if (!hasPermission(access, "cash.manage")) return;
  const id = z.uuid().safeParse(form.get("operation_id"));
  if (!id.success || form.get("confirmed") !== "on") return;
  const client = await createServerSupabaseClient();
  const { data, error } = await client.rpc("wayne_pay_late_payarc_tip", { target_operation_id: id.data });
  if (error) redirect(`/admin/payments?error=${encodeURIComponent(spokenDatabaseMessage(error, "The driver payout could not be recorded."))}#tip-recovery`);
  revalidatePath("/admin/payments");
  redirect(`/admin/payments?saved=${encodeURIComponent(data ? "Driver tip payout recorded." : "This driver tip was already paid.")}#tip-recovery`);
}

export async function PayarcTipRecovery({ workspaceId, canPay }: { workspaceId: string; canPay: boolean }) {
  const service = createServiceSupabaseClient();
  const [operations, payouts] = await Promise.all([
    service.from("payarc_tip_operations").select("id,state,extra_tip_cents,checks,last_checked_at,last_error,skipped_at,provider_payment_id,orders(order_number,daily_number)")
      .eq("workspace_id", workspaceId).neq("state", "succeeded").order("created_at", { ascending: false }).limit(50),
    service.from("payarc_late_tip_payouts").select("operation_id,amount_cents,orders(order_number,daily_number),profiles(display_name)")
      .eq("workspace_id", workspaceId).is("paid_at", null).order("created_at", { ascending: true }).limit(50),
  ]);
  const rows = (operations.data ?? []) as unknown as { id: string; state: string; extra_tip_cents: number; checks: number; last_checked_at: string | null; last_error: string | null; skipped_at: string | null; provider_payment_id: string; orders: { daily_number: number | null; order_number: string } | null }[];
  const owed = (payouts.data ?? []) as unknown as { operation_id: string; amount_cents: number; orders: { daily_number: number | null; order_number: string } | null; profiles: { display_name: string } | null }[];
  const diagnostics = rows.length ? await service.from("payarc_tip_attempt_events").select("operation_id,details,created_at")
    .in("operation_id", rows.map((row) => row.id)).eq("event", "processor_response").order("created_at", { ascending: false }).limit(200) : { data: [] };
  return <Card className="mt-6 p-6">
    <h2 id="tip-recovery" className="text-2xl font-black">Payarc tip recovery</h2>
    {operations.error || payouts.error ? <p className="mt-2 text-wayne-alert">Tip recovery status could not be loaded.</p> : null}
    {!rows.length && !owed.length && !operations.error && !payouts.error ? <p className="mt-2">No tips need review or additional driver payout.</p> : null}
    <ul className="mt-3 grid gap-2">{rows.map((row) => <li key={row.id} className="rounded-lg border border-wayne-border p-3">
      <strong>#{row.orders?.daily_number ?? row.orders?.order_number ?? "Order"} · {formatCents(row.extra_tip_cents)} · {row.state.replaceAll("_", " ")}{row.skipped_at ? " · skipped at cash-out" : ""}</strong>
      <p className="text-sm text-wayne-muted">{row.checks} checks{row.last_error ? ` · ${row.last_error}` : ""}{row.last_checked_at ? ` · Last checked ${new Date(row.last_checked_at).toLocaleString("en-US", { timeZone: "America/New_York" })}` : ""}</p>
      <p className="break-all text-xs">Payarc charge {row.provider_payment_id}</p>
      {(() => {
        const details = diagnostics.data?.find((entry) => entry.operation_id === row.id)?.details as { http_status?: number; reason?: string; response?: { message?: string; failure_message?: string } } | undefined;
        return details ? <p className="mt-1 text-sm">Payarc HTTP {details.http_status ?? "unknown"}{details.reason || details.response?.message || details.response?.failure_message ? ` · ${details.reason ?? details.response?.message ?? details.response?.failure_message}` : ""}</p> : null;
      })()}
    </li>)}</ul>
    {owed.length ? <h3 className="mt-5 text-lg font-black">Additional driver payouts owed</h3> : null}
    <ul className="mt-2 grid gap-2">{owed.map((row) => <li key={row.operation_id} className="rounded-lg border border-wayne-border p-3">
      <strong>{row.profiles?.display_name ?? "Driver"} · #{row.orders?.daily_number ?? row.orders?.order_number ?? "Order"} · {formatCents(row.amount_cents)} owed</strong>
      {canPay ? <form action={recordPayout} className="mt-2 flex flex-wrap items-center gap-2">
        <input type="hidden" name="operation_id" value={row.operation_id} />
        <label className="flex gap-2 text-sm"><input required type="checkbox" name="confirmed" /> Confirm this cash payout to the driver</label>
        <Button size="sm" variant="secondary">Record payout</Button>
      </form> : null}
    </li>)}</ul>
  </Card>;
}
