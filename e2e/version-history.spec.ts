import { expect, test, type Page } from '@playwright/test';
import {
  createDocument,
  defaultBaseUrl,
  editorSurface,
  getText,
  loginThroughUi,
  openDocument,
  registerUser,
  typeInEditor,
  waitForStatus,
} from './helpers';

/**
 * Version-history e2e: snapshot checkpointing, history drawer polling and restore.
 *
 * REQUIRES the WS gateways to run with accelerated compaction thresholds:
 *
 *   SNAPSHOT_UPDATE_THRESHOLD=10 SNAPSHOT_IDLE_MS=5000 docker compose up -d --build
 *
 * (CI sets these env vars.) With the default threshold of 1,000 updates the
 * snapshots would never be produced by this test's short edits.
 */

const SNAPSHOT_ROW = '[data-testid="snapshot-row"]';
const RESTORE_BUTTON = '[data-testid="restore-button"]';

async function readSnapshotVersions(page: Page): Promise<number[]> {
  const raw = await page
    .locator(SNAPSHOT_ROW)
    .evaluateAll((rows) =>
      rows.map((row) => Number(row.getAttribute('data-version'))),
    );
  return raw.filter((value) => Number.isFinite(value));
}

test.describe('version history', () => {
  test('version history: inspect snapshots and restore an older version', async ({ page }) => {
    const baseURL = defaultBaseUrl();
    const user = await registerUser(baseURL, 'history');
    const doc = await createDocument(baseURL, user.token, 'History test');

    await loginThroughUi(page, baseURL, user.email, user.password);
    await openDocument(page, doc.id);
    await waitForStatus(page, 'connected');

    // --- 1. Type 12 "A"s, one keystroke per Yjs update; the 10th triggers snapshot v1. ---
    await typeInEditor(page, 'A'.repeat(12), 40);
    await expect
      .poll(() => getText(page), { timeout: 30_000, message: 'A edits should be visible' })
      .toContain('AAAAAAAAAA');

    const historyButton = page.locator('[data-testid="history-button"]');
    const historyDrawer = page.locator('[data-testid="history-drawer"]');

    // --- 2. Open the history drawer; it polls every 1.5s until the first snapshot appears. ---
    await historyButton.click();
    await expect(historyDrawer).toBeVisible();
    await expect
      .poll(() => page.locator(SNAPSHOT_ROW).count(), {
        timeout: 30_000,
        message: 'at least one snapshot row should appear for the A edits',
      })
      .toBeGreaterThanOrEqual(1);
    await expect(page.locator(SNAPSHOT_ROW).first()).toBeVisible();

    // Close the drawer so typing goes to the editor.
    await historyButton.click();
    await expect(historyDrawer).toBeHidden();

    // --- 3. Type 12 "B"s; the 10th triggers a second snapshot. ---
    await typeInEditor(page, 'B'.repeat(12), 40);
    await expect
      .poll(() => getText(page), { timeout: 30_000, message: 'B edits should be visible' })
      .toContain('BBBBBBBBBB');

    await historyButton.click();
    await expect(historyDrawer).toBeVisible();
    await expect
      .poll(() => page.locator(SNAPSHOT_ROW).count(), {
        timeout: 30_000,
        message: 'at least two snapshot rows should appear after the B edits',
      })
      .toBeGreaterThanOrEqual(2);

    const versionsBeforeRestore = await readSnapshotVersions(page);
    expect(versionsBeforeRestore.length).toBeGreaterThanOrEqual(2);
    const oldestVersion = Math.min(...versionsBeforeRestore);
    const maxVersionBeforeRestore = Math.max(...versionsBeforeRestore);
    console.log(`[version-history] snapshots before restore: ${versionsBeforeRestore.join(', ')}`);
    console.log(`[version-history] restoring oldest snapshot v${oldestVersion}`);

    // --- 4. Restore the oldest snapshot (only "A"s). The app clears local state and reloads. ---
    const oldestRow = page.locator(`${SNAPSHOT_ROW}[data-version="${oldestVersion}"]`);
    await expect(oldestRow).toBeVisible();
    const restoreButton = oldestRow.locator(RESTORE_BUTTON);
    await expect(restoreButton).toBeVisible();

    // Mark this JS realm so we can tell for certain that the app reloaded the page.
    await page.evaluate(() => {
      (window as unknown as Record<string, unknown>).__e2eInstanceMarker = 'before-restore';
    });

    await restoreButton.click();

    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const marker = (window as unknown as Record<string, unknown>).__e2eInstanceMarker;
            return typeof marker === 'string' ? marker : null;
          }),
        { timeout: 30_000, message: 'the app should reload after a successful restore' },
      )
      .not.toBe('before-restore');

    // After the reload the app reopens the same document (sessionStorage) and reconnects.
    await expect(page.locator('[data-testid="editor-page"]')).toBeVisible();
    await expect(editorSurface(page).first()).toBeVisible();
    await waitForStatus(page, 'connected');

    // --- 5. Restored content must contain only "A"s and no "B"s. ---
    await expect
      .poll(
        async () => {
          const text = (await getText(page)).trim();
          return /^A+$/.test(text) && !text.includes('B');
        },
        { timeout: 30_000, message: 'restored document should contain only the A edits' },
      )
      .toBe(true);

    const restoredText = await getText(page);
    const restoredChars = restoredText.trim().length;
    console.log(`[version-history] restored text: ${JSON.stringify(restoredText)}`);
    expect(restoredText.trim()).toMatch(/^A+$/);
    expect(restoredText).not.toContain('B');
    expect(restoredChars).toBeGreaterThan(0);

    // --- 6. The restore itself creates a new snapshot with a version above the pre-restore max. ---
    await historyButton.click();
    await expect(historyDrawer).toBeVisible();
    await expect
      .poll(
        async () => {
          const versions = await readSnapshotVersions(page);
          return versions.length > 0 ? Math.max(...versions) : 0;
        },
        {
          timeout: 30_000,
          message: 'restore should create a new snapshot with a higher version',
        },
      )
      .toBeGreaterThan(maxVersionBeforeRestore);

    const versionsAfterRestore = await readSnapshotVersions(page);
    const maxVersionAfterRestore = Math.max(...versionsAfterRestore);
    console.log(
      `[version-history] snapshots after restore: ${versionsAfterRestore.join(', ')}`,
    );

    await expect(
      page.locator(`${SNAPSHOT_ROW}[data-version="${maxVersionAfterRestore}"]`),
    ).toBeVisible();

    // Close the drawer again.
    await historyButton.click();
    await expect(historyDrawer).toBeHidden();
  });
});
