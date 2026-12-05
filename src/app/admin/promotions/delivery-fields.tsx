"use client";

import { useState } from "react";
import { Input } from "@/components/ui/input";
import type { BundleChoice, BundleItem, Promotion } from "@/lib/promotions/schemas";

type Group = { id: string; name: string };
const select = "min-h-11 rounded-lg border border-wayne-border bg-white px-3 font-normal";
const emptyPart: BundleItem = { menu_item_id: "", variant_id: null, quantity: 1 };
const partValue = (part: BundleItem) => part.menu_item_id ? `${part.menu_item_id}/${part.variant_id || ""}` : "";

export function PromotionPriceFields({ promotion, choices }: { promotion?: Promotion; choices: BundleChoice[] }) {
  const key = promotion?.id ?? "new";
  const [kind, setKind] = useState(promotion?.bundle_items?.length ? "bundle" : promotion?.discount_type ?? "percent");
  const [parts, setParts] = useState<BundleItem[]>(promotion?.bundle_items || [emptyPart, emptyPart]);

  return (
    <>
      <label className="grid gap-2 text-sm font-semibold" htmlFor={`type-${key}`}>
        Offer type
        <select className={select} value={kind} id={`type-${key}`} name="discount_type"
          onChange={(event) => setKind(event.target.value as "percent" | "fixed" | "bundle")}>
          {promotion?.code !== "WELCOME450" && <option value="percent">Percentage off</option>}
          <option value="fixed">Dollar amount off</option>
          {promotion?.code !== "WELCOME450" && <option value="bundle">Bundle at a set price</option>}
        </select>
      </label>
      <Input defaultValue={promotion ? promotion.discount_value / 100 : ""} id={`amount-${key}`}
        label={kind === "bundle" ? "Bundle price ($)" : kind === "percent" ? "Percentage off (%)" : "Dollars off ($)"}
        min="0.01" name="discount_amount" required step="0.01" type="number" />
      {kind === "bundle" && (
        <fieldset className="grid gap-3 rounded-xl border border-wayne-border p-4 md:col-span-3">
          <legend className="px-1 text-sm font-black">Bundle items</legend>
          <p className="text-sm text-wayne-muted">Choose the items and sizes included in one bundle. Paid extras and additional items keep their usual prices.</p>
          {parts.map((part, index) => {
            const value = partValue(part);
            return <div key={index} className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_7rem_auto]">
              <label className="grid gap-2 text-sm font-semibold">
                Item {index + 1}
                <select className={select} required value={value} onChange={(event) => {
                  const [item, variant] = event.target.value.split("/");
                  setParts(parts.map((row, position) => position === index
                    ? { ...row, menu_item_id: item || "", variant_id: variant || null } : row));
                }}>
                  <option value="">Choose an item or size</option>
                  {value && !choices.some((choice) => partValue({ menu_item_id: choice.itemId, variant_id: choice.variantId, quantity: 1 }) === value) &&
                    <option value={value}>Previously selected item is unavailable</option>}
                  {choices.map((choice) => {
                    const id = `${choice.itemId}/${choice.variantId || ""}`;
                    return <option key={id} value={id}>{choice.name}</option>;
                  })}
                </select>
              </label>
              <label className="grid gap-2 text-sm font-semibold">
                Quantity
                <input className={select} type="number" min="1" max="20" step="1" required value={part.quantity || ""}
                  onChange={(event) => setParts(parts.map((row, position) => position === index
                    ? { ...row, quantity: Number(event.target.value) } : row))} />
              </label>
              {parts.length > 2 && <button type="button" className="min-h-11 px-3 text-sm font-semibold"
                onClick={() => setParts(parts.filter((_, position) => position !== index))}>Remove</button>}
            </div>;
          })}
          <input type="hidden" name="bundle_items" value={JSON.stringify(parts)} />
          {parts.length < 10 && <button type="button" className="justify-self-start font-semibold underline"
            onClick={() => setParts([...parts, emptyPart])}>Add bundle item</button>}
        </fieldset>
      )}
    </>
  );
}

export function PromotionDeliveryFields({ promotion, groups }: { promotion?: Promotion; groups: Group[] }) {
  const key = promotion?.id ?? "new";
  const [delivery, setDelivery] = useState(promotion?.delivery ?? "publish");
  const [active, setActive] = useState(promotion?.active ?? true);
  const automatic = delivery === "segment_entered";
  const welcome = promotion?.code === "WELCOME450";
  const savedGroup = promotion?.audience_segment_id;
  const [groupId, setGroupId] = useState(savedGroup ?? "");
  const groupIsUnavailable = savedGroup && !groups.some((group) => group.id === savedGroup);

  return (
    <fieldset className="grid gap-4 rounded-xl border border-wayne-border p-4 md:col-span-3 md:grid-cols-3">
      <legend className="px-1 text-sm font-black">Availability and texting</legend>
      {!welcome && <>
        <label className="grid gap-2 text-sm font-semibold" htmlFor={`delivery-${key}`}>
          CRM text trigger
          <select className={select} value={delivery} id={`delivery-${key}`} name="delivery" onChange={(event) => {
            const next = event.target.value as Promotion["delivery"];
            if (!promotion && next === "segment_entered") setActive(false);
            setDelivery(next);
          }}>
            <option value="publish">Manually when I queue the text</option>
            <option value="segment_entered">When a customer joins the selected group</option>
          </select>
        </label>
        <label className="grid gap-2 text-sm font-semibold" htmlFor={`group-${key}`}>
          Customer group for texts
          <select className={select} value={groupId} onChange={(event) => setGroupId(event.target.value)} id={`group-${key}`}
            name="audience_segment_id" required={automatic}>
            <option value="">{automatic ? "Choose a customer group" : "All Rewards members"}</option>
            {groupIsUnavailable && <option value={savedGroup} disabled>Saved group is unavailable</option>}
            {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
        </label>
      </>}
      <input name="crm_event_name" type="hidden" value={promotion?.crm_event_name ?? ""} />
      <div className="grid gap-2">
        {!welcome && <label className="flex items-center gap-2 text-sm font-semibold">
          <input defaultChecked={!(promotion?.private ?? false)} disabled={Boolean(groupId)} name="show_on_deals" type="checkbox" />
          Show on the public deals page
        </label>}
        <label className="flex items-center gap-2 text-sm font-semibold">
          <input defaultChecked={promotion?.members_only ?? false} name="members_only" type="checkbox" />
          Rewards members only
        </label>
        <label className="flex items-center gap-2 text-sm font-semibold">
          <input checked={active} onChange={(event) => setActive(event.target.checked)} name="active" type="checkbox" />
          Active
        </label>
      </div>
    </fieldset>
  );
}

export function CopyPromotionCode({ code }: { code: string }) {
  const [feedback, setFeedback] = useState("");
  return <div className="flex items-center gap-2">
    <button type="button" className="min-h-11 rounded-xl border border-wayne-border px-4 text-sm font-bold"
      aria-label={`Copy code ${code}`} onClick={async () => {
        try {
          await navigator.clipboard.writeText(code);
          setFeedback("Copied");
        } catch {
          setFeedback("Select and copy the code above.");
        }
      }}>Copy code</button>
    <span role="status" className="text-sm text-wayne-muted">{feedback}</span>
  </div>;
}
