#!/usr/bin/env node
/**
 * Verify text contrast over a moving background.
 *
 * Text sitting on a video cannot be checked by eye or by a normal contrast
 * tool: the background changes every frame, and the worst case is usually a
 * bright frame nobody thought to look at. This drives headless Chrome, hides
 * the overlay, steps the video one second at a time, and samples the actual
 * composited pixels behind each piece of text.
 *
 * Markup contract, so nothing here hard-codes this project's classes:
 *   data-contrast="<label>"  an element to measure
 *
 * Each frame is captured twice, once normally and once with the measured text
 * turned transparent. Differencing the pair identifies the pixels the glyphs
 * actually cover, and only those are measured. Sampling the whole bounding box
 * instead would count decoration as background — a bordered icon inside a link,
 * or plain padding — and report failures that are not real.
 *
 * Turning the text transparent rather than hiding whole layers also means an
 * element sitting on its own background, a gradient button say, is measured
 * against that background and not against the video far beneath it.
 *
 * Requirements are derived from the DOM rather than configured: WCAG treats
 * >=24px, or >=18.66px when bold, as large text needing 3:1; everything else
 * needs 4.5:1. Text alpha (Tailwind's text-white/60 and friends) is read from
 * the computed colour and composited before measuring.
 *
 * Usage:
 *   node scripts/check-contrast.mjs [--url http://localhost:3000]
 *                                   [--width 1512] [--height 860]
 *                                   [--step 1] [--json]
 *
 * Exits non-zero if any element fails, so it can gate a build.
 */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";

const args = new Map();
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (!arg.startsWith("--")) continue;
  const key = arg.slice(2);
  const next = process.argv[i + 1];
  if (next && !next.startsWith("--")) {
    args.set(key, next);
    i += 1;
  } else {
    args.set(key, "true");
  }
}

const URL_ = args.get("url") ?? "http://localhost:3000";
const WIDTH = Number(args.get("width") ?? 1512);
const HEIGHT = Number(args.get("height") ?? 860);
const STEP = Number(args.get("step") ?? 1);
const AS_JSON = args.has("json");
const CHROME =
  process.env.CHROME_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const PORT = 9500 + Math.floor(process.pid % 400);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ----------------------------------------------------------------- png

/**
 * Minimal PNG decoder for what Chrome emits: 8-bit RGB or RGBA, no interlace.
 * Written out rather than pulled from npm so the check has no dependencies
 * beyond Node and a Chrome binary.
 */
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");

  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const chunks = [];

  while (pos < buf.length) {
    const length = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      chunks.push(data);
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + length;
  }

  if (bitDepth !== 8) throw new Error(`unsupported bit depth ${bitDepth}`);
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 0;
  if (!channels) throw new Error(`unsupported colour type ${colorType}`);

  const raw = zlib.inflateSync(Buffer.concat(chunks));
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  let prev = Buffer.alloc(stride);

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const line = raw.subarray(rowStart + 1, rowStart + 1 + stride);
    const cur = Buffer.alloc(stride);

    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? cur[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let value = line[x];
      switch (filter) {
        case 0:
          break;
        case 1:
          value += a;
          break;
        case 2:
          value += b;
          break;
        case 3:
          value += (a + b) >> 1;
          break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          value += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
          break;
        }
        default:
          throw new Error(`unknown PNG filter ${filter}`);
      }
      cur[x] = value & 0xff;
    }

    cur.copy(out, y * stride);
    prev = cur;
  }

  return { width, height, channels, data: out };
}

// ------------------------------------------------------------- contrast

function channelLuminance(value) {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance([r, g, b]) {
  return (
    0.2126 * channelLuminance(r) +
    0.7152 * channelLuminance(g) +
    0.0722 * channelLuminance(b)
  );
}

function contrast(fg, bg) {
  const a = relativeLuminance(fg);
  const b = relativeLuminance(bg);
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return (hi + 0.05) / (lo + 0.05);
}

/** Semi-transparent text is composited onto whatever is behind it. */
function composite(colour, alpha, bg) {
  return colour.map((c, i) => c * alpha + bg[i] * (1 - alpha));
}

/** WCAG: >=24px, or >=18.66px when bold, is "large" and needs only 3:1. */
function requiredRatio(fontSize, fontWeight) {
  const large = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
  return large ? 3.0 : 4.5;
}

// ------------------------------------------------------------------ cdp

async function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl);
    const pending = new Map();
    let id = 0;

    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message);
        pending.delete(message.id);
      }
    });
    socket.addEventListener("error", reject);
    socket.addEventListener("open", () =>
      resolve({
        send(method, params = {}) {
          id += 1;
          const messageId = id;
          return new Promise((res, rej) => {
            pending.set(messageId, (m) =>
              m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result),
            );
            socket.send(JSON.stringify({ id: messageId, method, params }));
          });
        },
        close: () => socket.close(),
      }),
    );
  });
}

// ----------------------------------------------------------------- main

async function main() {
  const profile = mkdtempSync(join(tmpdir(), "contrast-"));
  const chrome = spawn(
    CHROME,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--hide-scrollbars",
      "--autoplay-policy=no-user-gesture-required",
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  // Chrome may still be flushing its profile as we exit; tidying up is
  // best-effort and must never mask the actual result.
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      chrome.kill();
    } catch {
      /* already gone */
    }
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* a temp dir left behind is not worth failing over */
    }
  };
  process.on("exit", cleanup);

  let target;
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, {
        method: "PUT",
      });
      target = await res.json();
      break;
    } catch {
      await sleep(500);
    }
  }
  if (!target) throw new Error(`Chrome did not start (looked for ${CHROME})`);

  const cdp = await connect(target.webSocketDebuggerUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 1,
    mobile: false,
  });

  const evaluate = async (expression) => {
    const result = await cdp.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    return result?.result?.value;
  };

  await cdp.send("Page.navigate", { url: URL_ });
  await sleep(5000);

  const targets = await evaluate(`(() => {
    // Let the browser resolve the colour. Tailwind v4 emits
    // color-mix(in oklab, ...) for opacity modifiers, which computes to
    // oklab(...) — parsing that as three RGB numbers reads white as near-black.
    const probe = document.createElement('canvas');
    probe.width = probe.height = 1;
    const ctx = probe.getContext('2d', { willReadFrequently: true });
    const parse = (c) => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = c;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return { colour: [r, g, b], alpha: a / 255 };
    };
    return [...document.querySelectorAll('[data-contrast]')].map((el) => {
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      const { colour, alpha } = parse(style.color);
      return {
        label: el.getAttribute('data-contrast'),
        x: Math.round(box.x), y: Math.round(box.y),
        w: Math.round(box.width), h: Math.round(box.height),
        colour, alpha: alpha * (parseFloat(style.opacity) || 1),
        fontSize: parseFloat(style.fontSize),
        fontWeight: Number(style.fontWeight) || 400,
      };
    });
  })()`);

  if (!targets?.length) {
    console.error("No [data-contrast] elements found. Nothing to check.");
    cleanup();
    process.exit(2);
  }

  // Two permanent rules, both needed for glyphs to reach full ink in the
  // painted shot:
  // - transitions/animations off: the painted capture happens right after the
  //   blank rule is lifted, and an element with its own colour transition
  //   (e.g. Tailwind transition-colors) is caught mid-fade from transparent -
  //   every painted frame then holds ~30% glyphs and the element reads as
  //   unmeasurable. Suppressing it only inside the blank rule is useless
  //   because that rule is disabled at exactly the moment the fade runs.
  // - backdrop-filter off: software rendering (headless + --disable-gpu)
  //   smears an element's own text when it sits inside a backdrop-filter.
  //   Blur only ever helps legibility, so measuring without it is the
  //   conservative reading - the element's background tint still applies.
  await evaluate(`(() => {
    const style = document.createElement('style');
    style.textContent = '* { transition: none !important; animation: none !important; backdrop-filter: none !important; -webkit-backdrop-filter: none !important; }';
    document.head.appendChild(style);
    return true;
  })()`);

  // A toggleable rule that blanks only the measured text, so the same frame can
  // be captured with and without glyphs and the two differenced.
  await evaluate(`(() => {
    const style = document.createElement('style');
    style.id = '__contrast_blank';
    style.textContent = '[data-contrast], [data-contrast] * { color: transparent !important; text-shadow: none !important; transition: none !important; }';
    style.disabled = true;
    document.head.appendChild(style);
    return true;
  })()`);
  const blankText = (on) =>
    evaluate(`(document.getElementById('__contrast_blank').disabled = ${!on}), true`);

  const duration = (await evaluate(`(() => {
    const v = document.querySelector('video');
    return v && Number.isFinite(v.duration) ? v.duration : 0;
  })()`)) ?? 0;

  if (duration > 0) await evaluate(`document.querySelector('video').pause(), true`);

  const times = duration > 0 ? [] : [null];
  for (let t = 0; t < duration; t += STEP) times.push(t);

  const worst = new Map(
    targets.map((t) => [t.label, { ratio: Infinity, at: null, samples: 0 }]),
  );

  /** Glyph coverage at a pixel, from rendered = bg + coverage*alpha*(text - bg). */
  const coverage = (rendered, bg, text, alpha) => {
    let best = 0;
    let widest = 0;
    for (let c = 0; c < 3; c += 1) {
      const span = Math.abs(text[c] - bg[c]);
      if (span > widest) {
        widest = span;
        best = (rendered[c] - bg[c]) / (text[c] - bg[c]);
      }
    }
    return widest < 8 ? 0 : best / alpha;
  };

  const shoot = async () => {
    const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
    return decodePng(Buffer.from(shot.data, "base64"));
  };

  for (const time of times) {
    if (time !== null) {
      await evaluate(`document.querySelector('video').currentTime = ${time}, true`);
      await sleep(400);
    }

    await blankText(false);
    const painted = await shoot();
    await blankText(true);
    const bare = await shoot();

    for (const t of targets) {
      const record = worst.get(t.label);
      for (let y = t.y; y < t.y + t.h; y += 1) {
        if (y < 0 || y >= bare.height) continue;
        for (let x = t.x; x < t.x + t.w; x += 1) {
          if (x < 0 || x >= bare.width) continue;
          const i = (y * bare.width + x) * bare.channels;
          const bg = [bare.data[i], bare.data[i + 1], bare.data[i + 2]];
          const rendered = [painted.data[i], painted.data[i + 1], painted.data[i + 2]];

          // Only fully-inked pixels count. Antialiased edges sit on a blend of
          // glyph and background and are not what WCAG is about.
          if (coverage(rendered, bg, t.colour, t.alpha) < 0.85) continue;

          record.samples += 1;
          const ratio = contrast(composite(t.colour, t.alpha, bg), bg);
          if (ratio < record.ratio) {
            record.ratio = ratio;
            record.at = time;
          }
        }
      }
    }
  }

  cdp.close();
  cleanup();

  const results = targets.map((t) => {
    const need = requiredRatio(t.fontSize, t.fontWeight);
    const { ratio, at, samples } = worst.get(t.label);
    return {
      label: t.label,
      ratio: samples ? Number(ratio.toFixed(2)) : null,
      required: need,
      // No inked pixels means nothing was measured, which is a problem with the
      // markup or the run, not a pass.
      pass: samples > 0 && ratio >= need,
      measured: samples > 0,
      fontSize: t.fontSize,
      fontWeight: t.fontWeight,
      alpha: Number(t.alpha.toFixed(2)),
      worstAt: at,
    };
  });

  const failed = results.filter((r) => !r.pass);

  if (AS_JSON) {
    console.log(JSON.stringify({ url: URL_, frames: times.length, results }, null, 2));
  } else {
    const frames = duration > 0 ? `${times.length} frames of ${duration.toFixed(1)}s video` : "static background";
    console.log(`\nContrast over background — ${URL_} @ ${WIDTH}x${HEIGHT}, ${frames}\n`);
    console.log(
      `  ${"element".padEnd(12)}${"measured".padStart(10)}${"needs".padStart(8)}${"size".padStart(9)}${"alpha".padStart(8)}   verdict`,
    );
    for (const r of results) {
      const size = `${r.fontSize}px${r.fontWeight >= 700 ? " b" : ""}`;
      const measured = r.measured ? `${r.ratio}:1` : "no glyphs";
      console.log(
        `  ${r.label.padEnd(12)}${measured.padStart(10)}${`${r.required}:1`.padStart(8)}${size.padStart(9)}${String(r.alpha).padStart(8)}   ${r.pass ? "PASS" : "FAIL"}`,
      );
    }
    console.log(
      failed.length
        ? `\n  ${failed.length} failing: ${failed.map((f) => f.label).join(", ")}\n`
        : "\n  All pass.\n",
    );
  }

  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(2);
});
