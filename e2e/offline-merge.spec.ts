import { expect, test } from '@playwright/test';
import {
  createDocument,
  defaultBaseUrl,
  getAwarenessCount,
  getDigest,
  getText,
  grantPermission,
  loginThroughUi,
  openDocument,
  registerUser,
  setOffline,
  typeInEditor,
  waitForLocalPersistence,
  waitForStatus,
} from './helpers';

/**
 * Chaos e2e: two isolated browser contexts edit the same document.
 * Browser A is partitioned at the Yjs provider level, both sides edit
 * concurrently, A reloads while offline (proving y-indexeddb persistence),
 * then A reconnects and both clients must converge to the exact same Yjs
 * state (byte-for-byte identical SHA-256 of Y.encodeStateAsUpdate) and text.
 *
 * Requires the docker-compose stack to be running (see e2e/playwright.config.ts).
 */
test.describe('offline partition + reconnect convergence', () => {
  test('offline partition: concurrent edits persist in IndexedDB and converge byte-for-byte on reconnect', async ({
    browser,
  }) => {
    const baseURL = defaultBaseUrl();
    const owner = await registerUser(baseURL, 'owner');
    const collaborator = await registerUser(baseURL, 'collab');

    const doc = await createDocument(baseURL, owner.token, 'Offline merge test');
    await grantPermission(baseURL, owner.token, doc.id, collaborator.email, 'editor');

    const contextA = await browser.newContext();
    const contextB = await browser.newContext();
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    const baselineToken = 'Baseline from B. ';
    const onlineToken = 'Online edit from B while A is offline. ';
    const offlineToken = 'Offline edit from A. ';

    try {
      // --- 1. Both users sign in through the UI and open the shared document. ---
      await loginThroughUi(pageA, baseURL, owner.email, owner.password);
      await loginThroughUi(pageB, baseURL, collaborator.email, collaborator.password);

      await openDocument(pageA, doc.id);
      await openDocument(pageB, doc.id);
      await waitForStatus(pageA, 'connected');
      await waitForStatus(pageB, 'connected');

      // --- 2. Live awareness: each peer sees the other once B focuses the editor. ---
      await pageB.locator('[data-testid="editor"] .ProseMirror').click();
      await expect
        .poll(() => getAwarenessCount(pageA), {
          timeout: 30_000,
          message: 'A should see 2 awareness states (itself + B)',
        })
        .toBeGreaterThanOrEqual(2);
      await expect
        .poll(() => getAwarenessCount(pageB), {
          timeout: 30_000,
          message: 'B should see 2 awareness states (itself + A)',
        })
        .toBeGreaterThanOrEqual(2);

      // --- 3. Both start from the same empty document. ---
      await expect
        .poll(
          async () => {
            const [digestA, digestB] = await Promise.all([getDigest(pageA), getDigest(pageB)]);
            return digestA === digestB;
          },
          { timeout: 30_000, message: 'initial state digests should match' },
        )
        .toBe(true);
      await expect
        .poll(
          async () => {
            const [textA, textB] = await Promise.all([getText(pageA), getText(pageB)]);
            return textA === textB;
          },
          { timeout: 30_000, message: 'initial document text should match' },
        )
        .toBe(true);

      // --- 4. Baseline edit from B while both are online. ---
      await typeInEditor(pageB, baselineToken);
      await expect
        .poll(() => getText(pageB), { timeout: 30_000, message: 'B should see its baseline edit' })
        .toContain(baselineToken);
      await expect
        .poll(() => getText(pageA), {
          timeout: 30_000,
          message: 'A should receive the baseline edit while online',
        })
        .toContain(baselineToken);

      // --- 5. Partition A at the provider level (assets/REST remain reachable). ---
      await setOffline(pageA, true);
      await waitForStatus(pageA, 'offline');

      // --- 6. Concurrent edits on both sides of the partition. ---
      await typeInEditor(pageB, onlineToken);
      await expect
        .poll(() => getText(pageB), { timeout: 30_000 })
        .toContain(onlineToken);

      await typeInEditor(pageA, offlineToken);
      await expect
        .poll(() => getText(pageA), {
          timeout: 30_000,
          message: 'A should see its own offline edit locally',
        })
        .toContain(offlineToken);

      // While partitioned, neither side may see the other's new edit.
      expect(await getText(pageA)).not.toContain(onlineToken);
      await expect
        .poll(() => getText(pageB), {
          timeout: 15_000,
          message: 'B should not receive offline edits while A is partitioned',
        })
        .not.toContain(offlineToken);

      const digestBeforeReload = await getDigest(pageA);

      // Make sure y-indexeddb has committed every queued update before reloading.
      await waitForLocalPersistence(pageA, doc.id);

      // --- 7. Reload A while still offline: content must come from y-indexeddb. ---
      await pageA.reload();
      await expect(pageA.locator('[data-testid="editor-page"]')).toBeVisible();
      await expect(pageA.locator('[data-testid="editor"] .ProseMirror')).toBeVisible();
      await waitForStatus(pageA, 'offline');

      await expect
        .poll(() => getText(pageA), {
          timeout: 30_000,
          message: 'A should rehydrate its offline edit from IndexedDB after reload',
        })
        .toContain(offlineToken);
      const textAfterReload = await getText(pageA);
      expect(textAfterReload).not.toContain(onlineToken);
      expect(textAfterReload).toContain(baselineToken);

      // The persisted local Yjs state must be byte-for-byte unchanged by the reload.
      await expect
        .poll(
          async () => {
            const digestAfterReload = await getDigest(pageA);
            return digestAfterReload === digestBeforeReload;
          },
          { timeout: 30_000, message: 'IndexedDB should restore the identical local Yjs state' },
        )
        .toBe(true);

      // --- 8. Reconnect A; both peers must converge byte-for-byte. ---
      await setOffline(pageA, false);
      await waitForStatus(pageA, 'connected');
      await waitForStatus(pageB, 'connected');

      await expect
        .poll(
          async () => {
            const [digestA, digestB] = await Promise.all([
              getDigest(pageA),
              getDigest(pageB),
            ]);
            return digestA === digestB;
          },
          { timeout: 30_000, message: 'Yjs state digests should converge after reconnect' },
        )
        .toBe(true);

      await expect
        .poll(
          async () => {
            const [textA, textB] = await Promise.all([getText(pageA), getText(pageB)]);
            return (
              textA === textB &&
              textA.includes(baselineToken) &&
              textA.includes(onlineToken) &&
              textA.includes(offlineToken)
            );
          },
          { timeout: 30_000, message: 'both peers should contain all three edits' },
        )
        .toBe(true);

      const [finalDigestA, finalDigestB] = await Promise.all([
        getDigest(pageA),
        getDigest(pageB),
      ]);
      const [finalTextA, finalTextB] = await Promise.all([getText(pageA), getText(pageB)]);

      console.log(`[offline-merge] A digest: ${finalDigestA}`);
      console.log(`[offline-merge] B digest: ${finalDigestB}`);
      console.log(`[offline-merge] A text: ${JSON.stringify(finalTextA)}`);
      console.log(`[offline-merge] B text: ${JSON.stringify(finalTextB)}`);

      expect(finalDigestA).toBe(finalDigestB);
      expect(finalTextA).toBe(finalTextB);
      expect(finalTextA).toContain(baselineToken);
      expect(finalTextA).toContain(onlineToken);
      expect(finalTextA).toContain(offlineToken);
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });
});
