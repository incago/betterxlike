const { test, expect } = require('@playwright/test');

test.use({ viewport: { width: 1800, height: 1000 } });

test.beforeEach(async ({ page }) => {
  // Keep fixture validation independent of accounts and external services.
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return ['127.0.0.1', 'localhost'].includes(url.hostname) ? route.continue() : route.abort();
  });
});

async function runChecks(page, button, result) {
  await page.locator(button).click();
  await page.waitForFunction(name => Array.isArray(window[name]), result);
  const checks = await page.evaluate(name => window[name], result);
  expect(checks.length).toBeGreaterThan(0);
  expect(checks.filter(check => !check.pass)).toEqual([]);
}

for (const [width, columns] of [[650, 1], [950, 2], [1300, 3], [1700, 4]]) {
  test(`ordinary list: ${columns} columns, native handlers and restoration`, async ({ page }) => {
    await page.goto(`/i/history?width=${width}`);
    await runChecks(page, '#run', 'previewResults');
    await expect(page.locator('[data-bxl-grid]')).toHaveCSS('--bxl-columns', String(columns));
  });

  test(`virtual list: ${columns} columns, paging, remounting and media growth`, async ({ page }) => {
    await page.goto(`/i/history/likes?virtual=1&width=${width}`);
    await runChecks(page, '#run', 'previewResults');
    await expect(page.locator('#virtual-status')).toContainText('트윗 42개');
  });

  test(`home refresh: ${columns} columns, prepending and scrolling back`, async ({ page }) => {
    await page.goto(`/home?virtual=1&width=${width}`);
    await runChecks(page, '#run-refresh', 'refreshResults');
  });

  test(`profile and follow modules: ${columns} columns`, async ({ page }) => {
    await page.goto(`/incago?virtual=1&recommendations=1&avatarFrame=1&width=${width}`);
    await page.locator('#run-profile').click();
    await expect(page.locator('#profile-checks')).toHaveAttribute('data-results', /.+/);
    const profile = JSON.parse(await page.locator('#profile-checks').getAttribute('data-results'));
    expect(profile.length).toBeGreaterThan(0);
    expect(profile.filter(check => !check.pass)).toEqual([]);
    await runChecks(page, '#run-follow', 'followResults');
  });
}

test('a pinned post and its timeline copy keep independent positions and heights', async ({ page }) => {
  await page.goto('/incago?width=1700');
  const grid = page.locator('#timeline');
  await grid.evaluate(grid => {
    // A profile can show the same status at the top and in a thread farther down.
    const cells = Array.from({ length: 28 }, (_, index) => {
      const cell = makeTweet(index === 0 ? 20 : index);
      cell.style.cssText = `position:absolute; transform:translateY(${index * 100}px)`;
      return cell;
    });
    cells[0].querySelector('article').insertAdjacentHTML('afterbegin', '<div data-testid="socialContext">메인에 올림</div>');
    cells[0].querySelector('.media').style.height = '550px';
    grid.replaceChildren(...cells);
    enableTestGrids();
  });
  const checkRows = async () => {
    await expect(grid.locator('[data-bxl-cell="tweet"]')).toHaveCount(28);
    await expect.poll(() => grid.evaluate(grid => {
      const cells = [...grid.children];
      const cards = cells.map(cell => cell.firstElementChild.getBoundingClientRect());
      return cells.every((cell, i) => Number(cell.dataset.bxlIndex) === i &&
        Math.abs(cards[i].top - cards[i - i % 4].top) < 1 &&
        (i % 4 || !i || cards[i].top >= Math.max(...cards.slice(i - 4, i).map(card => card.bottom)) + 16));
    })).toBe(true);
  };
  await checkRows();
  const remainingIndex = await grid.evaluate(async grid => {
    const head = [...grid.children].slice(0, 20);
    for (const cell of head) cell.remove();
    await settle();
    const index = grid.firstElementChild.dataset.bxlIndex;
    grid.prepend(...head.map(cell => cell.cloneNode(true)));
    return index;
  });
  expect(remainingIndex).toBe('20');
  await checkRows();
});

test('middle insertion preserves unique slots, row alignment and remounting', async ({ page }) => {
  await page.goto('/i/history/likes?virtual=1');
  await runChecks(page, '#run', 'previewResults');
  await page.evaluate(() => window.insertPreviewPosts(1, 2));
  await expect.poll(() => page.locator('[data-bxl-cell="tweet"]').evaluateAll(cells => {
    const indices = cells.map(cell => Number(cell.dataset.bxlIndex));
    const columns = Number(cells[0].parentElement.style.getPropertyValue('--bxl-columns'));
    const rows = new Map();
    for (const cell of cells) {
      const row = Math.floor(Number(cell.dataset.bxlIndex) / columns);
      const rect = cell.firstElementChild.getBoundingClientRect();
      if (!rows.has(row)) rows.set(row, []);
      rows.get(row).push(rect);
    }
    const bounds = [...rows.values()];
    return new Set(indices).size === indices.length && indices.every((index, i) => index === i) &&
      bounds.every((row, i) => row.every(rect => Math.abs(rect.top - row[0].top) < 2) &&
        (!i || row[0].top >= Math.max(...bounds[i - 1].map(rect => rect.bottom))));
  })).toBe(true);
  await expect(page.locator('#virtual-status')).toContainText('트윗 44개');
  await page.evaluate(() => scrollTo(0, document.scrollingElement.scrollHeight));
  await expect(page.locator('[data-source-index="0"]')).toHaveCount(0);
  await page.evaluate(() => scrollTo(0, 0));
  for (const [id, index] of [[0, 0], [1000, 1], [1001, 2], [1, 3]]) {
    await expect(page.locator(`[data-source-index="${id}"]`)).toHaveAttribute('data-bxl-index', String(index));
  }
});

for (const [width, columns] of [[650, 1], [950, 2], [1300, 3], [1700, 4]]) {
  test(`ad replacement and removal: ${columns} columns remain aligned without overlaps`, async ({ page }) => {
    await page.goto(`/home?virtual=1&width=${width}`);
    await runChecks(page, '#run-refresh', 'refreshResults');
    const aligned = () => page.evaluate(columns => {
      // Query and measure in one browser task so virtual scrolling cannot detach cells in between.
      const grid = document.querySelector('#timeline');
      if (Number(grid?.style.getPropertyValue('--bxl-columns')) !== columns) return false;
      const cells = grid.querySelectorAll(':scope > [data-bxl-cell="tweet"]');
      if (cells.length < columns + 1) return false;
      const rows = new Map();
      for (const [index, cell] of cells.entries()) {
        if (Number(cell.dataset.bxlIndex) !== index) return false;
        const row = Math.floor(index / columns);
        if (!rows.has(row)) rows.set(row, []);
        rows.get(row).push(cell.firstElementChild.getBoundingClientRect());
      }
      const bounds = [...rows.values()];
      return bounds.every((row, index) => row.every(rect => Math.abs(rect.top - row[0].top) < 2) &&
        (!index || row[0].top >= Math.max(...bounds[index - 1].map(rect => rect.bottom))));
    }, columns);
    for (let replacement = 0; replacement < 5; replacement++) {
      await page.evaluate(() => window.replacePreviewPost(1));
      await expect.poll(aligned).toBe(true);
    }
    await page.evaluate(() => window.replacePreviewPost(2, true));
    await expect.poll(aligned).toBe(true);
    await page.evaluate(() => scrollTo(0, document.scrollingElement.scrollHeight));
    await expect(page.locator('[data-bxl-index="0"]')).toHaveCount(0);
    await page.evaluate(() => scrollTo(0, 0));
    await expect.poll(aligned).toBe(true);
  });
}

for (const [width, columns] of [[650, 1], [950, 2], [1300, 3], [1700, 4]]) {
  test(`not interested: ${columns} columns stay aligned through feedback and undo`, async ({ page }) => {
    await page.goto(`/home?virtual=1&width=${width}`);
    await page.evaluate(() => enableTestGrids());
    const grid = page.locator('#timeline');
    await expect(grid).toHaveCSS('--bxl-columns', String(columns));
    await expect(grid.locator('[data-bxl-index="6"]')).toHaveCount(1);

    // Replace two adjacent tweets and let the native undo button restore each node.
    const start = columns === 2 ? 1 : 2;
    await page.evaluate(start => {
      window.freezePreviewOffsets(true);
      for (const id of [start, start + 1]) {
        const cell = document.querySelector(`[data-source-index="${id}"]`);
        const original = cell.firstElementChild;
        const notice = document.createElement('div');
        notice.style.cssText = 'display: flex; justify-content: space-between; align-items: start; padding: 16px; min-height: 160px';
        notice.innerHTML = '보내주신 피드백은 타임라인을 개선하는 데 사용됩니다. <button>실행 취소</button>';
        notice.querySelector('button').onclick = () => notice.replaceWith(original);
        original.replaceWith(notice);
      }
    }, start);

    const check = async count => {
      await expect(grid.locator('[data-bxl-cell="other"]')).toHaveCount(count);
      await expect.poll(() => grid.evaluate((grid, columns) => {
        const rect = cell => cell.firstElementChild.getBoundingClientRect();
        const tweets = [...grid.querySelectorAll('[data-bxl-cell="tweet"]')].map(rect);
        const notices = [...grid.querySelectorAll('[data-bxl-cell="other"]')].map(rect);
        const cards = [...tweets, ...notices];
        return tweets.every((card, i) => Math.abs(card.top - tweets[i - i % columns].top) < 1) &&
          cards.every((card, i) => cards.slice(i + 1).every(other =>
            card.bottom <= other.top || other.bottom <= card.top ||
            card.right <= other.left || other.right <= card.left));
      }, columns)).toBe(true);
    };

    await check(2);
    await page.evaluate(() => window.freezePreviewOffsets(false));
    await expect.poll(() => page.evaluate(() => window.previewNativeOffsetsMatch())).toBe(true);
    await check(2);
    await grid.locator('[data-source-index="0"] button').click();
    for (const remaining of [1, 0]) {
      await grid.getByRole('button', { name: '실행 취소' }).last().click();
      await check(remaining);
    }
    await expect(grid.locator(`[data-source-index="${start}"]`)).toHaveAttribute('data-bxl-index', String(start));
  });
}

for (const [width, columns] of [[650, 1], [950, 2], [1300, 3], [1700, 4]]) {
  test(`delayed native offsets: ${columns} columns survive media growth after scrolling`, async ({ page }) => {
    await page.goto(`/i/history/likes?virtual=1&width=${width}`);
    await runChecks(page, '#run', 'previewResults');
    await page.evaluate(() => window.freezePreviewOffsets(true));
    const offsets = await page.locator('[data-bxl-cell="tweet"]').evaluateAll(cells => Object.fromEntries(cells.map(cell => [cell.dataset.sourceIndex, cell.style.transform])));
    await page.locator('[data-source-index="0"] .media').evaluate(media => { media.style.height = '950px'; });
    const aligned = () => page.locator('[data-bxl-cell="tweet"]').evaluateAll(cells => {
      if (cells.length < 2) return false;
      const columns = Number(cells[0].parentElement.style.getPropertyValue('--bxl-columns'));
      const rows = new Map();
      for (const cell of cells) {
        const row = Math.floor(Number(cell.dataset.bxlIndex) / columns);
        if (!rows.has(row)) rows.set(row, []);
        rows.get(row).push(cell.firstElementChild.getBoundingClientRect());
      }
      const bounds = [...rows.values()];
      return bounds.every((row, index) => row.every(rect => Math.abs(rect.top - row[0].top) < 2) &&
        (!index || row[0].top >= Math.max(...bounds[index - 1].map(rect => rect.bottom))));
    });
    await expect.poll(aligned).toBe(true);
    // Growth may unmount the tail of the native window. Surviving cells keep
    // their stale X-owned offsets while their visual cards remain aligned.
    expect(await page.locator('[data-bxl-cell="tweet"]').evaluateAll((cells, saved) =>
      cells.every(cell => cell.style.transform === saved[cell.dataset.sourceIndex]), offsets)).toBe(true);
    await page.evaluate(() => window.freezePreviewOffsets(false));
    await page.locator('[data-source-index="0"] .media').evaluate(media => { media.style.height = ''; });
    await expect.poll(() => page.evaluate(() => window.previewNativeOffsetsMatch())).toBe(true);
    await expect.poll(aligned).toBe(true);
  });
}

test('a real failed media request cannot leave autoplay permission behind', async ({ page }) => {
  await page.goto('/i/history/likes');
  await expect(page.locator('[data-bxl-grid]')).toBeVisible();
  await page.evaluate(() => {
    const player = document.createElement('div'); player.dataset.testid = 'videoPlayer';
    const video = document.createElement('video'); video.id = 'failed-video';
    video.src = 'data:video/mp4;base64,AAAA'; video.muted = true;
    const button = document.createElement('button'); button.id = 'failed-play'; button.textContent = 'Play invalid media';
    button.onclick = () => video.play().catch(error => { window.failedPlayResult = error.name; });
    player.append(video, button); document.querySelector('article').append(player);
  });
  await page.waitForFunction(() => document.querySelector('#failed-video').error !== null);
  await page.locator('#failed-play').click();
  await page.waitForFunction(() => window.failedPlayResult);
  await expect(page.locator('#failed-video')).not.toHaveAttribute('data-bxl-video-manual', '');
  expect(await page.locator('#failed-video').evaluate(video => video.play().then(() => 'played', error => error.name))).toBe('NotAllowedError');
});

test('real media blocks autoplay retries, accepts trusted input, and stops again after pause', async ({ page }) => {
  await page.goto('/i/history/likes?videos=1');
  await expect(page.locator('video')).toHaveCount(4);
  await expect(page.locator('#video-status')).toHaveText('영상 재생 0/4');
  await page.getByRole('button', { name: '빠른 재생 재시도 테스트' }).click();
  await expect(page.locator('#video-retries')).toHaveText('재시도 1000회 · 실제 재생 0회 · 일시정지 0회 · 프레임 유지');
  await page.locator('#video-toggle-1').click();
  await expect(page.locator('#video-status')).toHaveText('영상 재생 1/4');
  await page.locator('#video-toggle-1').click();
  await expect(page.locator('#video-status')).toHaveText('영상 재생 0/4');
  await page.locator('#video-autoplay').click();
  expect(await page.locator('video').evaluateAll(videos => videos.every(video => video.paused))).toBe(true);
});

for (const locale of ['ko', 'en', 'ja']) {
  test(`popup ${locale}: changing preferences survives reload`, async ({ page }) => {
    await page.goto(`/popup.html?lang=${locale}`);
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await page.locator('#mode-home').selectOption('grid');
    await page.locator('#tweet-popup').check();
    await page.locator('#enabled').uncheck();
    await page.reload();
    await expect(page.locator('#enabled')).not.toBeChecked();
    await expect(page.locator('#mode-home')).toHaveValue('grid');
    await expect(page.locator('#tweet-popup')).toBeChecked();
    await expect(page.locator('#tweet-popup')).toBeDisabled();
    await page.locator('#enabled').check();
    await expect(page.locator('#mode-home')).toBeEnabled();
  });
}
