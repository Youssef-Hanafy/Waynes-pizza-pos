import { expect,test } from '@playwright/test';
import { CART_STORAGE_KEY } from '../src/lib/orders/cart';
const ids=['418c30cc-344c-4200-917d-0d60c183c77c','5677ccf0-ba1d-41a1-8382-473233f61ea9'];
for(const [index,name] of ['Cheeseburger Dinner','Gyro Dinner'].entries()) {
  test(`${name}: save through actual admin action, reload, POS add and database charge`,async({page})=>{
    await page.goto(`/admin/menu/items/${ids[index]}`);
    await page.getByRole('textbox',{name:'Item price ($)',exact:true}).fill('14.25');
    await page.getByRole('button',{name:'Save menu item',exact:true}).click();
    await expect(page).toHaveURL(/admin\/menu\?saved=1/);
    await page.goto(`/admin/menu/items/${ids[index]}`);
    await page.getByRole('button',{name:'Save prices only',exact:true}).click();
    await expect(page.getByText('Prices saved to the database.',{exact:true})).toBeVisible();
    await page.reload();await expect(page.getByRole('textbox',{name:'Item price ($)',exact:true})).toHaveValue('14.25');
    await page.goto(`/pos/${ids[index]}`);
    await expect(page.getByRole('button',{name:/Add to ticket.*14.25/})).toBeVisible();
    await page.getByRole('button',{name:/Add to ticket/}).click();
    await expect(page.getByRole('status')).toHaveText('Database order price: 1425');
    await page.evaluate(()=>localStorage.setItem('wayne-order-details-v1',JSON.stringify({fulfillment:'pickup',first_name:'Synthetic'})));
    await page.goto('/menu');
    const card=page.locator('article').filter({hasText:name});
    await expect(card.getByText('$14.25',{exact:true})).toBeVisible();
    await card.getByRole('button',{name:'Customize & add'}).click();
    await expect(page.getByRole('dialog').getByRole('button',{name:/Add.*14.25/})).toBeVisible();
    await page.getByRole('dialog').getByRole('button',{name:/Add.*14.25/}).click();
  });
}
test('database failure keeps the typed draft and never confirms success; stale register cannot roll back a save',async({browser})=>{
  const a=await browser.newPage(),b=await browser.newPage();
  const path=`/admin/menu/items/${ids[0]}`;
  await a.goto(path);await b.goto(path);
  await a.request.post('http://127.0.0.1:3107/api/control');
  await a.getByRole('textbox',{name:'Item price ($)',exact:true}).fill('14.26');
  await a.getByRole('button',{name:'Save prices only',exact:true}).click();
  await expect(a.getByRole('main').getByRole('alert')).toHaveText('Injected database write failure');
  await expect(a.getByRole('textbox',{name:'Item price ($)',exact:true})).toHaveValue('14.26');
  await expect(a.getByText('Prices saved to the database.',{exact:true})).not.toBeVisible();
  await a.getByRole('textbox',{name:'Item price ($)',exact:true}).fill('14.25');
  await a.getByRole('button',{name:'Save prices only',exact:true}).click();
  await expect(a.getByText('Prices saved to the database.',{exact:true})).toBeVisible();
  // A failure after a successful save must not leave the old success notice.
  await a.request.post('http://127.0.0.1:3107/api/control');
  await a.getByRole('textbox',{name:'Item price ($)',exact:true}).fill('14.26');
  await expect(a.getByText('Prices saved to the database.',{exact:true})).not.toBeVisible();
  await a.getByRole('button',{name:'Save prices only',exact:true}).click();
  await expect(a.getByRole('main').getByRole('alert')).toHaveText('Injected database write failure');
  await expect(a.getByRole('textbox',{name:'Item price ($)',exact:true})).toHaveValue('14.26');
  await expect(a.getByText('Prices saved to the database.',{exact:true})).not.toBeVisible();
  await b.getByRole('textbox',{name:'Item price ($)',exact:true}).fill('13.50');
  await b.getByRole('button',{name:'Save prices only',exact:true}).click();
  await expect(b.getByRole('main').getByRole('alert')).toContainText('another register');
  await b.reload();await expect(b.getByRole('textbox',{name:'Item price ($)',exact:true})).toHaveValue('14.25');
  await a.close();await b.close();
});

test('adds a new size and saves its price through the item editor', async ({ page }) => {
  const path = `/admin/menu/items/${ids[1]}`;
  await page.goto(path);
  await page.getByRole('link', { name: 'Manage sizes' }).click();
  await page.getByRole('button', { name: 'Add size', exact: true }).click();
  await page.getByRole('textbox', { name: 'Size name' }).fill('Party');
  await page.getByRole('textbox', { name: 'Size price ($)' }).fill('24.50');
  await expect(page.getByRole('button', { name: 'Save prices only' })).toBeDisabled();
  await page.getByRole('button', { name: 'Save menu item' }).click();
  await expect(page).toHaveURL(/admin\/menu\?saved=1/);
  await page.goto(path);
  await expect(page.getByRole('textbox', { name: 'Size name' })).toHaveValue('Party');
  await expect(page.getByRole('textbox', { name: 'Size price ($)' })).toHaveValue('24.50');
});


test('a delivery-only Deal switches an existing pickup cart to delivery', async ({ page }) => {
  await page.goto('/offers');
  await page.evaluate(({ menuItemId, cartKey }) => {
    localStorage.setItem('wayne-order-details-v1', JSON.stringify({
      fulfillment: 'pickup', first_name: 'Test', last_name: 'Customer',
    }));
    localStorage.setItem(cartKey, JSON.stringify([{
      line_id: '2f9d67cc-a338-4ac2-8aa7-3fa72a2c287f', menu_item_id: menuItemId,
      variant_id: null, quantity: 1, modifiers: [], special_instructions: '',
    }]));
  }, { menuItemId: ids[0], cartKey: CART_STORAGE_KEY });
  const both = page.locator('article').filter({ hasText: 'Both methods deal fixture' });
  await expect(both.getByRole('link', { name: 'Order for pickup' })).toHaveAttribute('href', /fulfillment=pickup/);
  await expect(both.getByRole('link', { name: 'Order for delivery' })).toHaveAttribute('href', /fulfillment=delivery/);
  const only = page.locator('article').filter({ hasText: 'Delivery deal fixture' });
  await expect(only.getByRole('link', { name: 'Order for pickup' })).toHaveCount(0);
  await only.getByRole('link', { name: 'Order for delivery' }).click();

  await expect(page).toHaveURL(/fulfillment=delivery/);
  const address = page.getByRole('dialog');
  await expect(address.getByRole('heading', { name: 'Where are we bringing it?' })).toBeVisible();
  await expect(address.getByLabel('First name')).toHaveValue('Test');
  await address.getByPlaceholder('123 West Boylston St').fill('1 Test St');
  await address.getByLabel('City').fill('Worcester');
  await address.getByLabel('State').fill('MA');
  await address.getByLabel('ZIP').fill('01604');
  await address.getByRole('button', { name: 'Start my order' }).click();

  const deal = page.getByRole('dialog');
  await expect(deal.getByRole('heading', { name: 'Delivery deal fixture' })).toBeVisible();
  await deal.getByRole('button', { name: /Add.*18.99/ }).click();
  const cart = page.locator('#cart');
  await expect(cart.getByText('Cheeseburger Dinner', { exact: true })).toBeVisible();
  await expect(cart.getByText('Delivery deal fixture', { exact: true })).toBeVisible();
  await expect(cart.getByRole('link', { name: 'Continue to checkout' })).toHaveAttribute('href', '/checkout?fulfillment=delivery');
});

test('delivery address and cart survive returning to the menu through the header', async ({ page }) => {
  await page.goto('/menu?fulfillment=delivery');
  const address = page.getByRole('dialog');
  await address.getByLabel('First name').fill('Test');
  await address.getByPlaceholder('123 West Boylston St').fill('1 Test St');
  await address.getByLabel('City').fill('Grafton');
  await address.getByLabel('State').fill('MA');
  await address.getByLabel('ZIP').fill('01519');
  await address.getByRole('button', { name: 'Start my order' }).click();
  const item = page.locator('article').filter({ hasText: 'Cheeseburger Dinner' });
  await item.getByRole('button', { name: 'Customize & add' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Add/ }).click();
  await page.getByRole('link', { name: 'Offers', exact: true }).click();
  await expect(page).toHaveURL(/\/offers$/);
  await page.goto('/menu');
  await expect(page.getByRole('button', { name: 'Delivery', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.order-gate-summary')).toContainText('1 Test St');
  const checkout = page.locator('#cart').getByRole('link', { name: 'Continue to checkout' });
  await expect(checkout).toHaveAttribute('href', '/checkout?fulfillment=delivery');
  await page.getByRole('link', { name: 'Cart', exact: true }).click();
  await expect(checkout).toHaveAttribute('href', '/checkout?fulfillment=delivery');
});

test('closing the address prompt keeps delivery until pickup is explicitly selected', async ({ page }) => {
  await page.goto('/menu?fulfillment=delivery');
  const address = page.getByRole('dialog');
  const heading = address.getByRole('heading', { name: 'Where are we bringing it?' });
  await expect(heading).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(address).toBeHidden();
  await expect(page).toHaveURL(/fulfillment=delivery$/);
  await expect(page.getByRole('button', { name: 'Delivery', exact: true })).toHaveAttribute('aria-pressed', 'true');

  await page.reload();
  await expect(heading).toBeVisible();
  await address.getByRole('button', { name: 'Switch to pickup' }).click();
  await expect(page).toHaveURL(/fulfillment=pickup$/);
  await expect(address.getByRole('heading', { name: 'Who’s picking it up?' })).toBeVisible();
});
