import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from '/root/node_modules/playwright/index.mjs';

const html = await readFile(new URL('../clients/src/connect.html', import.meta.url), 'utf8');
const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
try {
    for (const width of [360, 1152]) {
        const page = await browser.newPage({ viewport: { width, height: 740 } });
        await page.route('https://connect.invalid/**', route => route.fulfill({ body: 'OK' }));
        await page.setContent(html.replace('SERVER_VALUE', '').replace('ERROR_STATE', 'hidden'));
        assert.equal(await page.evaluate(() => document.body.scrollWidth), width);
        const field = page.getByLabel('Server URL');
        const submit = page.getByRole('button', { name: 'Connect' });
        for (const bad of ['http://host', 'https://user@host', 'https://host/path']) {
            await field.fill(bad);
            await submit.click();
            assert.equal(await field.evaluate(node => node.validity.valid), false);
        }
        await field.fill('https://dev.example:8443');
        await submit.click();
        await page.waitForURL('https://connect.invalid/**');
        assert.equal(new URL(page.url()).searchParams.get('server'), 'https://dev.example:8443');
        await page.close();
    }
} finally {
    await browser.close();
}
