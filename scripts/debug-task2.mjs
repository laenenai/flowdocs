import {chromium} from 'playwright';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.env.WEB_URL ?? 'http://localhost:5173';
const browser = await chromium.launch({channel: 'chrome', headless: true});

async function makeUser(context, name) {
  await context.addInitScript(
    ({key, value}) => window.localStorage.setItem(key, JSON.stringify(value)),
    {
      key: 'lexical-collab:user',
      value: {name, color: name === 'Alice' ? '#2563eb' : '#16a34a'},
    },
  );
}

const contextA = await browser.newContext({acceptDownloads: true});
await makeUser(contextA, 'Alice');
const pageA = await contextA.newPage();
pageA.on('console', (message) => {
  if (message.type() === 'error') {
    console.error('page A console:', message.text());
  }
});

await pageA.goto(BASE);
await pageA.getByRole('button', {name: 'New document'}).click();
await pageA.waitForURL(/\/doc\//);
const documentUrl = pageA.url();
const documentId = documentUrl.split('/').pop();
console.log('document:', documentId);

await pageA.locator('.lce-content').waitFor({state: 'visible'});
await pageA.locator('.lce-connection--connected').waitFor({timeout: 15000});
await pageA.locator('.lce-content').click();
await pageA.keyboard.type('Hello from Playwright.');
await pageA.waitForTimeout(500);

const contextB = await browser.newContext();
await makeUser(contextB, 'Bob');
const pageB = await contextB.newPage();
await pageB.goto(documentUrl);
await pageB.locator('.lce-content').waitFor({state: 'visible'});
await pageB.locator('.lce-connection--connected').waitFor({timeout: 15000});
await pageB.waitForFunction(
  () => document.querySelector('.lce-content')?.textContent?.includes('Hello from Playwright.'),
  undefined,
  {timeout: 15000},
);
console.log('two-client sync: ok');

await pageB.locator('.lce-content').click();
await pageB.keyboard.press('End');
await pageB.keyboard.type(' Reply from Bob.');
await pageA.waitForFunction(
  () => document.querySelector('.lce-content')?.textContent?.includes('Reply from Bob.'),
  undefined,
  {timeout: 15000},
);
console.log('bidirectional sync: ok');

await pageA.locator('.lce-content').click();
await pageA.keyboard.press('Home');
await pageA.keyboard.down('Shift');
for (let index = 0; index < 5; index += 1) {
  await pageA.keyboard.press('ArrowRight');
}
await pageA.keyboard.up('Shift');
await pageA.locator('.lce-floating-toolbar').waitFor({timeout: 15000});
const overlapsMainToolbar = await pageA.evaluate(() => {
  const floating = document.querySelector('.lce-floating-toolbar');
  const main = document.querySelector('.lce-toolbar');
  if (floating === null || main === null) {
    return true;
  }
  const a = floating.getBoundingClientRect();
  const b = main.getBoundingClientRect();
  return (
    a.top < b.bottom && a.bottom > b.top && a.left < b.right && a.right > b.left
  );
});
if (overlapsMainToolbar) {
  throw new Error('Floating toolbar overlaps the main toolbar');
}
console.log('floating toolbar clear of main toolbar: ok');
await pageA
  .locator('.lce-floating-toolbar')
  .getByRole('button', {name: 'Bold', exact: true})
  .click();
await pageA.locator('.lce-content strong').first().waitFor({timeout: 15000});
console.log('floating toolbar: ok');

await pageA.waitForFunction(
  () => document.querySelectorAll('.lce-presence-user').length >= 2,
  undefined,
  {timeout: 15000},
);
const presenceNames = await pageA.locator('.lce-presence-name').allTextContents();
console.log('presence:', presenceNames);

const [download] = await Promise.all([
  pageA.waitForEvent('download'),
  pageA.getByRole('button', {name: 'Export Markdown'}).click(),
]);
const downloadPath = await download.path();
const exported = fs.readFileSync(downloadPath, 'utf8');
// The floating-toolbar step bolds part of the typed text, so compare with
// inline emphasis markers stripped.
const exportedText = exported.replace(/[*_~`]/g, '');
if (!exportedText.includes('Hello from Playwright.')) {
  throw new Error(`Export missing typed text: ${JSON.stringify(exported)}`);
}
console.log('markdown export: ok');

const importPath = path.join(os.tmpdir(), `lexical-import-${Date.now()}.md`);
fs.writeFileSync(
  importPath,
  '# Imported heading\n\nThis came from a Markdown file.\n\n- one\n- two\n',
  'utf8',
);
pageA.once('dialog', (dialog) => dialog.accept());
await pageA.locator('input[type=file]').setInputFiles(importPath);
await pageA.waitForFunction(
  () =>
    document.querySelector('.lce-content')?.textContent?.includes('This came from a Markdown file.'),
  undefined,
  {timeout: 15000},
);
console.log('markdown import: ok');

await pageA.reload();
await pageA.locator('.lce-connection--connected').waitFor({timeout: 15000});
await pageA.waitForFunction(
  () =>
    document.querySelector('.lce-content')?.textContent?.includes('This came from a Markdown file.'),
  undefined,
  {timeout: 15000},
);
console.log('persistence after reload: ok');

await pageA.locator('.lce-content').click();
await pageA.keyboard.press('End');
await pageA.getByRole('button', {name: 'Insert 3 by 3 table'}).click();
await pageA.locator('.lce-content table').waitFor({timeout: 15000});
const tableBlocks = await pageA.evaluate(async (id) => {
  const response = await fetch(`/api/documents/${id}/blocks`);
  return response.json();
}, documentId);
if (!tableBlocks.blocks.some((block) => block.type === 'table')) {
  throw new Error('Table block was not exposed by the blocks API');
}
console.log('table insertion + block ids: ok');

await pageA.locator('.lce-content p').first().click();
await pageA.keyboard.press('Home');
await pageA.keyboard.down('Shift');
for (let index = 0; index < 12; index += 1) {
  await pageA.keyboard.press('ArrowRight');
}
await pageA.keyboard.up('Shift');
// Scope to the main toolbar: the floating selection toolbar has its own
// identically labeled button while a text selection is active.
await pageA.locator('.lce-toolbar').getByRole('button', {name: 'Add comment'}).click();
const commentsPanel = pageA.locator('.lce-comments');
await commentsPanel.waitFor({timeout: 15000});
const inlineComposer = pageA.locator('.lce-inline-comment');
await inlineComposer.waitFor({timeout: 15000});
await inlineComposer.getByLabel('Comment body').fill('Please review this section.');
await inlineComposer.getByRole('button', {name: 'Add comment', exact: true}).click();
await commentsPanel.getByText('Please review this section.').waitFor({timeout: 15000});
console.log('comment create: ok');

const commentMark = pageA.locator('.lce-comment-mark').first();
await commentMark.waitFor({timeout: 15000});
const markBackground = await commentMark.evaluate(
  (element) => getComputedStyle(element).backgroundColor,
);
if (markBackground === 'rgba(0, 0, 0, 0)' || markBackground === 'transparent') {
  throw new Error('Comment mark has no visible background');
}
console.log('comment highlight: ok');

// Cancel regression: starting a second comment adds a pending selection mark;
// canceling removes only that mark and leaves committed comment marks intact.
console.log('DEBUG paragraphs:', await pageA.locator('.lce-content p').allTextContents());
console.log('DEBUG heading:', await pageA.locator('.lce-content h1').allTextContents());
console.log('DEBUG marks before 2nd attempt:', await pageA.locator('.lce-comment-mark').allTextContents());
const h1Box = await pageA.locator('.lce-content h1').evaluate((element) => {
  const rect = element.getBoundingClientRect();
  return {x: rect.x, y: rect.y, width: rect.width, height: rect.height, text: element.textContent};
});
console.log('DEBUG h1 box:', h1Box);
await pageA.locator('.lce-content h1').click();
console.log('DEBUG selection after click:', await pageA.evaluate(() => {
  const selection = window.getSelection();
  return selection === null ? null : {text: selection.toString(), off: selection.anchorOffset, node: selection.anchorNode?.nodeName};
}));
await pageA.keyboard.press('Home');
console.log('DEBUG selection after Home:', await pageA.evaluate(() => {
  const selection = window.getSelection();
  return selection === null ? null : {text: selection.toString(), off: selection.anchorOffset, node: selection.anchorNode?.nodeName};
}));
await pageA.keyboard.down('Shift');
for (let index = 0; index < 8; index += 1) {
  await pageA.keyboard.press('ArrowRight');
}
await pageA.keyboard.up('Shift');
console.log('DEBUG selection after shift:', await pageA.evaluate(() => window.getSelection()?.toString() ?? null));
await pageA.locator('.lce-toolbar').getByRole('button', {name: 'Add comment'}).click();
const cancelComposer = pageA.locator('.lce-inline-comment');
await cancelComposer.waitFor({timeout: 15000});
const debugMarks = await pageA.locator('.lce-comment-mark').allTextContents();
console.log('DEBUG marks:', debugMarks.length, JSON.stringify(debugMarks));
console.log('DEBUG quote in composer:', await cancelComposer.locator('blockquote').textContent());
await pageA.screenshot({path: '/private/var/folders/q3/dlgng8c97rx0z1whm31ltgn00000gn/T/opencode/debug-task2.png', fullPage: true});
if ((await pageA.locator('.lce-comment-mark').count()) !== 2) {
  throw new Error('Second comment attempt did not add a pending selection mark');
}
await cancelComposer.getByRole('button', {name: 'Cancel', exact: true}).click();
await cancelComposer.waitFor({state: 'detached', timeout: 15000});
const remainingMarks = pageA.locator('.lce-comment-mark');
if ((await remainingMarks.count()) !== 1) {
  throw new Error('Cancel did not remove the pending comment mark');
}
if (!((await remainingMarks.first().textContent()) ?? '').includes('This came fro')) {
  throw new Error('Cancel removed the committed comment mark');
}
console.log('comment cancel: ok');

await pageA.mouse.move(5, 5);
await commentsPanel.locator('.lce-comment-card').first().hover();
await pageA.locator('.lce-comment-mark--active').first().waitFor({
  timeout: 15000,
});
await pageA.mouse.move(5, 5);
await pageA
  .locator('.lce-comment-mark--active')
  .first()
  .waitFor({state: 'detached', timeout: 15000});
console.log('active comment highlight: ok');

const gutterComment = pageA.locator('.lce-block-gutter-comment').first();
await gutterComment.waitFor({timeout: 15000});
if ((await gutterComment.textContent())?.trim() !== '1') {
  throw new Error('Block gutter did not show one open comment');
}
console.log('gutter comment count: ok');

await commentsPanel.getByLabel('Reply to comment').fill('Looks good to me.');
await commentsPanel.getByRole('button', {name: 'Reply'}).click();
await commentsPanel.getByText('Looks good to me.').waitFor({timeout: 15000});
console.log('comment reply: ok');

await commentsPanel.getByRole('button', {name: 'Resolve'}).click();
await commentsPanel.getByRole('button', {name: 'Reopen'}).waitFor({timeout: 15000});
await pageA
  .locator('.lce-comment-mark')
  .first()
  .waitFor({state: 'detached', timeout: 15000});
await pageA
  .locator('.lce-comment-mark--active')
  .first()
  .waitFor({state: 'detached', timeout: 15000});
console.log('comment resolve: ok');
console.log('resolved highlight hidden: ok');

await pageA.reload();
await pageA.locator('.lce-connection--connected').waitFor({timeout: 15000});
await pageA.getByRole('button', {name: /Comments/}).click();
await pageA
  .locator('.lce-comments')
  .getByText('Please review this section.')
  .waitFor({timeout: 15000});
console.log('comments from server after reload: ok');

const firstParagraph = pageA.locator('.lce-content p').first();
await firstParagraph.hover();
const visibleGutter = pageA.locator('.lce-block-gutter-row--visible').first();
await visibleGutter.waitFor({timeout: 15000});
await visibleGutter.getByRole('button', {name: 'Drag to move block'}).waitFor();
const blocksBeforeInsert = await pageA.evaluate(async (id) => {
  const response = await fetch(`/api/documents/${id}/blocks`);
  return (await response.json()).blocks.length;
}, documentId);
await visibleGutter.getByRole('button', {name: 'Insert block below'}).click();
await pageA.keyboard.type('Inserted from the block gutter.');
await pageA.waitForFunction(
  () =>
    document.querySelector('.lce-content')?.textContent?.includes('Inserted from the block gutter.'),
  undefined,
  {timeout: 15000},
);
const blocksAfterInsert = await pageA.evaluate(async (id) => {
  const response = await fetch(`/api/documents/${id}/blocks`);
  return (await response.json()).blocks.length;
}, documentId);
if (blocksAfterInsert <= blocksBeforeInsert) {
  throw new Error('Gutter insert did not add a block');
}
console.log('gutter insert + drag handle: ok');

await pageA.getByRole('button', {name: 'History'}).click();
const historyPanel = pageA.locator('.history-panel');
await historyPanel.waitFor({timeout: 15000});
await pageA.locator('.history-item').first().waitFor({timeout: 15000});
await pageA.locator('.history-item').first().click();
await pageA.locator('.history-markdown').waitFor({timeout: 15000});
const historyText = await pageA.locator('.history-list').textContent();
if (!historyText?.includes('Alice') && !historyText?.includes('Bob')) {
  throw new Error('History did not show an actor');
}
console.log('history list + preview: ok');
await pageA.getByRole('button', {name: 'Close history'}).click();

await pageA.screenshot({
  path: 'docs/screenshots/editor-e2e.png',
  fullPage: true,
});
console.log('screenshot: docs/screenshots/editor-e2e.png');

await contextA.close();
await contextB.close();
await browser.close();
