// The browser upload tray, in a real (headless) Chrome on a throttled network:
// progress and speed while several files go up, the terminal staying usable
// meanwhile, and the @path references ending up in the right session.
//
// Run: node test/manual/webapp-upload-e2e.js   (needs Google Chrome + tmux;
// CHROME=/path/to/chrome overrides the browser)
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const { Cdp, getJson, tmuxSandbox, wait } = require('./cdp-harness');

const SOCKET = 'webupload';
const WEB_PORT = 8905;
const WEB_TOKEN = 'webuploadtoken';
const CDP_PORT = 9252;
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHOTS = process.env.SHOTS_DIR || os.tmpdir();
const KB = 1024;

async function main() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'tmux-desk-webupload-'));
  const project = path.join(scratch, 'project');
  const other = path.join(scratch, 'other');
  const home = path.join(scratch, 'home');
  for (const dir of [project, other, home]) fs.mkdirSync(dir, { recursive: true });
  for (let n = 0; n < 40; n += 1) fs.writeFileSync(path.join(project, `old-${String(n).padStart(2, '0')}.txt`), 'x');
  const source = (name, size) => {
    const file = path.join(scratch, name);
    fs.writeFileSync(file, crypto.randomBytes(size));
    return file;
  };
  const logs = ['a.log', 'b.log', 'c.log'].map((name) => source(name, 300 * KB));
  const photos = ['one.jpg', 'two.jpg'].map((name) => source(name, 250 * KB));
  const docs = ['d1.bin', 'd2.bin', 'd3.bin'].map((name) => source(name, 300 * KB));
  const slow = source('slow.bin', 3 * KB * KB);
  const large = source('large.bin', 7 * KB * KB + 1); // crosses base64 chunk borders, unpadded length
  const tooLarge = path.join(scratch, 'huge.iso');
  fs.writeFileSync(tooLarge, '');
  fs.truncateSync(tooLarge, 33 * KB * KB);

  const sandbox = tmuxSandbox(SOCKET);
  sandbox.kill();
  // `cat` echoes what is typed, so the pane shows exactly the input it got.
  sandbox.tmux('new-session', '-d', '-s', 'proj', '-c', project, 'cat');
  sandbox.tmux('new-session', '-d', '-s', 'other', '-c', other, 'cat');
  const pane = (name) => sandbox.tmux('capture-pane', '-p', '-J', '-t', name).replace(/\n/g, '');

  const server = spawn(process.execPath, ['src/server/index.js'], {
    env: {
      ...process.env,
      HOME: home, // staged uploads go under ~/Library/Caches
      TMUX_DESK_SOCKET: SOCKET,
      TMUX_DESK_WEB_TOKEN: WEB_TOKEN,
      TMUX_DESK_WEB_PORT: String(WEB_PORT),
      TMUX_DESK_PREFERENCES_FILE: path.join(scratch, 'prefs', 'preferences.json'),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  server.stderr.on('data', (chunk) => process.stderr.write(`[server] ${chunk}`));
  const chrome = spawn(CHROME, [
    '--headless=new', `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${path.join(scratch, 'chrome')}`,
    '--no-first-run', '--lang=zh-CN', '--window-size=390,844', 'about:blank',
  ], { stdio: 'ignore' });

  const results = [];
  const check = (label, ok, got) => {
    results.push(ok);
    console.log(`${ok ? '✔' : '✘'} ${label}${ok || got === undefined ? '' : ` (got ${JSON.stringify(got)})`}`);
  };
  try {
    let page = null;
    for (let attempt = 0; attempt < 60 && !page; attempt += 1) {
      await wait(250);
      try { page = (await getJson(`http://127.0.0.1:${CDP_PORT}/json`)).find((target) => target.type === 'page'); } catch {}
    }
    const cdp = new Cdp(new WebSocket(page.webSocketDebuggerUrl, { perMessageDeflate: false }));
    await new Promise((resolve) => cdp.ws.on('open', resolve));
    const pageErrors = [];
    cdp.ws.on('message', (raw) => {
      const { method, params } = JSON.parse(raw);
      if (method === 'Runtime.exceptionThrown') pageErrors.push(params.exceptionDetails.exception?.description);
      // The real endpoint would replace this machine's clipboard.
      if (method === 'Fetch.requestPaused') {
        cdp.send('Fetch.fulfillRequest', {
          requestId: params.requestId, responseCode: 200,
          body: Buffer.from(JSON.stringify({ ok: true, clipboard: true, path: '/tmp/shot.png' })).toString('base64'),
        });
      }
    });
    for (const domain of ['Runtime', 'Page', 'DOM', 'Network']) await cdp.send(`${domain}.enable`);
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/paste-image*' }] });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

    const until = async (expression, timeout = 8000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        if (await cdp.evaluate(expression)) return true;
        await wait(60);
      }
      return false;
    };
    const shot = async (name) => {
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(SHOTS, name), Buffer.from(data, 'base64'));
    };
    const throttle = (bytesPerSecond) => cdp.send('Network.emulateNetworkConditions', {
      offline: false, latency: 5, downloadThroughput: -1, uploadThroughput: bytesPerSecond,
    });
    const pick = async (selector, files) => {
      const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
      const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
      await cdp.send('DOM.setFileInputFiles', { nodeId, files });
    };
    const tray = () => cdp.evaluate(`({
      slot: document.getElementById('upload-tray').parentElement.id,
      visible: document.getElementById('upload-tray').getClientRects().length > 0,
      title: document.getElementById('upload-title').textContent,
      stats: document.getElementById('upload-stats').textContent,
      action: document.getElementById('upload-action').hidden ? null : document.getElementById('upload-action').textContent,
      rows: [...document.querySelectorAll('.file-transfer')].map((row) => [row.dataset.status, row.querySelector('.file-transfer-meta').textContent]),
    })`);
    // A real click, so focus moves the way it would for a user.
    const click = async (selector) => {
      const box = await cdp.evaluate(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      await cdp.mouse('mousePressed', box.x, box.y);
      await cdp.mouse('mouseReleased', box.x, box.y);
    };
    const open = async (name) => {
      await cdp.evaluate(`[...document.querySelectorAll('.session-card')].find((card) => card.textContent.includes('${name}')).click()`);
      await until(`document.querySelector('.xterm-screen') !== null && document.activeElement?.className === 'xterm-helper-textarea'`);
      await wait(500);
    };
    const idle = (timeout) => until(`!['active'].includes(document.getElementById('upload-tray').dataset.state) || document.getElementById('upload-tray').hidden`, timeout);
    const screen = () => cdp.evaluate(`(() => { const r = document.querySelector('#terminal-container').getBoundingClientRect(); return [r.top, r.height].join(); })()`);

    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${WEB_PORT}/?token=${WEB_TOKEN}` });
    await until(`document.querySelectorAll('.session-card').length >= 2`);
    await open('proj');
    // Phone clients keep the textarea read-only until the keyboard is asked for.
    await cdp.evaluate(`document.querySelector('.xterm-helper-textarea').readOnly = false`);
    check('tray stays out of sight when idle', !(await tray()).visible);

    // ---- several files into the prompt, typing meanwhile
    const before = await screen();
    await throttle(400 * KB);
    await pick('#file-input', logs);
    await until(`/\\/s/.test(document.getElementById('upload-stats').textContent)`);
    let now = await tray();
    check('batch headline', /^正在上传 [123]\/3$/.test(now.title), now.title);
    check('percent, speed and time left', /^\d+% · [\d.]+ (KB|MB)\/s · 剩 \d+ 秒$/.test(now.stats), now.stats);
    check('collapsed by default, with no cancel button to hit by accident', now.rows.length === 0 && now.action === null, now);
    check('terminal keeps its size', await screen() === before);
    // `cat` in a fresh pane: the cursor is on the very first line.
    const uncovered = `(() => {
      const tray = document.getElementById('upload-tray').getBoundingClientRect();
      const cursor = document.querySelector('.xterm-cursor').getBoundingClientRect();
      return cursor.bottom < tray.top || cursor.top > tray.bottom;
    })()`;
    check('tray keeps off the line being typed on', await cdp.evaluate(uncovered));
    await shot('webapp-upload-collapsed.png');
    await cdp.send('Input.insertText', { text: 'look at ' });
    await click('#upload-toggle');
    check('tray click leaves the terminal focused', await cdp.evaluate(`document.activeElement?.className === 'xterm-helper-textarea'`));
    await cdp.send('Input.insertText', { text: 'these ' });
    check('one row per file, the running one with its own speed', await until(`document.querySelectorAll('.file-transfer').length === 3
      && /^[\\d.]+ KB \\/ 300 KB · \\d+% · [\\d.]+ KB\\/s$/.test(document.querySelector('.file-transfer[data-status="running"] .file-transfer-meta')?.textContent)`), (await tray()).rows);
    await until(`parseInt(document.getElementById('upload-stats').textContent, 10) >= 60`);
    now = await tray();
    const speed = parseFloat(now.stats.split(' · ')[1]);
    check(`speed matches the 400 KB/s limit, less base64 overhead (${now.stats})`, speed > 200 && speed < 450);
    check('typing went through during the upload', pane('proj').includes('look at these'), pane('proj'));
    await shot('webapp-upload-expanded.png');
    await idle(15000);
    await wait(400);
    const typed = pane('proj');
    check('references typed together, in order, after the text',
      /look at these @\S+\/uploads\/a-\w{6}\.log @\S+\/uploads\/b-\w{6}\.log @\S+\/uploads\/c-\w{6}\.log/.test(typed), typed);
    await shot('webapp-upload-done.png');

    // ---- leave mid-upload: nothing may be typed into the wrong session
    await pick('#file-input', photos);
    await until(`/^正在上传/.test(document.getElementById('upload-title').textContent)`);
    await cdp.evaluate(`document.getElementById('back-btn').click()`);
    await wait(500);
    now = await tray();
    check('tray follows to the session list', now.slot === 'upload-slot-list' && now.visible && /%/.test(now.stats), now);
    await shot('webapp-upload-list.png');
    await open('other');
    await idle(15000);
    await wait(300);
    now = await tray();
    check('finished files wait for their session', now.title === '2 个文件待引用' && now.action === '清除', now);
    check('the other session got nothing typed', !pane('other').includes('@'), pane('other'));
    await cdp.evaluate(`document.getElementById('back-btn').click()`);
    await until(`document.querySelectorAll('.session-card').length >= 2`);
    await open('proj');
    now = await tray();
    check('offered once back', now.action === '引用 2 个', now);
    check('and off the cursor of the session just opened', await until(uncovered, 2500));
    await shot('webapp-upload-waiting.png');
    await click('#upload-action');
    await wait(500);
    check('inserted on request', /one-\w{6}\.jpg @\S+two-\w{6}\.jpg/.test(pane('proj')), pane('proj'));

    // ---- cancel, and a file that is refused up front
    await pick('#file-input', [slow, tooLarge]);
    await until(`document.querySelector('.file-transfer[data-status="running"]') !== null && /\\/s/.test(document.getElementById('upload-stats').textContent)`);
    const seen = pane('proj');
    now = await tray();
    check('oversized file fails without holding up the rest', now.rows.some(([status, meta]) => status === 'failed' && /32 MB/.test(meta)), now.rows);
    await click('#upload-action');
    await idle();
    await wait(300);
    now = await tray();
    check('cancel all', now.rows.some(([status]) => status === 'canceled') && /失败/.test(now.title), now);
    check('a canceled file is not referenced', pane('proj') === seen);
    await shot('webapp-upload-failed.png');
    await click('#upload-action');
    await wait(200);
    check('cleared', !(await tray()).visible);

    // ---- into a session folder, closing the sheet half way (dark theme)
    await cdp.evaluate(`document.getElementById('theme-btn-term').click()`);
    await cdp.evaluate(`document.getElementById('files-btn').click()`);
    await until(`document.querySelectorAll('#files-list .file-row').length >= 40`);
    await pick('#files-input', docs);
    await until(`/\\/s/.test(document.getElementById('upload-stats').textContent)`);
    now = await tray();
    check('sheet shows the same tray, opened', now.slot === 'upload-slot-files' && now.rows.length >= 3, now);
    await shot('webapp-upload-sheet.png');
    await cdp.evaluate(`document.getElementById('files-close').click()`);
    now = await tray();
    check('closing the sheet keeps the upload in view', now.slot === 'upload-slot-terminal' && now.visible, now);
    await shot('webapp-upload-dark.png');
    await cdp.evaluate(`document.getElementById('files-btn').click()`);
    await until(`!document.getElementById('files-list').classList.contains('loading')`);
    await cdp.evaluate(`document.getElementById('files-list').scrollTop = 600`);
    await cdp.evaluate(`[...document.querySelectorAll('#files-list .file-row')][14].querySelector('.file-row-main').click()`);
    const scroll = await cdp.evaluate(`document.getElementById('files-list').scrollTop`);
    await until(`[...document.querySelectorAll('.file-row-name')].some((n) => n.textContent === 'd3.bin')`, 15000);
    check('files landed intact', docs.every((file) => fs.readFileSync(file).equals(fs.readFileSync(path.join(project, path.basename(file))))));
    check('the listing refreshed without jumping or deselecting', await cdp.evaluate(`document.getElementById('files-list').scrollTop === ${scroll} && document.querySelector('.file-row.selected') !== null`));
    await cdp.evaluate(`document.getElementById('files-close').click()`);

    // ---- bytes survive chunked encoding, and the page never freezes for it
    await throttle(-1);
    await cdp.evaluate(`(() => { let last = performance.now(); window.longestGap = 0; window.gapTimer = setInterval(() => { const at = performance.now(); window.longestGap = Math.max(window.longestGap, at - last); last = at; }, 5); })()`);
    await pick('#file-input', [large]);
    await until(`/已上传 1 个文件/.test(document.getElementById('upload-title').textContent)`, 15000);
    const gap = Math.round(await cdp.evaluate(`window.longestGap`));
    const staged = path.join(home, 'Library/Caches/tmux-desk/uploads');
    const copy = fs.readdirSync(staged).find((name) => name.startsWith('large-'));
    check('7 MB file arrives byte for byte', copy && fs.readFileSync(path.join(staged, copy)).equals(fs.readFileSync(large)));
    check(`main thread stays responsive (longest gap ${gap} ms)`, gap < 200);

    // ---- a single picture still takes the clipboard route
    const png = path.join(scratch, 'shot.png');
    fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
    await pick('#file-input', [png]);
    check('single image is pasted, not referenced', await until(`/图片已粘贴/.test(document.getElementById('toast').textContent)`));

    // ---- stray drops must not navigate the page away
    check('a file dropped elsewhere is swallowed', await cdp.evaluate(`(() => {
      const data = new DataTransfer(); data.items.add(new File(['x'], 'x.txt'));
      const event = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data });
      document.getElementById('view-list').dispatchEvent(event);
      return event.defaultPrevented;
    })()`));
    check('no page errors', pageErrors.length === 0, pageErrors);
  } finally {
    chrome.kill();
    server.kill();
    sandbox.kill();
    await wait(300); // Chrome is still writing its profile
    fs.rmSync(scratch, { force: true, recursive: true, maxRetries: 5 });
  }
  const failed = results.filter((ok) => !ok).length;
  console.log(failed ? `${failed} of ${results.length} failed` : `all ${results.length} passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => { console.error(error); process.exit(1); });
