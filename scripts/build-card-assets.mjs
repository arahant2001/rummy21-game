#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';

const OUT_DIR = path.resolve('public/cards');
const WIDTH = 224;
const HEIGHT = 313;
const WEBP_QUALITY = 88;

const DEFAULT_CHROME_PATHS = [
  process.env.CHROME_BIN,
  '/ms-playwright/chromium_headless_shell-1247/chrome-headless-shell-linux64/chrome-headless-shell',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome'
].filter(Boolean);

function findChromeBinary() {
  for (const p of DEFAULT_CHROME_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  const pwRoot = process.env.PLAYWRIGHT_BROWSERS_PATH || '/ms-playwright';
  if (fs.existsSync(pwRoot)) {
    for (const entry of fs.readdirSync(pwRoot)) {
      if (entry.startsWith('chromium_headless_shell-')) {
        const candidate = path.join(pwRoot, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  throw new Error('Could not find Chromium headless binary. Set CHROME_BIN.');
}

function buildCardList() {
  const ranks = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const suits = ['S', 'H', 'C', 'D'];
  const list = [
    {
      name: 'BLUE_BACK',
      url: 'https://cdn.jsdelivr.net/gh/richardschneider/cardsJS@master/cards/BLUE_BACK.svg'
    },
    {
      name: 'PJ',
      url: 'https://cdn.jsdelivr.net/gh/djp952/external-vectorcards@master/svg/joker2.svg'
    }
  ];
  for (const s of suits) {
    for (const r of ranks) {
      list.push({
        name: `${r}${s}`,
        url: `https://cdn.jsdelivr.net/gh/richardschneider/cardsJS@master/cards/${r}${s}.svg`
      });
    }
  }
  return list;
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const chromeBin = findChromeBinary();
  const cdpPort = 9231;

  const proc = spawn(chromeBin, [
    '--headless',
    '--disable-gpu',
    '--no-sandbox',
    `--remote-debugging-port=${cdpPort}`,
    `--window-size=${WIDTH},${HEIGHT}`,
    'about:blank'
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let ws = null;
  try {
    let wsUrl = null;
    for (let i = 0; i < 50; i++) {
      await new Promise(r => setTimeout(r, 120));
      try {
        const targets = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json());
        if (targets[0]?.webSocketDebuggerUrl) {
          wsUrl = targets[0].webSocketDebuggerUrl;
          break;
        }
      } catch {}
    }
    if (!wsUrl) throw new Error('Timed out waiting for Chromium CDP endpoint');

    ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    let nextId = 1;
    function cdp(method, params = {}) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const onMsg = (buf) => {
          const msg = JSON.parse(buf.toString());
          if (msg.id === id) {
            ws.off('message', onMsg);
            if (msg.error) reject(new Error(`${method}: ${JSON.stringify(msg.error)}`));
            else resolve(msg.result);
          }
        };
        ws.on('message', onMsg);
        ws.send(JSON.stringify({ id, method, params }));
      });
    }

    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Emulation.setDeviceMetricsOverride', {
      width: WIDTH,
      height: HEIGHT,
      deviceScaleFactor: 1,
      mobile: false
    });
    await cdp('Emulation.setDefaultBackgroundColorOverride', {
      color: { r: 0, g: 0, b: 0, a: 0 }
    });

    const frameTree = await cdp('Page.getFrameTree');
    const frameId = frameTree.frameTree.frame.id;
    const cards = buildCardList();

    let totalBytes = 0;
    for (const card of cards) {
      const res = await fetch(card.url);
      if (!res.ok) throw new Error(`Failed to fetch ${card.url}: ${res.status}`);
      const svgText = await res.text();
      const b64 = Buffer.from(svgText, 'utf8').toString('base64');
      const html = `<!doctype html><html><body style="margin:0;padding:0;width:${WIDTH}px;height:${HEIGHT}px;overflow:hidden;background:transparent"><img src="data:image/svg+xml;base64,${b64}" style="width:${WIDTH}px;height:${HEIGHT}px;display:block;object-fit:fill" /></body></html>`;

      await cdp('Page.setDocumentContent', { frameId, html });
      await cdp('Runtime.evaluate', {
        expression: `(() => { const img = document.images[0]; return img ? img.decode().catch(() => {}) : Promise.resolve(); })()`,
        awaitPromise: true
      });

      const shot = await cdp('Page.captureScreenshot', {
        format: 'webp',
        quality: WEBP_QUALITY,
        fromSurface: true
      });
      const outBuf = Buffer.from(shot.data, 'base64');
      fs.writeFileSync(path.join(OUT_DIR, `${card.name}.webp`), outBuf);
      totalBytes += outBuf.length;
    }

    console.log(`Generated ${cards.length} card WebP assets in public/cards/ (${(totalBytes / 1024).toFixed(1)} KB total).`);
  } finally {
    try { ws?.close(); } catch {}
    try { proc.kill('SIGTERM'); } catch {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
