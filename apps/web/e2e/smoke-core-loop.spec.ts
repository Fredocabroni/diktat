// Smoke: the authenticated core loop.
//
//   open Drop  →  vote (Agree)  →  see Split  →  open comments
//              →  reply to user B's disagree comment  →  steelman reply
//              →  skip the Drop
//
// Reuses the storageState minted by global-setup.ts (test user A =
// PLAYWRIGHT_TEST_EMAIL). The seed fixture creates user B (opposite
// stance, one top-level comment) and a published question-first Drop
// via the local Supabase service_role; see fixtures/seed-core-loop.ts.
//
// Scope check:
//   - Test user A is the Playwright-authed session.
//   - User A votes agree; the reply to user B's disagree comment IS a
//     cross-stance reply, which the create_comment RPC accepts as a
//     steelman when the steelman toggle is on.
//   - Skip at the end never writes anything — it's sessionStorage +
//     a UI collapse.

import { expect, test } from '@playwright/test';

import { seedCoreLoop, type SeededCoreLoop } from './fixtures/seed-core-loop';

let seeded: SeededCoreLoop;

test.beforeAll(async () => {
  seeded = await seedCoreLoop();
});

test('authenticated core loop: vote → split → reply → steelman → skip', async ({ page }) => {
  // Open the authenticated Drop feed. First visit may still route
  // through /onboard/* for a brand-new test user; storageState from
  // global-setup already ran onboarding once, so /app renders.
  await page.goto('/app', { waitUntil: 'domcontentloaded' });

  // The Drop card is addressable by topic id from the seed.
  const dropCard = page
    .locator(`[data-component="DropFeedClient.TopicWrapper"][data-topic-id="${seeded.topicId}"]`)
    .first();
  await expect(dropCard).toBeVisible({ timeout: 15_000 });

  // Step 1: tap Agree (local selection, no network).
  await dropCard.getByRole('button', { name: 'Agree' }).click();

  // Step 2: lock it in. This fires feed.recordShift.
  const lockBtn = dropCard.locator('[data-component="DropCard.LockItInButton"]');
  await expect(lockBtn).toHaveAttribute('data-stance', 'agree');
  await lockBtn.click();

  // Step 3: locked confirmation + split bar appear. The split may be
  //   - 'early' (total < 5) or
  //   - 'full' (total ≥ 5).
  // Either variant satisfies the spec — we only assert the component
  // is live.
  await expect(dropCard.locator('[data-component="DropCard.StanceConfirmation"]')).toHaveAttribute(
    'data-stance',
    'agree',
    { timeout: 10_000 },
  );
  // SplitBar renders after trpc.feed.getSplit resolves, which only
  // fires post-lock. Cold-start wall-clock can exceed 10 s on CI;
  // 30 s gives the roundtrip room before flaking.
  await expect(dropCard.locator('[data-component="SplitBar"]').first()).toBeVisible({
    timeout: 30_000,
  });

  // Step 4: open the comments panel.
  const commentsPanel = dropCard.locator('[data-component="CommentsPanel"]');
  await commentsPanel.locator('[data-component="CommentsPanel.Toggle"]').click();

  // User B's seeded top-level comment must be present.
  const userBRow = commentsPanel
    .locator('[data-component="CommentsPanel.Row"]')
    .filter({ hasText: 'E2E seed: this fixture row' })
    .first();
  await expect(userBRow).toBeVisible({ timeout: 10_000 });

  // Step 5: reply to user B. Open the reply composer (rendered as a
  // direct child of the top-level comment row) and post.
  await userBRow.locator('[data-component="CommentsPanel.ReplyButton"]').first().click();
  const replyComposer = userBRow.locator('[data-component="CommentsPanel.Composer"]').first();
  await replyComposer.getByRole('textbox').fill('plain reply from user A');

  // Steelman toggle ON for this reply — user A is Agree, parent is
  // Disagree, so the RPC accepts steelman=true. The post button
  // submits via trpc.comments.create.
  await replyComposer.locator('[data-component="CommentsPanel.SteelmanToggle"] input').check();
  await replyComposer.locator('[data-component="CommentsPanel.PostButton"]').click();

  // The new reply renders inside user B's row (one-level nesting).
  const steelmanReply = userBRow
    .locator('[data-component="CommentsPanel.Reply"]')
    .filter({ hasText: 'plain reply from user A' })
    .first();
  await expect(steelmanReply).toBeVisible({ timeout: 10_000 });
  await expect(
    steelmanReply.locator('[data-component="CommentsPanel.SteelmanLabel"]'),
  ).toBeVisible();

  // Step 6: skip the Drop. Skip is disabled in locked view by
  // design (DropCard: stanceButtonsDisabled = ...isLockedView), so
  // re-enter choose view via "I changed my mind" first — the locked
  // stance is preserved by DropFeedClient.onChangeMind, only the UI
  // moves back to the choose step. Then Skip collapses the card;
  // no network call, sessionStorage only.
  await dropCard.locator('[data-component="DropCard.ChangeMindButton"]').click();
  const skipBtn = dropCard.getByRole('button', { name: 'Skip' });
  await expect(skipBtn).toBeEnabled({ timeout: 5_000 });
  await skipBtn.click();
  await expect(dropCard.locator('[data-component="SkippedCard"]')).toBeVisible({ timeout: 5_000 });
});
