import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requirePermission } from "@/lib/auth/access";
import { formatCents } from "@/lib/menu/schemas";
import { recoverPosPayarcPayment } from "@/lib/payments/pos-payment-recovery";
import { createServerSupabaseClient, createServiceSupabaseClient } from "@/lib/supabase/server";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

async function resolveAttempt(form: FormData) {
  "use server";

  const access = await requirePermission("payments.manage", "/admin/payments");
  const id = z.uuid().safeParse(form.get("payment_id"));
  if (!id.success || !access.workspace_id) return;
  const service = createServiceSupabaseClient();
  const { data: attempt } = await service.from("payments").select("id")
    .eq("id", id.data).eq("workspace_id", access.workspace_id).eq("provider", "payarc").maybeSingle();
  if (!attempt) return;
  let state: string;
  try { state = await recoverPosPayarcPayment(service, attempt.id); }
  catch { state = "pending"; }
  if (state === "pending" && form.get("verified") === "on") {
    const client = await createServerSupabaseClient();
    const result = await client.rpc("wayne_close_verified_pos_attempt", { target_payment_id: attempt.id });
    if (result.error || !result.data) {
      redirect("/admin/payments?error=The+attempt+could+not+be+closed.+Check+Payarc+for+an+approval.#pos-recovery");
    }
    state = "voided";
  }
  revalidatePath("/admin/payments");
  redirect(`/admin/payments?saved=${state === "pending" ? "Payarc+has+not+confirmed+the+outcome" : "Payment+record+checked"}.#pos-recovery`);
}

export async function PosRecovery({ workspaceId }: { workspaceId: string }) {
  const service = createServiceSupabaseClient();
  const [{ data, error }, { data: heartbeat }] = await Promise.all([
    service.from("pos_payment_recovery")
      .select("payment_id,phase,checks,code,overpaid_cents,payments!inner(order_id,order:orders(order_number),created_at,metadata,terminal_checkout_id)")
      .eq("payments.workspace_id", workspaceId).or("phase.neq.resolved,overpaid_cents.gt.0")
      .order("updated_at", { ascending: false }).limit(30),
    service.from("pos_payment_recovery_heartbeat").select("ran_at").eq("singleton", true).maybeSingle(),
  ]);
  const rows = (data ?? []) as unknown as Array<{
    payment_id: string; phase: string; code: string | null; checks: number; overpaid_cents: number;
    payments: { order: { order_number: string } | null; created_at: string; terminal_checkout_id: string | null; metadata: { payarc_connect_ref?: string; payarc_reference?: string } | null };
  }>;
  return <Card className="mt-6 p-6">
    <h2 id="pos-recovery" className="text-2xl font-black">POS payment recovery</h2>
    <p className="mt-2 text-sm">{heartbeat ? `Last worker run ${new Date(heartbeat.ran_at).toLocaleString("en-US", { timeZone: "America/New_York" })}` : "No worker run recorded."}</p>
    {error ? <p className="mt-2">Recovery status could not be loaded.</p> : null}
    {!error && !rows.length ? <p className="mt-2">No POS payments need review.</p> : null}
    <ul className="mt-3 grid gap-2">
      {rows.map((row) => <li key={row.payment_id} className="rounded-lg border border-wayne-border p-3">
        <strong>{row.payments.order?.order_number ?? "POS order"} · {row.overpaid_cents ? `${formatCents(row.overpaid_cents)} excess payment` : row.phase.replaceAll("_", " ")}</strong>
        <p className="text-sm text-wayne-muted">{row.checks} checks{row.code ? ` · ${row.code}` : ""} · {new Date(row.payments.created_at).toLocaleString("en-US", { timeZone: "America/New_York" })}</p>
        <p className="break-all text-xs">Payarc reference {row.payments.terminal_checkout_id ?? row.payments.metadata?.payarc_reference ?? row.payments.metadata?.payarc_connect_ref ?? row.payment_id}</p>
        {!row.overpaid_cents ? <form action={resolveAttempt} className="mt-2 flex flex-wrap items-center gap-2">
          <input type="hidden" name="payment_id" value={row.payment_id} />
          <label className="flex gap-2 text-sm"><input type="checkbox" name="verified" /> Payarc shows no approval and any reader involved is idle</label>
          <Button size="sm" variant="secondary">Check or resolve payment</Button>
        </form> : null}
      </li>)}
    </ul>
  </Card>;
}
