export type SpecialAvailability = {
  special_pickup: boolean;
  special_delivery: boolean;
  special_online: boolean;
  sold_out: boolean;
};

export function SpecialChannels({ initial }: { initial?: SpecialAvailability }) {
  return (
    <fieldset className="flex flex-wrap gap-x-5 gap-y-2 text-sm md:col-span-full">
      <legend className="mb-2 font-bold">Availability</legend>
      <label className="flex items-center gap-2"><input defaultChecked={initial?.special_pickup ?? true} name="special_pickup" type="checkbox" /> Pickup (POS)</label>
      <label className="flex items-center gap-2"><input defaultChecked={initial?.special_delivery ?? false} name="special_delivery" type="checkbox" /> Delivery (POS)</label>
      <label className="flex items-center gap-2"><input defaultChecked={initial?.special_online ?? false} name="special_online" type="checkbox" /> Online ordering</label>
      {initial ? <label className="flex items-center gap-2"><input defaultChecked={initial.sold_out} name="sold_out" type="checkbox" /> Sold out</label> : null}
    </fieldset>
  );
}
