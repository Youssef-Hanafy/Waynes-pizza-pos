"use client";

import { FormEvent, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PosAddressInput } from "@/components/checkout/google-address-input";
import { blankAddress } from "@/lib/orders/drafts";
import { formatPhone } from "@/lib/phone/normalize";
import { posCustomerSchema, type PosCustomer } from "@/lib/pos/schemas";

/** The customer who already has this phone number, if any. */
async function findByPhone(digits: string): Promise<PosCustomer | null> {
  const ten = digits.slice(-10);
  try {
    const response = await fetch(`/api/pos/customers?q=${encodeURIComponent(ten)}`, { cache: "no-store", signal: AbortSignal.timeout(8000) });
    const parsed = posCustomerSchema.array().safeParse(response.ok ? await response.json() : null);
    if (!parsed.success) return null;
    return parsed.data.find((candidate) => candidate.phone.replace(/\D/g, "").endsWith(ten)) ?? null;
  } catch {
    return null;
  }
}

/**
 * Create or edit a customer from the POS (§14).  Used by the phone screen's
 * "Create customer + start order" and by the Customers section.  Nothing is
 * saved until a person presses the button (§33).
 *
 * Only the phone number is needed — names, email and address are all
 * optional so a rushed call never gets stuck here (owner, 2026-10-11).
 */
export function CustomerForm({ customer, initialPhone = "", initialName = "", submitLabel, onSaved, onCancel, secondary }: {
  customer?: PosCustomer | null;
  initialPhone?: string;
  /** A new caller's caller ID name, so it is saved without typing (owner, 2026-10-27). */
  initialName?: string;
  submitLabel: string;
  onSaved: (customer: PosCustomer) => void;
  onCancel?: () => void;
  /** A second save button, e.g. "Save only" next to "Save + start order". */
  secondary?: { label: string; onSaved: (customer: PosCustomer) => void };
}) {
  const [firstName, setFirstName] = useState(customer?.first_name ?? initialName);
  const [lastName, setLastName] = useState(customer?.last_name ?? "");
  const [phone, setPhone] = useState(customer ? formatPhone(customer.phone) : formatPhone(initialPhone, ""));
  const [email, setEmail] = useState(customer?.email ?? "");
  const [extraPhone, setExtraPhone] = useState("");
  const [address, setAddress] = useState(blankAddress);
  const [addressChanges, setAddressChanges] = useState<Record<string, typeof address | null>>({});
  const changeAddress = (id: string, value: typeof address | null | undefined) => {
    setAddressChanges((current) => {
      const next = { ...current };
      if (value === undefined) delete next[id];
      else next[id] = value;
      return next;
    });
  };
  const [showAddress, setShowAddress] = useState(!customer);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const useSecondary = useRef(false);
  const errorRef = useRef<HTMLParagraphElement | null>(null);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const digits = phone.replace(/\D/g, "");
    if (!(digits.length === 10 || (digits.length === 11 && digits.startsWith("1")))) { setError("Enter the 10-digit phone number — it's the only thing needed to save a customer."); return; }
    const done = useSecondary.current && secondary ? secondary.onSaved : onSaved;
    useSecondary.current = false;
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/pos/customers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          customer_id: customer?.id ?? "", first_name: firstName, last_name: lastName, phone, email,
          extra_phone: extraPhone, address: address.address1.trim() ? address : undefined,
          address_changes: customer?.addresses.flatMap((saved) => saved.id in addressChanges
            ? [{ id: saved.id, updated_at: saved.updated_at, address: addressChanges[saved.id] }]
            : []),
        }),
        signal: AbortSignal.timeout(12_000),
      });
      const body: unknown = await response.json().catch(() => null);
      // Already a customer with this number (saved a moment ago, or a second tap):
      // carry on with that customer instead of stopping (owner, 2026-10-11).
      if (response.status === 409 && !customer) {
        const existing = await findByPhone(digits);
        if (existing && address.address1.trim()) {
          // Keep the address that was just typed: add it to that customer.
          const again = await fetch("/api/pos/customers", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ customer_id: existing.id, first_name: firstName || existing.first_name, last_name: lastName || existing.last_name, phone, email, extra_phone: extraPhone, address }),
            signal: AbortSignal.timeout(12_000),
          });
          const updated = posCustomerSchema.safeParse(again.ok ? await again.json().catch(() => null) : null);
          done(updated.success ? updated.data : existing);
          return;
        }
        if (existing) { done(existing); return; }
      }
      const parsed = posCustomerSchema.safeParse(body);
      if (!response.ok || !parsed.success) throw new Error(body && typeof body === "object" && "error" in body ? String(body.error) : "The customer could not be saved.");
      done(parsed.data);
    } catch (saveError) {
      setError(saveError instanceof TypeError ? "No connection. The customer was not saved." : saveError instanceof Error ? saveError.message : "The customer could not be saved.");
      window.setTimeout(() => errorRef.current?.scrollIntoView({ block: "center", behavior: "smooth" }), 0);
    } finally { setBusy(false); }
  }

  return <form className="grid gap-3" onSubmit={save}>
    <div className="grid gap-3 sm:grid-cols-2">
      <Input autoFocus id="cf-first" label="First name (optional)" onChange={(e) => setFirstName(e.target.value)} value={firstName} />
      <Input id="cf-last" label="Last name (optional)" onChange={(e) => setLastName(e.target.value)} value={lastName} />
      <Input inputMode="tel" id="cf-phone" label="Phone" onChange={(e) => setPhone(e.target.value)} type="tel" value={phone} />
      <Input id="cf-email" label="Email (optional)" onChange={(e) => setEmail(e.target.value)} type="text" inputMode="email" value={email} />
      <Input hint="A second number they call from, such as a work or home line." inputMode="tel" id="cf-extra" label="Another number (optional)" onChange={(e) => setExtraPhone(e.target.value)} type="tel" value={extraPhone} />
    </div>
    {customer?.addresses.map((saved) => {
      const draft = addressChanges[saved.id];
      return <fieldset className="grid gap-3 rounded-xl border border-wayne-border p-3" key={saved.id}>
        <legend className="px-1 text-sm font-black">{saved.is_default ? "Default address" : "Saved address"}</legend>
        {draft ? <AddressFields address={draft} id={saved.id} required setAddress={(value) => changeAddress(saved.id, value)} />
          : <p className={draft === null ? "line-through text-wayne-muted" : ""}>{saved.address1}{saved.address2 ? `, ${saved.address2}` : ""} · {saved.city}, {saved.state} {saved.postal_code}</p>}
        <div className="flex gap-2">
          {draft === undefined
            ? <Button onClick={() => changeAddress(saved.id, saved)} size="sm" type="button" variant="secondary">Edit address</Button>
            : <Button onClick={() => changeAddress(saved.id, undefined)} size="sm" type="button" variant="secondary">{draft === null ? "Undo removal" : "Undo edit"}</Button>}
          {draft !== null ? <Button onClick={() => changeAddress(saved.id, null)} size="sm" type="button" variant="ghost">Remove address</Button> : <span className="self-center text-sm">Removed when you save</span>}
        </div>
      </fieldset>;
    })}
    {showAddress ? <fieldset className="grid gap-3 rounded-xl border border-wayne-border p-3">
      <legend className="px-1 text-sm font-black">{customer ? "Add an address" : "Address (optional)"}</legend>
      <AddressFields address={address} id="cf" setAddress={setAddress} />
    </fieldset> : <Button onClick={() => setShowAddress(true)} size="sm" type="button" variant="ghost">+ Add an address</Button>}
    {error ? <p aria-live="polite" className="rounded-xl bg-wayne-alert-soft p-3 text-sm font-bold text-wayne-alert" ref={errorRef}>{error}</p> : null}
    <div className="flex flex-wrap gap-2">
      <Button disabled={busy} onClick={() => { useSecondary.current = false; }} size="lg" type="submit">{busy ? "Saving…" : submitLabel}</Button>
      {secondary ? <Button disabled={busy} onClick={() => { useSecondary.current = true; }} size="lg" type="submit" variant="secondary">{secondary.label}</Button> : null}
      {onCancel ? <Button onClick={onCancel} size="lg" type="button" variant="secondary">Cancel</Button> : null}
    </div>
  </form>;
}

function AddressFields({ address, id, required = false, setAddress }: {
  address: ReturnType<typeof blankAddress>;
  id: string;
  required?: boolean;
  setAddress: (value: ReturnType<typeof blankAddress>) => void;
}) {
  return <>
    <PosAddressInput id={id + "-address1"} label="Street address" name={id + "-address1"} required={required} onAddressSelect={(selected) => setAddress({ ...address, ...selected })} onChange={(address1) => setAddress({ ...address, address1 })} value={address.address1} />
    <div className="grid gap-3 sm:grid-cols-[1fr_1fr_6rem_7rem]">
      <Input id={id + "-address2"} label="Unit" onChange={(e) => setAddress({ ...address, address2: e.target.value })} value={address.address2} />
      <Input id={id + "-city"} label="City" onChange={(e) => setAddress({ ...address, city: e.target.value })} value={address.city} />
      <Input id={id + "-state"} label="State" onChange={(e) => setAddress({ ...address, state: e.target.value })} value={address.state} />
      <Input id={id + "-zip"} label="ZIP" onChange={(e) => setAddress({ ...address, postal_code: e.target.value })} value={address.postal_code} />
    </div>
    <Input id={id + "-instructions"} label="Delivery instructions" onChange={(e) => setAddress({ ...address, delivery_instructions: e.target.value })} value={address.delivery_instructions} />
  </>;
}
