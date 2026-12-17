// Records the map sequence to video and saves a still of every chapter.
//
//   npm run record              → media/intro.mp4/.webm (no text), media/stills/*.jpg,
//                                 kit/media/intro-captioned.mp4 (chapter text burned in)
//   npm run record -- --quick   → half-size, no captioned version (fast check)
//   npm run record -- --hd      → sharp copies for large and Retina screens, saved NEXT TO
//                                 the normal files (nothing existing is replaced):
//                                 media/intro-hd.webm/.mp4 (2560×1440),
//                                 kit/media/intro-captioned-hd.webm/.mp4 (2560×1440)
//   npm run record -- --hd --master
//                               → also keeps the full 3840×2160 render as
//                                 media/intro-4k.mp4 (large; for archiving or re-editing)
//
//   npm run record -- --reel    → a portrait video for Instagram Reels, TikTok and
//                                 YouTube Shorts, saved next to the normal files:
//                                 media/intro-reel.mp4 (1080×1920, captions burned in)
//                                 media/intro-reel-cover.jpg (cover image, the title frame)
//
// --reel lays the page out as a 540×960 phone screen rendered at 2× (1080×1920).
// It uses the site's own phone layout and framing, puts each chapter's text in a
// caption box inside Instagram's safe zone, shows one paragraph at a time, holds
// each one long enough to read, and ends on a card that points to the full story
// and credits the map, imagery and photos. It runs about 90 seconds.
//
// --hd keeps the same 1920×1080 page layout but renders at deviceScaleFactor 2
// (3840×2160 pixels per frame), so camera moves, label sizes and framing match the
// normal video exactly; only the sharpness changes. Expect it to take roughly 3–4×
// as long as a normal recording. Stills and hero.jpg are left alone.
//
// It drives the page with a virtual clock and screenshots every frame, so the
// result is smooth no matter how slow the computer is. Needs ffmpeg installed
// (macOS: `brew install ffmpeg`) and Playwright's browser
// (`npx playwright install chromium`, once). Run it on a machine with internet
// access: the map tiles and imagery load live.
//
// Photo chapters are recorded too (the photos cross-fade over the map), but
// stills are only saved for map chapters; the no-map version uses the photos.
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from './serve.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const quick = args.has('--quick');
const offline = args.has('--offline'); // testing without internet: local layers only
const hd = args.has('--hd');
const master = hd && args.has('--master');
const W = quick ? 960 : 1920; // page layout size (CSS pixels)
const H = quick ? 540 : 1080;
const SCALE = hd ? 2 : 1; // device pixels per CSS pixel; the layout itself is unchanged
// Web size for --hd: 2560×1440 (half that with --quick). Sharp on 27-inch monitors and
// laptop Retina screens without the file size of a full 4K encode.
const WEB_W = quick ? 1280 : 2560;
const WEB_H = quick ? 720 : 1440;
// --reel: a phone-sized page (CSS pixels) rendered at 2×, so 1080×1920 video.
const reel = args.has('--reel');
const REEL_W = 540;
const REEL_H = 960;
const REEL_SCALE = quick ? 1 : 2;
// How long a reel caption stays up: a base time plus time per word (about
// 230 words a minute, comfortable on a phone with no pause button).
const READ_BASE_MS = 800;
const READ_MS_PER_WORD = 260;
const REEL_END_MS = 4500; // the closing card
const FPS = 30;
const FRAME_MS = 1000 / FPS;
const HOLD_MS = 2200; // how long each chapter rests after its camera move
const PORT = 8091;

const ffmpeg = (...a) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...a], { stdio: 'inherit' });
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch {
  console.error('ffmpeg not found. Install it first (macOS: brew install ffmpeg; Windows: winget install ffmpeg).');
  process.exit(1);
}

const server = await serve(PORT);
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});

async function record({ captions, reel = false, framesDir, stillsDir, coverFile }) {
  const viewport = reel ? { width: REEL_W, height: REEL_H } : { width: W, height: H };
  const page = await browser.newPage({ viewport, deviceScaleFactor: reel ? REEL_SCALE : SCALE });
  page.on('pageerror', (e) => console.error('page error:', e.message));
  // Freeze time: the page only moves forward when we advance it one frame at a time.
  await page.clock.install({ time: 0 });
  await page.clock.pauseAt(1000);
  const q = ['record', captions ? 'captions=1' : '', reel ? 'reel=1' : '', offline ? 'offline' : ''].filter(Boolean).join('&');
  await page.goto(`http://localhost:${PORT}/?${q}`);

  const pump = (ms) => page.clock.runFor(Math.max(1, Math.round(ms)));
  // Wait (in real time) until every tile in view has loaded and drawn.
  const settle = async (limitMs = 20000) => {
    const start = Date.now();
    while (Date.now() - start < limitMs) {
      const done = await page.evaluate(() => {
        const m = window.story?.map;
        return !!m && window.story.loaded && m.isStyleLoaded() && m.areTilesLoaded();
      });
      if (done) return;
      await pump(1);
      await page.waitForTimeout(40);
    }
    console.warn('  (tiles still loading after 20s; continuing)');
  };

  while (!(await page.evaluate(() => !!window.story?.loaded))) { await pump(16); await page.waitForTimeout(20); }
  const chapters = await page.evaluate(() => window.story.chapters.map((id) => [id, window.story.config.chapters[id].duration || 0, !!window.story.config.chapters[id].photo]));

  // Reel captions show one paragraph at a time; the recorder switches them.
  const showParagraph = (k) => page.evaluate((k) => {
    document.querySelectorAll('#caption > p:not(.ph-sr-only)').forEach((p, j) => { p.style.display = j === k ? '' : 'none'; });
  }, k);

  let frame = 0;
  const shoot = async () => {
    const file = join(framesDir, `${String(frame++).padStart(5, '0')}.jpg`);
    await page.screenshot({ path: file, type: 'jpeg', quality: 92 });
    return file;
  };
  for (const [index, [id, duration, isPhoto]] of chapters.entries()) {
    process.stdout.write(`  ${id} `);
    await page.evaluate((cid) => window.story.goTo(cid, { instant: cid === 'opener' }), id);
    const hold = index === 0 ? (reel ? 3500 : 3000) : HOLD_MS;
    let totalMs = duration + hold;
    // Reel: give every paragraph its reading time, and stretch the chapter if
    // the text needs longer than the camera move plus the usual hold.
    let cuts = [];
    if (reel && id !== 'opener') {
      const words = await page.evaluate(() => [...document.querySelectorAll('#caption > p:not(.ph-sr-only)')]
        .map((p) => p.textContent.trim().split(/\s+/).filter(Boolean).length));
      const reads = words.map((w) => READ_BASE_MS + w * READ_MS_PER_WORD);
      const sum = reads.reduce((a, b) => a + b, 0);
      totalMs = Math.max(totalMs, sum);
      let acc = 0;
      cuts = reads.map((r) => (acc += r) * (totalMs / sum)); // paragraph k ends at cuts[k]
      if (reads.length) await showParagraph(0);
    }
    const n = Math.round(totalMs / FRAME_MS);
    let para = 0;
    for (let i = 0; i < n; i++) {
      while (para < cuts.length - 1 && i * FRAME_MS >= cuts[para]) await showParagraph(++para);
      await pump(FRAME_MS);
      await settle();
      const file = await shoot();
      if (stillsDir && i === n - 1 && id !== 'opener' && !isPhoto) copyFileSync(file, join(stillsDir, `${id}.jpg`));
      if (coverFile && i === n - 1 && id === 'opener') copyFileSync(file, coverFile);
      if (i % FPS === 0) process.stdout.write('.');
    }
    process.stdout.write('\n');
  }

  if (reel) {
    // Closing card over the last photo: where to read the story, and the credits
    // that the map corner and photo footers carry on the website.
    process.stdout.write('  end card ');
    await page.evaluate(() => {
      const { config } = window.story;
      const c = document.getElementById('caption');
      const title = (document.querySelector('.h1-main')?.textContent || '').replace(/:\s*$/, '');
      const host = new URL(config.storyUrl).hostname.replace(/^www\./, '');
      const imagery = config.aerial === 'esri' ? 'Esri, Maxar, Earthstar Geographics' : 'USGS The National Map';
      const photo = document.querySelector('.step--photo .ph-foot p')?.textContent.replace(/,.*$/, '') || '';
      c.className = 'on end';
      c.innerHTML = `
        <p class="reel-end__lede">Read the full investigation</p>
        <p class="reel-end__title">${title}</p>
        <p class="reel-end__where">${host}</p>
        <p class="reel-end__credits">Map: © OpenStreetMap contributors, OpenFreeMap, © OpenMapTiles.
          Boundaries: U.S. Census Bureau, City of Pittsburg. Imagery: ${imagery}.${photo ? ` ${photo}.` : ''}</p>`;
    });
    const n = Math.round(REEL_END_MS / FRAME_MS);
    for (let i = 0; i < n; i++) {
      await pump(FRAME_MS);
      await shoot();
      if (i % FPS === 0) process.stdout.write('.');
    }
    process.stdout.write('\n');
  }
  await page.close();
  return frame / FPS;
}

function encode(framesDir, outBase) {
  const input = ['-framerate', String(FPS), '-i', join(framesDir, '%05d.jpg')];
  ffmpeg(...input, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', '-preset', 'slow', '-movflags', '+faststart', '-an', `${outBase}.mp4`);
  ffmpeg(...input, '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '34', '-row-mt', '1', '-an', `${outBase}.webm`);
}

// --hd: scale the 3840×2160 frames down to the web size with a sharp (Lanczos) filter.
// The WebM (VP9) is the main file: browsers that can play it take it first, and it is
// much smaller. The MP4 (H.264) is the fallback, at a slightly higher CRF to keep its
// size in check. Lower a CRF for more detail; raise it for a smaller file.
function encodeHd(framesDir, outBase, { keepMaster = false } = {}) {
  const input = ['-framerate', String(FPS), '-i', join(framesDir, '%05d.jpg')];
  const scale = ['-vf', `scale=${WEB_W}:${WEB_H}:flags=lanczos`];
  ffmpeg(...input, ...scale, '-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '33', '-row-mt', '1', '-tile-columns', '2', '-an', `${outBase}.webm`);
  ffmpeg(...input, ...scale, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '23', '-preset', 'slow', '-movflags', '+faststart', '-an', `${outBase}.mp4`);
  if (keepMaster) {
    ffmpeg(...input, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-preset', 'slow', '-movflags', '+faststart', '-an', join(root, 'media/intro-4k.mp4'));
  }
}

// --reel: the frames are already 1080×1920. Settings follow Instagram's upload
// guidance: H.264 High profile, 30 fps, yuv420p, AAC audio, moov atom at the start.
// The audio track is silence; apps add music on top, and some reject files with
// no audio track at all.
function encodeReel(framesDir, out) {
  ffmpeg('-framerate', String(FPS), '-i', join(framesDir, '%05d.jpg'),
    '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
    '-map', '0:v', '-map', '1:a', '-shortest',
    '-c:v', 'libx264', '-profile:v', 'high', '-level', '4.2', '-pix_fmt', 'yuv420p',
    '-crf', '18', '-maxrate', '14M', '-bufsize', '28M', '-preset', 'slow', '-r', String(FPS),
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out);
}

try {
  if (reel) {
    // A new file with its own name: nothing existing is replaced.
    console.log(`Recording reel (${REEL_W}×${REEL_H} phone layout at ${REEL_SCALE}× = ${REEL_W * REEL_SCALE}×${REEL_H * REEL_SCALE})…`);
    const tmp = mkdtempSync(join(tmpdir(), 'scrolly-reel-'));
    const secs = await record({ captions: true, reel: true, framesDir: tmp, coverFile: join(root, 'media/intro-reel-cover.jpg') });
    encodeReel(tmp, join(root, 'media/intro-reel.mp4'));
    rmSync(tmp, { recursive: true, force: true });
    console.log(`  → media/intro-reel.mp4 (${secs.toFixed(1)}s), media/intro-reel-cover.jpg`);
  } else if (hd) {
    // Sharp copies only. They have their own names, so the normal intro.mp4/.webm,
    // the captioned video, the stills and hero.jpg are not touched.
    console.log(`Recording sharp version (${W}×${H} layout at ${SCALE}× = ${W * SCALE}×${H * SCALE})…`);
    let tmp = mkdtempSync(join(tmpdir(), 'scrolly-hd-'));
    let secs = await record({ captions: false, framesDir: tmp });
    encodeHd(tmp, join(root, 'media/intro-hd'), { keepMaster: master });
    rmSync(tmp, { recursive: true, force: true });
    console.log(`  → media/intro-hd.webm, media/intro-hd.mp4 (${WEB_W}×${WEB_H}, ${secs.toFixed(1)}s)`);
    if (master) console.log(`  → media/intro-4k.mp4 (${W * SCALE}×${H * SCALE})`);

    if (!quick) {
      console.log('Recording sharp captioned version for republishers…');
      mkdirSync(join(root, 'kit/media'), { recursive: true });
      tmp = mkdtempSync(join(tmpdir(), 'scrolly-hd-'));
      secs = await record({ captions: true, framesDir: tmp });
      encodeHd(tmp, join(root, 'kit/media/intro-captioned-hd'));
      rmSync(tmp, { recursive: true, force: true });
      console.log('  → kit/media/intro-captioned-hd.webm / .mp4');
    }
  } else {
    mkdirSync(join(root, 'media/stills'), { recursive: true });
    mkdirSync(join(root, 'kit/media'), { recursive: true });

    console.log(`Recording clean version (${W}×${H})…`);
    let tmp = mkdtempSync(join(tmpdir(), 'scrolly-'));
    let secs = await record({ captions: false, framesDir: tmp, stillsDir: join(root, 'media/stills') });
    encode(tmp, join(root, 'media/intro'));
    rmSync(tmp, { recursive: true, force: true });
    console.log(`  → media/intro.mp4, media/intro.webm (${secs.toFixed(1)}s), media/stills/`);

    if (!quick) {
      console.log('Recording captioned version for republishers…');
      tmp = mkdtempSync(join(tmpdir(), 'scrolly-'));
      secs = await record({ captions: true, framesDir: tmp });
      encode(tmp, join(root, 'kit/media/intro-captioned'));
      rmSync(tmp, { recursive: true, force: true });
      console.log('  → kit/media/intro-captioned.mp4 / .webm');
    }

    // The lead image for republishers: the drone photo from the 'photo-homes' chapter.
    copyFileSync(join(root, 'media/photos/drone-02.jpg'), join(root, 'kit/media/hero.jpg'));
    console.log('  → kit/media/hero.jpg');
  }
} finally {
  await browser.close();
  server.close();
}
