import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { RewardsButton, RewardsExperience } from "../src/components/site/rewards-experience";
import { CheckoutClient } from "../src/app/checkout/checkout-client";
import { OrderMenuClient } from "../src/app/menu/order-menu-client";
import { useEffect, useState } from "react";
import { DayOrdersScreen } from "../src/app/pos/day-orders-screen";
import { CustomerScreen } from "../src/app/pos/display/customer-screen";
import { startCustomerDisplayLink } from "../src/stores/customer-display-link";
import { createRoot } from "react-dom/client";
import { PaymentPrompt, PaymentsScreen } from "../src/app/pos/payments-screen";
import { PosItemDialog } from "../src/app/pos/item-dialog";
import { publicMenuItemSchema } from "../src/lib/menu/schemas";
import { openOrderSchema } from "../src/lib/orders/status";
const id = (n: number) => `7d000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const group = { id: id(3), name: "One Topping Pizza – Topping", customer_label: "Toppings", min_select: 1, max_select: 20, required: true, allow_quantities: true, size_rules: [{ variant_name: "", included_count: 1, max_portions: 20, extra_each_cents: null }], choices: [{ id: id(4), name: "Pepperoni", price_delta_cents: 200, default_selected: false, variant_prices: [] }] };
const item = publicMenuItemSchema.parse({ id: id(2), name: "One Topping Pizza", description: "", image_path: null, image_alt: "", base_price_cents: 1000, included_count_label: "", sold_out: false, featured: false, available_days: [0,1,2,3,4,5,6], available_start: null, available_end: null, variants: [], pos_auto_add: true, modifier_groups: [group, { ...group, id: id(5), name: "Extras", customer_label: "Extras", required: false, min_select: 0, size_rules: [], choices: [{ id: id(6), name: "Croutons", price_delta_cents: 150, default_selected: false, variant_prices: [] }] }] });
const order = openOrderSchema.parse({ id: id(1), order_number: "W000001", daily_number: 1, customer_name: "Split test", fulfillment_type: "pickup", source: "pos", status: "placed", payment_method: "cash", payment_status: "unpaid", total_cents: 3000, paid_cents: 0, placed_at: "2026-11-02T12:00:00Z", promised_at: null, ready_at: null, is_test: true });
function Fixture() {
  const [done, setDone] = useState<unknown>(null);
  const [today, setToday] = useState(false);
  const [paymentOrder, setPaymentOrder] = useState<string | null>(null);
  const reader = ["/reader", "/reader-payments"].includes(location.pathname);
  useEffect(() => { if (reader) return startCustomerDisplayLink(); }, [reader]);
  if (location.pathname === "/stuck-order") return <>
    <button type="button" onClick={() => { setToday(true); setPaymentOrder(null); }}>Today’s Orders</button>
    {paymentOrder ? <PaymentsScreen initialOrderId={paymentOrder} keyedCardConfig={null} timeZone="America/New_York" />
      : today ? <DayOrdersScreen timeZone="America/New_York" onPay={setPaymentOrder} /> : null}
  </>;
  if (location.pathname === "/reader-payments") return <PaymentsScreen initialOrderId={order.id} keyedCardConfig={null} timeZone="America/New_York" />;
  if (location.pathname === "/tablet") return <CustomerScreen storeName="Wayne's Pizza" />;
  if (location.pathname === "/modifiers") return <><PosItemDialog initialLine={null} item={item} onAdd={setDone} onClose={() => {}} /><output>{done ? JSON.stringify(done) : ""}</output></>;
  if (location.pathname === "/rewards") {
    return <PathnameContext.Provider value="/rewards">
      <RewardsButton>Join rewards</RewardsButton>
      <RewardsExperience delayMs={15_000} />
    </PathnameContext.Provider>;
  }
  if (["/online-notes", "/online-payarc", "/online-tip", "/menu-notes"].includes(location.pathname)) {
    const customTips = location.pathname === "/online-tip";
    const router = { bfcacheId: "fixture", back() {}, forward() {}, refresh() {}, hmrRefresh() {}, push() {}, replace() {}, prefetch: async () => {} };
    const menu = [{ id: id(10), name: "Pizza", description: "", image_path: null, image_alt: "", items: [item] }];
    return <AppRouterContext.Provider value={router}>{location.pathname !== "/menu-notes"
      ? <CheckoutClient customTipsEnabled={customTips} fulfillment="pickup" menu={menu} paymentConfig={location.pathname === "/online-payarc" ? { provider: "payarc", client_id: "public-client", environment: "sandbox", online_card_enabled: true } : null} settings={{ delivery_enabled: true, delivery_fee_cents: 200, delivery_minimum_cents: 0, pickup_enabled: true, pickup_minimum_cents: 0, suggested_tip_percentages: customTips ? [20] : [], tax_rate_basis_points: 700, test_ordering_enabled: true, tips_enabled: customTips }} />
      : <OrderMenuClient menu={menu} initialFulfillment="pickup" orderingOpen pickupEnabled deliveryEnabled timezone="America/New_York" initialItemId={item.id} pickupMinutes={20} deliveryMinutes={40} />}</AppRouterContext.Provider>;
  }
  const originalCard = location.pathname === "/online-extra";
  const payarc = location.pathname === "/payarc" || originalCard;
  return <><PaymentPrompt keyedCardConfig={payarc ? { provider: "payarc", client_id: "public-client", environment: "sandbox", online_card_enabled: true } : null} onFinished={setDone} onPayLater={() => {}} order={originalCard ? { ...order, source: "online", is_test: false, total_cents: 3535, paid_cents: 3000 } : payarc || reader ? { ...order, is_test: false } : order} /><output>{done ? "Finished" : "Order open"}</output></>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
