// SPDX-License-Identifier: GPL-3.0-only
import { expect, test } from './fixtures';
import { icons } from './inpage-helpers';

test('field icons follow a sign-in dialog that stays mounted while transparent', async ({ corpus }) => {
  const page = await corpus('modal.html');
  const dialog = page.locator('.back');
  const iconCount = async () => (await icons(page)).length;
  await expect.poll(iconCount).toBe(2);

  // ArtStation closes its sign-in dialog without changing the layout of either field.
  await dialog.evaluate((el) => {
    el.style.transition = 'opacity 400ms';
    el.style.opacity = '0';
    el.style.pointerEvents = 'none';
  });
  await expect.poll(iconCount).toBe(0);
  expect((await page.locator('#p').boundingBox())!.width).toBeGreaterThan(0);

  await dialog.evaluate((el) => {
    el.style.opacity = '1';
    el.style.pointerEvents = 'auto';
  });
  await expect.poll(iconCount).toBe(2);
  await page.close();
});
