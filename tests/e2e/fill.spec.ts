// SPDX-License-Identifier: GPL-3.0-only
// Faster unlock and filling forms (mockups fill-unlock, picks 1A, 2A, 3A): the PIN typed in the locked in-page menu,
// one login filled straight after the unlock, and cards and addresses filled into checkout and shipping forms,
// including card boxes in a payment company's frames from another site (asked once per shop).
import type { Page } from '@playwright/test';
import { CORPUS_PORT, e2eCreds } from './accounts';
import { expect, test } from './fixtures';
import { finishFirstRun, shot, signIn, signOut, watchErrors } from './helpers';
import { clickIcon, createItems, deleteItems, gone, icons, surface, tabIdOf } from './inpage-helpers';

test.describe.configure({ mode: 'serial' });

const creds = e2eCreds();
const errors: string[] = [];
const RUN = `F${Date.now().toString(36)}`;
const LEFTOVERS = /^F[0-9a-z]{8} /;
const PIN = '246810';
const C = (f: string) => `http://corpus.lw.test:${CORPUS_PORT}/${f}`;
// Hosts no other spec saves logins for (each is its own site under .test), so the menu lists only these.
const ONE = `http://pinone-2fa.test:${CORPUS_PORT}/stacked.html`;
const TWO = `http://pintwo-2fa.test:${CORPUS_PORT}/stacked.html`;

test.beforeAll(async ({ popup, ctx }) => {
  await deleteItems(LEFTOVERS);
  const login = (host: string, username: string) => ({ username, password: `${username}-Pa55`, totp: null, uris: [{ uri: `http://${host}:${CORPUS_PORT}`, match: 1 }] });
  await createItems([
    { type: 3, name: `${RUN} Visa`, card: { cardholderName: 'Alex Rivera', brand: 'Visa', number: '4242424242424242', expMonth: '8', expYear: '2031', code: '123' } },
    { type: 3, name: `${RUN} Old`, card: { cardholderName: 'Alex Rivera', brand: 'Mastercard', number: '5555555555554444', expMonth: '1', expYear: '2020', code: '999' } },
    { type: 4, name: `${RUN} Home`, identity: { firstName: 'Alex', lastName: 'Rivera', address1: '120 Ocean Drive', address2: 'Apt 4', city: 'Miami', state: 'FL', postalCode: '33139', country: 'US', email: 'alex@example.com', phone: '305-555-0100' },
      fields: [
        { name: 'Date of birth', value: '1988-03-14', type: 0 },
        { name: 'Gender', value: 'Male', type: 0 },
        { name: 'Job title', value: 'Product lead', type: 0 },
        { name: 'Suffix', value: 'Jr.', type: 0 },
      ],
    },
    { type: 1, name: `${RUN} One`, login: login('pinone-2fa.test', 'solo') },
    { type: 1, name: `${RUN} Two a`, login: login('pintwo-2fa.test', 'first') },
    { type: 1, name: `${RUN} Two b`, login: login('pintwo-2fa.test', 'second') },
  ]);
  await signOut(() => popup());
  for (const x of ctx.pages()) if (x.url().startsWith('chrome-extension://')) await x.close();
  const p0 = await ctx.newPage();
  await p0.goto(C('stacked.html'));
  const p = await popup(p0);
  watchErrors(p, errors);
  await signIn(p, creds.main.email, creds.main.password);
  await finishFirstRun(p);
  await p.close();
  await p0.close();
});

test.afterAll(async ({ popup }) => {
  // Leave the account and the settings as the other spec files expect them.
  const p = await popup();
  await p.evaluate(async () => {
    await chrome.runtime.sendMessage({ type: 'setSettings', data: { cardFrames: {}, pinInMenu: true } });
    await chrome.runtime.sendMessage({ type: 'setPin', data: { pin: null } });
  });
  await p.close();
  await deleteItems(LEFTOVERS);
  if (errors.length) console.log('console errors:\n' + errors.join('\n'));
  expect(errors, 'console errors').toEqual([]);
});

async function page(ctx: import('@playwright/test').BrowserContext, url: string): Promise<Page> {
  const p = await ctx.newPage();
  watchErrors(p, errors);
  await p.setViewportSize({ width: 1100, height: 900 });
  await p.goto(url);
  return p;
}

/** Type the run's id in the menu's filter (the account holds other specs' cards too) and wait for our rows. */
async function filterRun(m: import('@playwright/test').Frame, rows: number) {
  await m.locator('.m-top input').fill(RUN);
  await expect(m.locator('.m-row')).toHaveCount(rows);
}

async function clickPaymentIcon(p: Page, frame: import('@playwright/test').Frame) {
  const root = frame.locator('html');
  await p.bringToFront();
  await (await frame.frameElement()).scrollIntoViewIfNeeded();
  await expect.poll(async () => (await icons(p, frame)).length).toBe(1);
  const [icon] = await icons(p, frame);
  const rect = (await root.boundingBox())!;
  await root.click({ position: { x: icon!.x + icon!.w / 2 - rect.x, y: icon!.y + icon!.h / 2 - rect.y } });
}

async function lock(popup: (t?: Page) => Promise<Page>) {
  const s = await popup();
  await s.click('button[aria-label="Lock"]');
  // The locked popup: PIN boxes when a PIN is set, else the master password.
  await s.waitForSelector('.pin input, #go');
  await s.close();
}

test('checkout: the card number field opens the cards, expired last; Enter fills number, name, expiry and code', async ({ ctx }) => {
  const p = await page(ctx, C('checkout.html'));
  // Icons: the shipping name and street, the card number and the name on the card. The email is no sign-in.
  await expect.poll(async () => (await icons(p)).length).toBe(4);
  const em = (await p.locator('#email').boundingBox())!;
  expect((await icons(p)).some((i) => i.y >= em.y && i.y <= em.y + em.height)).toBe(false);
  await clickIcon(p, '#cc');
  const m = await surface(p, 'menu');
  await expect(m.locator('.m-top input')).toHaveAttribute('placeholder', 'Filter cards');
  await expect(m.locator('.m-sec')).toHaveText('Cards');
  await filterRun(m, 2);
  await expect(m.locator('.m-row').nth(0)).toContainText(`${RUN} Visa`);
  await expect(m.locator('.m-row').nth(0)).toContainText('08/31');
  await expect(m.locator('.m-row').nth(1)).toContainText('expired');
  await shot(p, 'fill-card-menu-light', 1);
  await m.locator('.m-top input').press('Enter');
  await expect(p.locator('#cc')).toHaveValue('4242424242424242');
  await expect(p.locator('#ccname')).toHaveValue('Alex Rivera');
  await expect(p.locator('#exp')).toHaveValue('08 / 31');
  await expect(p.locator('#cvc')).toHaveValue('123');
  await expect.poll(() => gone(p, 'menu')).toBe(true);
  // The shipping half is untouched by a card.
  await expect(p.locator('#a1')).toHaveValue('');
  await p.close();
});

test('shipping: the name field opens the addresses; Enter fills the address, the state and country menus, email and phone', async ({ ctx }) => {
  const p = await page(ctx, C('checkout.html'));
  await expect.poll(async () => (await icons(p)).length).toBe(4);
  await clickIcon(p, '#sname');
  const m = await surface(p, 'menu');
  await expect(m.locator('.m-top input')).toHaveAttribute('placeholder', 'Filter addresses');
  await filterRun(m, 1);
  await expect(m.locator('.m-row')).toContainText('Alex Rivera · Miami, FL');
  await shot(p, 'fill-address-menu-light', 1);
  await m.locator('.m-top input').press('Enter');
  // No suffix box on this form, so the suffix goes on the full name.
  await expect(p.locator('#sname')).toHaveValue('Alex Rivera Jr.');
  await expect(p.locator('#a1')).toHaveValue('120 Ocean Drive');
  await expect(p.locator('#a2')).toHaveValue('Apt 4');
  await expect(p.locator('#city')).toHaveValue('Miami');
  await expect(p.locator('#state')).toHaveValue('FL');
  await expect(p.locator('#zip')).toHaveValue('33139');
  await expect(p.locator('#country')).toHaveValue('US');
  await expect(p.locator('#email')).toHaveValue('alex@example.com');
  await expect(p.locator('#phone')).toHaveValue('305-555-0100');
  // An address doesn't touch the card.
  await expect(p.locator('#cc')).toHaveValue('');
  await p.close();
});

test('split expiry: month and year menus, fields known only by their names', async ({ ctx }) => {
  const p = await page(ctx, C('checkout-split.html'));
  await expect.poll(async () => (await icons(p)).length).toBe(2);
  await clickIcon(p, '#n');
  const m = await surface(p, 'menu');
  await filterRun(m, 2);
  await m.locator('.m-top input').press('Enter');
  await expect(p.locator('#n')).toHaveValue('4242424242424242');
  await expect(p.locator('#h')).toHaveValue('Alex Rivera');
  await expect(p.locator('#m')).toHaveValue('8');
  await expect(p.locator('#y')).toHaveValue('2031');
  await expect(p.locator('#v')).toHaveValue('123');
  await p.close();
});

test('one "MM / YY" box with no names, labeled "Expiration date (MM/YY)": gets the whole expiry, not just the year', async ({ ctx }) => {
  const p = await page(ctx, C('checkout-mmyy.html'));
  await expect.poll(async () => (await icons(p)).length).toBeGreaterThan(0);
  await clickIcon(p, '#cardNumber');
  const m = await surface(p, 'menu');
  await filterRun(m, 2);
  await m.locator('.m-top input').press('Enter');
  await expect(p.locator('#cardNumber')).toHaveValue('4242424242424242');
  await expect(p.locator('#nameOnCard')).toHaveValue('Alex Rivera');
  await expect(p.locator('#expirationDate')).toHaveValue('08 / 31');
  await expect(p.locator('#securityCode')).toHaveValue('123');
  await p.close();
});

test('profile form: the birth date in one MM/DD/YYYY box, gender, suffix and job title from the identity', async ({ ctx }) => {
  const p = await page(ctx, C('profile.html'));
  await expect.poll(async () => (await icons(p)).length).toBeGreaterThan(0);
  await clickIcon(p, '#fn');
  const m = await surface(p, 'menu');
  await filterRun(m, 1);
  await m.locator('.m-top input').press('Enter');
  await expect(p.locator('#fn')).toHaveValue('Alex');
  await expect(p.locator('#ln')).toHaveValue('Rivera');
  await expect(p.locator('#sfx')).toHaveValue('Jr');
  await expect(p.locator('#dob')).toHaveValue('03/14/1988');
  await expect(p.locator('#gender')).toHaveValue('M');
  await expect(p.locator('#job')).toHaveValue('Product lead');
  await expect(p.locator('#street')).toHaveValue('120 Ocean Drive, Apt 4');
  await p.close();
});

test('sign-up form: the birth date in month, day and year menus, and a "Sex" menu', async ({ ctx }) => {
  const p = await page(ctx, C('profile-split.html'));
  await expect.poll(async () => (await icons(p)).length).toBeGreaterThan(0);
  await clickIcon(p, '#fn');
  const m = await surface(p, 'menu');
  await filterRun(m, 1);
  await m.locator('.m-top input').press('Enter');
  await expect(p.locator('#bm')).toHaveValue('3');
  await expect(p.locator('#bd')).toHaveValue('14');
  await expect(p.locator('#by')).toHaveValue('1988');
  await expect(p.locator('#sex')).toHaveValue('Male');
  await expect(p.locator('#city')).toHaveValue('Miami');
  await p.close();
});

test("payment company's frames: the menu opens on the page beside the card box; asks once per shop, then fills straight away", async ({ ctx }) => {
  const p = await page(ctx, C('checkout-frames.html'));
  // A short window: the menu is the compact one, where the question used to be cut off below the list.
  await p.setViewportSize({ width: 900, height: 330 });
  const num = p.frames().find((f) => f.url().includes('/pay-number.html'))!;
  const exp = () => p.frames().find((f) => f.url().includes('/pay-exp.html'))!;
  await expect.poll(async () => (await icons(p, num)).length).toBe(1);
  const cvc = p.frames().find((f) => f.url().includes('/pay-cvc.html'))!;
  await expect.poll(async () => (await icons(p, exp())).length).toBe(1);
  await clickPaymentIcon(p, cvc);
  const m = await surface(p, 'menu');
  // The menu is the top page's, not squeezed into the 40 px frame.
  expect(m.parentFrame()).toBe(p.mainFrame());
  const box = (await (await m.frameElement()).boundingBox())!;
  expect(box.height).toBeGreaterThan(120);
  await filterRun(m, 2);
  await m.locator('.m-top input').press('Enter');
  await expect(m.locator('.m-ask')).toContainText(`frames from frames.example-lw.test:${CORPUS_PORT}, not corpus.lw.test.`);
  await p.waitForTimeout(400);
  await shot(p, 'fill-card-frames-ask-light', 1);
  // The whole question and its buttons are inside the frame on the page.
  const fb = (await (await m.frameElement()).boundingBox())!;
  for (const b of [m.locator('.m-ask p'), m.locator('.m-ask-acts .btn').last()]) {
    const r = (await b.boundingBox())!;
    expect(r.y + r.height).toBeLessThanOrEqual(fb.y + fb.height + 0.5);
  }
  // Back returns to the list; nothing went into the frames before the answer.
  await m.locator('.m-ask-acts .btn').first().press('Enter');
  await expect(m.locator('.m-ask')).toHaveCount(0);
  await expect(m.locator('#mlist .m-row').first()).toBeVisible();
  await expect(num.locator('#n')).toHaveValue('');
  await m.locator('.m-top input').press('Enter');
  await expect(m.locator('.m-ask-acts .btn').last()).toBeFocused();
  await m.locator('.m-ask-acts .btn').last().press('Enter');
  await expect(num.locator('#n')).toHaveValue('4242424242424242');
  await expect(exp().locator('#e')).toHaveValue('08 / 31');
  await expect(cvc.locator('#c')).toHaveValue('123');
  await expect.poll(() => gone(p, 'menu')).toBe(true);

  // Remembered for this shop: the next fill doesn't ask.
  await p.reload();
  const num2 = p.frames().find((f) => f.url().includes('/pay-number.html'))!;
  await clickPaymentIcon(p, num2);
  const m2 = await surface(p, 'menu');
  await filterRun(m2, 2);
  await m2.locator('.m-top input').press('Enter');
  await expect(num2.locator('#n')).toHaveValue('4242424242424242');
  await expect(m2.locator('.m-ask')).toHaveCount(0);
  await p.close();
});

test('right-clicking the checkout page offers saved cards even with field icons off', async ({ ctx, sw, popup }) => {
  const settings = await popup();
  await settings.evaluate(() => chrome.runtime.sendMessage({ type: 'setSettings', data: { fieldIcon: false } }));
  try {
    const p = await page(ctx, C('checkout-split.html'));
    await p.locator('header').click({ button: 'right' });
    await p.keyboard.press('Escape');
    const tabId = await tabIdOf(sw, p);
    // Chromium owns the native menu. Verify its registration, then deliver its click message.
    await (await sw()).evaluate(async (id) => {
      await chrome.contextMenus.update('fill-card', {});
      await chrome.tabs.sendMessage(id, { lw: 'open-menu', ctx: true, offer: 'card' }, { frameId: 0 });
    }, tabId);
    const m = await surface(p, 'menu');
    await filterRun(m, 2);
    await m.locator('.m-top input').press('Enter');
    await expect(p.locator('#n')).toHaveValue('4242424242424242');
    await expect(p.locator('#v')).toHaveValue('123');
    await p.close();
  } finally {
    await settings.evaluate(() => chrome.runtime.sendMessage({ type: 'setSettings', data: { fieldIcon: true } }));
    await settings.close();
  }
});

test('fill a card from its toolbar item after confirming the payment frames', async ({ ctx, popup }) => {
  const p = await page(ctx, C('checkout-frames.html'));
  const item = await popup(p);
  await item.evaluate(() => chrome.runtime.sendMessage({ type: 'setSettings', data: { cardFrames: {}, fillCardCode: false } }));
  try {
    await item.locator('#q').fill(`${RUN} Visa`);
    await item.locator('.row', { hasText: `${RUN} Visa` }).click();
    await item.getByRole('button', { name: /Fill card on/ }).click();
    const ask = item.getByRole('dialog', { name: 'Confirm fill' });
    await expect(ask).toContainText('frames.example-lw.test');
    const number = p.frameLocator('#fn').locator('#n');
    await expect(number).toHaveValue('');
    await ask.getByRole('button', { name: 'Allow and fill' }).click();
    await expect(number).toHaveValue('4242424242424242');
    await expect(p.locator('#first')).toHaveValue('Alex');
    await expect(p.locator('#last')).toHaveValue('Rivera');
    await expect(p.locator('#recipient')).toHaveValue('');
    await expect(p.frameLocator('#fe').locator('#e')).toHaveValue('08 / 31');
    await expect(p.frameLocator('#fc').locator('#c')).toHaveValue('');
  } finally {
    const settings = await popup(p);
    await settings.evaluate(() => chrome.runtime.sendMessage({ type: 'setSettings', data: { cardFrames: {}, fillCardCode: true } }));
    await settings.close();
    await p.close();
  }
});

test('PIN in the locked menu: a wrong PIN says the tries left; the right one unlocks and fills the one login', async ({ ctx, popup }) => {
  const s = await popup();
  await s.evaluate((pin) => chrome.runtime.sendMessage({ type: 'setPin', data: { pin } }), PIN);
  await s.close();
  await lock(popup);
  const p = await page(ctx, ONE);
  await expect.poll(async () => (await icons(p)).filter((i) => i.locked).length).toBe(2);
  await clickIcon(p, '#u');
  const m = await surface(p, 'menu');
  await expect(m.locator('.m-pin b')).toHaveText('Type your PIN to unlock');
  await expect(m.locator('.m-pin input').first()).toBeFocused();
  await shot(p, 'fill-pin-menu-light', 2);
  await p.keyboard.type('111111');
  await expect(m.locator('.m-err')).toHaveText("Wrong PIN. 4 tries left, then you'll need the master password.");
  await expect(m.locator('.m-pin input').first()).toBeFocused();
  await p.keyboard.type(PIN);
  await expect(m.locator('.conf b')).toHaveText('Unlocked and filled');
  await expect(m.locator('.conf .t span')).toHaveText('solo on pinone-2fa.test');
  await expect(p.locator('#u')).toHaveValue('solo');
  await expect(p.locator('#p')).toHaveValue('solo-Pa55');
  await expect.poll(() => gone(p, 'menu'), { timeout: 5000 }).toBe(true);
  await p.close();
});

test('unlock and fill: with several logins the list shows, the first one selected, and Enter fills it', async ({ ctx, popup }) => {
  await lock(popup);
  const p = await page(ctx, TWO);
  await expect.poll(async () => (await icons(p)).filter((i) => i.locked).length).toBe(2);
  await clickIcon(p, '#u');
  const m = await surface(p, 'menu');
  await expect(m.locator('.m-pin input').first()).toBeFocused();
  await p.keyboard.type(PIN);
  await expect(m.locator('.m-row')).toHaveCount(2);
  await expect(m.locator('.m-row.is-sel')).toContainText('first');
  await expect(p.locator('#u')).toHaveValue('');
  await m.locator('.m-top input').press('Enter');
  await expect(p.locator('#u')).toHaveValue('first');
  await p.close();
});

test('PIN in the menu turned off: the Unlock button as before; unlocking in the popup fills the one login', async ({ ctx, popup, sw }) => {
  const s = await popup();
  await s.evaluate(() => chrome.runtime.sendMessage({ type: 'setSettings', data: { pinInMenu: false } }));
  await s.click('button[aria-label="Lock"]');
  await s.waitForSelector('.pin input, #go');
  await s.close();
  const p = await page(ctx, ONE);
  await expect.poll(async () => (await icons(p)).filter((i) => i.locked).length).toBe(2);
  await clickIcon(p, '#u');
  const m = await surface(p, 'menu');
  await expect(m.locator('.m-pin')).toHaveCount(0);
  await expect(m.locator('.m-msg .btn')).toBeFocused();
  const w = await sw();
  await w.evaluate(() => {
    const g = globalThis as unknown as { __opened: number };
    g.__opened = 0;
    chrome.action.openPopup = (async () => void g.__opened++) as typeof chrome.action.openPopup;
  });
  await p.keyboard.press('Enter');
  await expect.poll(() => w.evaluate(() => (globalThis as unknown as { __opened: number }).__opened)).toBe(1);
  // What the toolbar popup would do: unlock (with the PIN there).
  const u = await popup(p);
  watchErrors(u, errors);
  await u.evaluate((pin) => chrome.runtime.sendMessage({ type: 'unlockPin', data: { pin } }), PIN);
  await u.close();
  await expect(p.locator('#u')).toHaveValue('solo');
  await expect(p.locator('#p')).toHaveValue('solo-Pa55');
  await p.close();
});

test('right-click "Show Litewarden icons in fields": unchecking hides every field icon, checking brings them back', async ({ ctx, popup, sw }) => {
  // Chrome's own right-click menu can't be opened by the test: check the item exists and is checked, then flip the
  // setting the item flips and watch the icons.
  const w = await sw();
  const exists = () => w.evaluate(() => new Promise<boolean>((r) => chrome.contextMenus.update('icons', {}, () => r(!chrome.runtime.lastError))));
  expect(await exists()).toBe(true);
  const p = await page(ctx, C('checkout.html'));
  await expect.poll(async () => (await icons(p)).length).toBe(4);
  const s = await popup();
  await s.evaluate(() => chrome.runtime.sendMessage({ type: 'setSettings', data: { fieldIcon: false } }));
  await expect.poll(async () => (await icons(p)).length).toBe(0);
  await s.evaluate(() => chrome.runtime.sendMessage({ type: 'setSettings', data: { fieldIcon: true } }));
  await s.close();
  await expect.poll(async () => (await icons(p)).length).toBe(4);
  await p.close();
});
