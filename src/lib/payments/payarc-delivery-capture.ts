import "server-only";

import type { createServiceSupabaseClient } from "@/lib/supabase/server";
import { matchesPayarcTip, payarcTipObservation, type PayarcTipOperation } from "./payarc-tip-operation";
import { PaymentProviderError, type PaymentProvider, type ProviderPayment } from "./provider";
import type { TipCapture } from "./tip-capture";

type DeliveryCapture = PayarcTipOperation & {
  connection_id: string;
  original_amount_cents: number;
  submitted_at: string | null;
};

function confirmsCapture(op: DeliveryCapture, payment: ProviderPayment) {
  return matchesPayarcTip(op, payment) &&
    ["captured", "submitted_for_settlement", "settled"].includes(payment.providerStatus);
}

export async function capturePayarcDelivery({ service, workspaceId, orderId, driverId, extraCents, payarc }: {
  service: ReturnType<typeof createServiceSupabaseClient>;
  workspaceId: string;
  orderId: string;
  driverId: string;
  extraCents: number;
  payarc: (connectionId: string) => Promise<PaymentProvider>;
}): Promise<TipCapture[]> {
  const plan = await service.rpc("wayne_prepare_payarc_delivery_capture", {
    target_order_id: orderId, target_workspace_id: workspaceId, target_driver_id: driverId, extra_tip: extraCents,
  });
  if (plan.error || !Array.isArray(plan.data) || !plan.data.length) {
    throw new PaymentProviderError(plan.error?.message ?? "The Payarc cash-out could not be saved.", "TIP_RESERVATION", true);
  }

  // Check the whole run of authorizations before capturing any of its cards.
  const cards = await Promise.all((plan.data as DeliveryCapture[]).map(async (op) => {
    const provider = await payarc(op.connection_id);
    const current = await provider.getPaymentStatus(op.provider_payment_id);
    const held = current.providerPaymentId === op.provider_payment_id &&
      current.status === "authorized" && current.amountCents === op.original_amount_cents;
    if (!confirmsCapture(op, current) && (!held || op.state === "succeeded")) {
      throw new PaymentProviderError("Payarc could not verify a held delivery payment. Review it before cashing out.", "CAPTURE_CONFLICT", true);
    }
    return { op, provider, current };
  }));

  const captures: TipCapture[] = [];
  for (const { op, provider, current } of cards) {
    let observed = current;
    if (op.state !== "succeeded") {
      if (observed.status === "authorized" && !op.submitted_at) {
        const submission = await service.rpc("wayne_submit_payarc_tip", { target_operation_id: op.id });
        if (submission.error) throw new PaymentProviderError("The Payarc capture reservation could not be checked.", "DATABASE", true);
        if (submission.data === true) {
          try {
            observed = await provider.capturePayment(op.provider_payment_id, {
              amountCents: op.target_amount_cents, tipCents: op.target_tip_cents,
              idempotencyKey: `payarc-delivery-capture-${op.id}`,
            });
          } catch {
            observed = await provider.getPaymentStatus(op.provider_payment_id);
          }
        } else {
          observed = await provider.getPaymentStatus(op.provider_payment_id);
        }
      }
      if (!confirmsCapture(op, observed)) {
        throw new PaymentProviderError("Payarc has not confirmed this capture and tip. Check this same cash-out again before paying the driver.", "CAPTURE_UNCONFIRMED", true);
      }
      const completed = await service.rpc("wayne_complete_payarc_tip", { target_operation_id: op.id, observed: payarcTipObservation(observed) });
      if (completed.error) throw new PaymentProviderError("The Payarc capture receipt needs recovery. Check this same cash-out again.", "DATABASE", true);
    }
    captures.push({
      order_id: op.order_id, payment_id: op.payment_id, captured_cents: op.target_amount_cents,
      provider_payment_id: op.provider_payment_id, tip_cents: op.extra_tip_cents,
      card_brand: observed.cardBrand, card_last4: observed.cardLast4,
    });
  }
  return captures;
}
