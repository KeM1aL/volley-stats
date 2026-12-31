/**
 * Scoring device — a second device takes over a match.
 * The first device's later point never reaches the server: its page shows both scores, and the person keeps the server's.
 * It is then read-only, takes scoring back, goes on from the server's match and scores again.
 */

import { test, expect } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { createAndStartMatch } from '../helpers/match-setup';
import { readFixture } from '../helpers/fixture';
import { scorePoints } from '../helpers/live';
import { setupCourtPositions } from '../helpers/court';
import { acceptBeforeUnload, expectServerMatchesDevice, expectServerStaysAt, readLiveScore, waitForAllSaved } from '../helpers/sync';

const AUTH_STATE_PATH = path.join(__dirname, '../../playwright/.auth/user.json');

test('a second device takes over scoring, the first chooses between the two scores, then takes scoring back', async ({ page, browser }) => {
  test.setTimeout(3 * 60_000);
  acceptBeforeUnload(page);
  const { teamId, teamName, playerNames } = readFixture();

  const { matchId } = await createAndStartMatch(page, { teamId, teamName });
  await setupCourtPositions(page, playerNames.slice(0, 6), { selectServingTeam: teamName });
  const pointA = page.getByTestId('point-btn-managed-point').first();
  await pointA.waitFor({ state: 'visible', timeout: 10_000 });
  // scorePoints returns once the page shows both points; the badge may still say "saved" from before.
  await scorePoints(page, 2);
  await waitForAllSaved(page);
  await expectServerMatchesDevice(page, matchId);

  // Device B: same account, another browser context. The saved storage state carries this device's id
  // (and its unsent-changes hint), so strip them: B must be a different device.
  const signedIn = JSON.parse(fs.readFileSync(AUTH_STATE_PATH, 'utf-8'));
  for (const origin of signedIn.origins ?? []) {
    origin.localStorage = origin.localStorage.filter(
      (item: { name: string }) => item.name !== 'volleystats:device-id' && item.name !== 'volleystats:unsent-changes'
    );
  }
  const contextB = await browser.newContext({
    storageState: signedIn,
    viewport: { width: 768, height: 1024 },
  });
  const pageB = await contextB.newPage();
  acceptBeforeUnload(pageB);
  await pageB.goto(page.url());
  const dialog = pageB.getByTestId('scorer-claim-dialog');
  await expect(dialog).toBeVisible({ timeout: 60_000 });
  await dialog.getByRole('button', { name: /take over scoring/i }).click();
  await expect(dialog).toBeHidden();
  const pointB = pageB.getByTestId('point-btn-managed-point').first();
  await pointB.waitFor({ state: 'visible', timeout: 20_000 });
  await pointB.click();
  await expect(pageB.getByTestId('live-score')).toHaveAttribute('data-home', '3');
  await waitForAllSaved(pageB);
  const scoreB = await readLiveScore(pageB);
  await expectServerMatchesDevice(pageB, matchId);

  // Device A scores again: the server refuses it and A shows the two scores, without an error state.
  await pointA.click();
  const choice = page.getByTestId('score-choice');
  await expect(choice).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('sync-badge').first()).toHaveAttribute('data-state', 'choice');
  // A's refused point never lands on the server, not even a moment later.
  await expectServerStaysAt(matchId, scoreB);
  await expectServerMatchesDevice(scoreB, matchId);
  await contextB.close();

  // Decided later: the banner leads back to the choice.
  await choice.getByTestId('score-choice-later').click();
  await expect(choice).toBeHidden();
  await expect(page.getByTestId('two-scores-banner')).toBeVisible();
  await page.getByTestId('two-scores-open').click();
  await choice.getByTestId('score-choice-keep-server').click({ timeout: 60_000 });
  await choice.getByTestId('score-choice-confirm').click();
  await expect(choice).toBeHidden({ timeout: 60_000 });
  await expect(page.getByTestId('two-scores-banner')).toHaveCount(0);
  await expect(page.getByTestId('taken-over-banner').first()).toBeVisible({ timeout: 60_000 });
  // A's own score is on this device only: its file can be saved.
  await page.getByTestId('sync-badge').first().click();
  await expect(page.getByTestId('set-aside')).toHaveCount(1);
  await page.keyboard.press('Escape');

  // Device A takes scoring back, with nothing unsent: it goes on from the server's match, and its next point uploads.
  await page.getByTestId('take-back-scoring').first().click();
  const confirm = page.getByTestId('take-back-dialog');
  await expect(confirm).toBeVisible();
  await confirm.getByRole('button', { name: /take scoring back/i }).click();
  await expect(page.getByTestId('taken-over-banner')).toHaveCount(0, { timeout: 60_000 });
  await pointA.waitFor({ state: 'visible', timeout: 60_000 });
  await expect(page.getByTestId('live-score')).toHaveAttribute('data-home', String(scoreB.home));
  await pointA.click();
  await expect(page.getByTestId('live-score')).toHaveAttribute('data-home', String(scoreB.home + 1));
  await waitForAllSaved(page);
  await expectServerMatchesDevice(page, matchId);
});
