const { createRequire } = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const requireBrowser = process.env.BROWSER_TOOLS_DIR ? createRequire(path.join(path.resolve(process.env.BROWSER_TOOLS_DIR), 'package.json')) : require;
const { chromium } = requireBrowser('playwright');

const origin = 'https://bfo.test';
const root = path.resolve(__dirname, '../extension');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', headless: true, args: ['--no-sandbox'] });
  try {
    for (const mode of ['success', 'unknown', 'rejected', 'limited', 'refresh-failed', 'account-changed']) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const saved = new Map(), writes = [], errors = [];
      const folders = [
        { id: 10, title: '电影', items: [{ id: 1 }, { id: 2, attr: 9 }] },
        { id: 11, title: '纪录片', items: [{ id: 3, attr: 9 }] },
        { id: 12, title: '动画', items: [] },
        { id: 13, title: '未选收藏夹', items: [{ id: 4, attr: 9 }] }
      ];
      let uid = '123', resourceReads = 0, releaseWrite;
      const writeGate = new Promise(resolve => { releaseWrite = resolve; });
      await context.exposeBinding('mockExtension', (_source, action, value) => {
        if (action === 'get') return { [value]: saved.get(value) };
        if (action === 'set') for (const [key, item] of Object.entries(value)) saved.set(key, item);
        if (action === 'cookie') return { value: value.name === 'DedeUserID' ? uid : 'mock-only' };
        if (action === 'message') return { ok: true };
      });
      await context.addInitScript(() => {
        let now = Date.now();
        Date.now = () => now;
        window.advanceClock = () => { now += 1500; };
        window.chrome = {
          storage: { local: { get: key => mockExtension('get', key), set: value => mockExtension('set', value) } },
          cookies: { get: value => mockExtension('cookie', value), onChanged: { addListener() {} } },
          runtime: { sendMessage: value => mockExtension('message', value) }
        };
      });
      await context.route('**/*', async route => {
        const req = route.request(), url = new URL(req.url());
        if (url.origin === origin) {
          const file = path.join(root, url.pathname.slice(1));
          assert(file.startsWith(root + path.sep));
          return route.fulfill({ contentType: file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html', body: fs.readFileSync(file) });
        }
        assert.equal(url.origin, 'https://api.bilibili.com');
        await req.frame().evaluate(() => window.advanceClock());
        const reply = (data, code = 0) => route.fulfill({ json: { code, data } });
        if (url.pathname.endsWith('/list-all')) {
          if (mode === 'refresh-failed' && writes.length) return reply(null, -403);
          return reply({ list: folders.map(({ items, ...folder }) => ({ ...folder, media_count: items.length })) });
        }
        if (url.pathname.endsWith('/resource/list')) {
          resourceReads++;
          const folder = folders.find(folder => folder.id === Number(url.searchParams.get('media_id')));
          return reply({ info: { media_count: folder.items.length }, has_more: false, medias: folder.items.map(item => ({ type: 2, title: '视频', ...item })) });
        }
        assert.equal(url.pathname, '/x/v3/fav/resource/clean');
        assert.equal(req.method(), 'POST');
        const form = new URLSearchParams(req.postData());
        const id = Number(form.get('media_id'));
        assert.deepEqual(Object.fromEntries(form), { media_id: String(id), csrf: 'mock-only' });
        writes.push(id);
        if (mode === 'success' && id === 10) await writeGate;
        if (id === 11 && mode === 'rejected') return reply(null, -403);
        if (id === 11 && mode === 'limited') return reply(null, -352);
        const folder = folders.find(folder => folder.id === id);
        folder.items = folder.items.filter(item => item.attr !== 9);
        if (id === 11 && mode === 'unknown') return route.abort('failed');
        return reply(null);
      });
      const page = await context.newPage();
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(origin + '/manager.html');
      assert.equal(await page.locator('#clean-invalid').isDisabled({ timeout: 5000 }), true);
      await page.locator('#connect').click();
      await page.locator('#folders-open').click();
      for (const id of [10, 11, 12]) await page.locator(`[data-folder-id="${id}"] input`).check();
      await page.locator('#search').fill('电影');
      await page.locator('[data-close="directory-dialog"]').click();
      await page.locator('#generate').click();
      await page.locator('#review').waitFor({ state: 'visible' });

      const previewReads = resourceReads;
      await page.locator('#clean-invalid').click();
      const dialog = page.locator('#cleanup-dialog');
      await dialog.waitFor();
      assert.deepEqual(await dialog.locator('li span:first-child').allTextContents(), ['电影', '纪录片', '动画']);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(await page.locator('#review').isEnabled(), true);
      assert.deepEqual(writes, []);

      await page.locator('#clean-invalid').click();
      if (mode === 'account-changed') uid = '456';
      await page.locator('#cleanup-confirm').click();
      if (mode === 'success') {
        try {
          await page.waitForFunction(() => document.querySelector('#cleanup-summary').textContent.includes('正在清理“电影”'));
          await page.keyboard.press('Escape');
          assert.equal(await dialog.isVisible(), true);
          assert.equal(await page.locator('#cleanup-close').isDisabled(), true);
          assert.equal(await page.locator('#generate').isDisabled(), true);
        } finally { releaseWrite(); }
      }
      await page.waitForFunction(() => document.querySelector('#cleanup-close').textContent === '关闭');
      assert.equal(await page.locator('#cleanup-confirm').isVisible(), false);
      const message = await page.locator('#cleanup-summary').innerText();
      const states = await dialog.locator('li span:last-child').allTextContents();
      if (mode === 'account-changed') {
        assert.deepEqual(writes, []);
        assert.match(message, /账号/);
      } else if (['success', 'refresh-failed'].includes(mode)) {
        assert.deepEqual(writes, [10, 11, 12]);
        assert.deepEqual(states, ['清理成功', '清理成功', '清理成功']);
        assert.match(message, mode === 'success' ? /已清理 3 个/ : /目录刷新失败/);
      } else {
        assert.deepEqual(writes, [10, 11]);
        assert.deepEqual(states, ['清理成功', mode === 'unknown' ? '结果待核对' : '清理失败', '未执行']);
      }
      await page.locator('#cleanup-close').click();
      if (mode !== 'account-changed') {
        assert.equal(await page.locator('#review').isVisible(), false);
        assert.deepEqual(folders[0].items.map(item => item.id), [1]);
        assert.deepEqual(folders[3].items.map(item => item.id), [4]);
      }
      if (mode === 'limited') assert.equal(await page.locator('#clean-invalid').isDisabled(), true);
      assert.equal(resourceReads, previewReads, 'Cleanup should not scan video pages');
      if (mode === 'success') {
        await page.locator('#folders-open').click();
        assert.equal(await page.locator('[data-folder-id="10"] .folder-count').innerText(), '1');
      }
      assert.deepEqual(errors, []);
      await context.close();
    }
    console.log('PASS selected-folder cleanup: scope across filters, cancellation, stale preview, official endpoint and CSRF, valid and unselected videos, partial stop, rate limit, refresh failure, account mismatch, and mobile layout.');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
