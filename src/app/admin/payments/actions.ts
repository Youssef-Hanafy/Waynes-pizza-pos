"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requirePermission } from "@/lib/auth/access";
import { readPaymentConnection } from "@/lib/payments/config";
import { readPayarcReaderStatus } from "@/lib/payments/payarc-connect";
import { getPayarcConnectReader } from "@/lib/payments/payarc-connect-operation";
import { testPaymentConnection } from "@/lib/payments/registry";
import { paymentErrorMessage } from "@/lib/payments/schemas";
import { createServerSupabaseClient, createServiceSupabaseClient } from "@/lib/supabase/server";

const back = (message: string, key: "error" | "saved" = "error") => redirect(`/admin/payments?${key}=${encodeURIComponent(message)}`);

export async function savePaymentSettings(form: FormData) {
  const access = await requirePermission("payments.manage", "/admin/payments");
  const payload = {
    provider: String(form.get("provider") ?? "none"),
    environment: String(form.get("environment") ?? "sandbox"),
    application_id: String(form.get("application_id") ?? "").trim(),
    location_id: String(form.get("location_id") ?? "").trim(),
    notification_url: String(form.get("notification_url") ?? "").trim(),
    online_card_enabled: form.get("online_card_enabled") === "on",
    terminal_card_enabled: form.get("terminal_card_enabled") === "on",
  };
  const supabase = await createServerSupabaseClient();
  const { error } = await supabase.rpc("hanafy_save_location_payment_configuration", { payload, target_workspace_slug: access.workspace_slug ?? null });
  if (error) {
    back(error.message.includes("payment_provider_settings_ready") || error.message.includes("location_payment_configurations_check")
      ? "Finish the selected processor setup before switching card payment on. Payarc readers are configured separately."
      : paymentErrorMessage(error));
  }
  if (payload.provider === "payarc" && access.workspace_id) {
    const connection = await readPaymentConnection("online", { workspaceId: access.workspace_id, locationId: access.location_id ?? null });
    if (!connection || connection.provider !== "payarc") return back("Payarc connection could not be loaded.");
    const result = await testPaymentConnection(connection);
    const recorded = await createServiceSupabaseClient().rpc("hanafy_payment_connection_record_check", { target_connection_id: connection.id, succeeded: result.ok, note: result.note });
    if (recorded.error || !result.ok) back(result.note);
  }
  revalidatePath("/admin/payments");
  revalidatePath("/checkout");
  back("Payment settings saved.", "saved");
}

export async function savePaymentTerminal(form: FormData) {
  await requirePermission("payments.manage", "/admin/payments");
  const payload = {
    id: String(form.get("id") ?? ""),
    label: String(form.get("label") ?? "").trim(),
    device_id: String(form.get("device_id") ?? "").trim(),
    status: String(form.get("status") ?? "active"),
    notes: String(form.get("notes") ?? "").trim(),
  };
  const supabase = await createServerSupabaseClient();
  const { error } = await supabase.rpc("wayne_save_payment_terminal", { payload });
  if (error) {
    back(error.message.includes("payment_terminals_device_idx") || error.message.includes("duplicate key")
      ? "That device ID is already registered on another reader."
      : paymentErrorMessage(error));
  }
  revalidatePath("/admin/payments");
  back("Card reader saved.", "saved");
}

export async function checkPaxReader() {
  const access = await requirePermission("payments.manage", "/admin/payments");
  let status: Awaited<ReturnType<typeof readPayarcReaderStatus>>;
  try {
    const setup = await getPayarcConnectReader(access);
    if (!setup?.ready) throw new Error("Register the active PAX serial and complete the Payarc Connect server settings.");
    status = await readPayarcReaderStatus(setup.config);
  } catch {
    return back("Payarc Connect could not verify the reader. Check the active reader and server settings.");
  }
  if (status.serialMismatch) return back("Payarc returned a different terminal serial. Check the configured reader.");
  if (status.connectOnline === true) return back(`PAX ending ${status.readerSuffix} is connected to Payarc Connect V3.`, "saved");
  if (status.paxstoreOnline === true && status.connectOnline === false) {
    return back(`PAX ending ${status.readerSuffix} is online in PAXSTORE, but its Payarc Connect V3 session is disconnected. Open the Payarc Connect production app on the reader.`);
  }
  if (status.connectOnline === false) return back(`PAX ending ${status.readerSuffix} is disconnected from Payarc Connect V3.`);
  return back(`Payarc Connect V3 could not verify PAX ending ${status.readerSuffix}.`);
}
