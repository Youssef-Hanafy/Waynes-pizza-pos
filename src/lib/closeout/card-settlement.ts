import { z } from "zod";

/**
 * One close out does it all (owner, 2026-12-11).
 *
 * Payarc settles the whole day at its 11:00 PM Eastern cut-off as ONE deposit.
 * Inside it the PAX reader's sales are one batch and keyed delivery / online
 * cards another (the PAX is its own terminal; keyed cards go through Payarc's
 * online gateway). Payarc has no API to close or merge a batch, so the close
 * out makes sure every delivery tip is on its card before the cut-off and
 * shows the whole day's cards as the one settlement Payarc deposits.
 * Mirrors wayne_day_card_settlement.
 */
const n = z.coerce.number().int().catch(0);

export const cardSettlementKinds = ["reader", "delivery_keyed", "keyed", "online"] as const;
export type CardSettlementKind = (typeof cardSettlementKinds)[number];

export const unfinishedDeliveryCardSchema = z.object({
  order_id: z.uuid(),
  order_number: z.string(),
  daily_number: z.number().int().nullable().optional().default(null),
  customer_name: z.string().nullable().transform((value) => value ?? ""),
  total_cents: n,
  reason: z.enum(["not_cashed_out", "tip_not_confirmed"]).catch("not_cashed_out"),
  driver_id: z.uuid().nullable().optional().default(null),
  driver_name: z.string().nullable().optional().default(null),
});
export type UnfinishedDeliveryCard = z.infer<typeof unfinishedDeliveryCardSchema>;

export const cardSettlementSchema = z.object({
  day: z.string(),
  provider: z.string().nullable(),
  cutoff_local: z.string().regex(/^\d{2}:\d{2}$/).catch("23:00"),
  past_cutoff: z.boolean().catch(false),
  groups: z.array(z.object({ kind: z.enum(cardSettlementKinds).catch("online"), count: n, cents: n, tip_cents: n })).catch([]),
  total_count: n,
  total_cents: n,
  unfinished: z.array(unfinishedDeliveryCardSchema).catch([]),
});
export type CardSettlement = z.infer<typeof cardSettlementSchema>;

export const cardSettlementLabels: Record<CardSettlementKind, string> = {
  reader: "Card reader (PAX)",
  delivery_keyed: "Delivery cards (keyed in)",
  keyed: "Phone pickup cards (keyed in)",
  online: "Online orders",
};

/** "23:00" → "11:00 PM". */
export function cutoffLabel(cutoff: string) {
  const [hours, minutes] = cutoff.split(":").map(Number);
  const h = Number.isFinite(hours) ? hours! : 23;
  return `${((h + 11) % 12) + 1}:${String(Number.isFinite(minutes) ? minutes : 0).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

function ticket(card: Pick<UnfinishedDeliveryCard, "daily_number" | "order_number">) {
  return `#${card.daily_number ?? card.order_number.replace(/^W0*/, "")}`;
}

/** The sentence shown (and returned by the server) when delivery tips are not on their cards yet. */
export function unfinishedMessage(unfinished: UnfinishedDeliveryCard[]) {
  if (!unfinished.length) return "";
  const list = unfinished.slice(0, 8).map(ticket).join(", ") + (unfinished.length > 8 ? " …" : "");
  const waiting = unfinished.filter((card) => card.reason === "tip_not_confirmed").length;
  return `${unfinished.length} delivery card${unfinished.length === 1 ? "" : "s"} still need${unfinished.length === 1 ? "s" : ""} the tip put on before Payarc settles (${list}).`
    + (waiting ? " Payarc has not confirmed a tip yet — Close out the day checks it again." : " Enter the tips below and press Close out the day.");
}

/** The close out note line kept on file when a manager closes out anyway. */
export function closedAnywayNote(unfinished: UnfinishedDeliveryCard[]) {
  return `Closed out with ${unfinished.length} delivery tip${unfinished.length === 1 ? "" : "s"} not on the card: ${unfinished.map(ticket).join(", ")}.`;
}
