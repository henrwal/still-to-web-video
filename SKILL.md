---
name: still-to-web-video
description: |
  Turn a static image into a looping video background for a web page, via
  Higgsfield. Use when asked to animate a still, add motion to a hero image,
  create a landing page background video, or change something in an existing
  generated background. Covers the image-then-animate pipeline, loop
  construction, web encoding, and verifying text stays legible over the result.
  Defers to higgsfield-generate for model choice and prompt style. NOT for
  standalone video generation with no web page attached, ads, or explainers.
---

# Still to web video

A supplement to `higgsfield-generate`, not a replacement. Read that skill for
model selection, media flags and prompt style. This one covers the things that
only bite when the output has to sit behind text on a page, all of which cost
real credits to learn.

## Pipeline

1. **Get the still right first.** Crop to the hero's aspect ratio before
   generating, or the model crops on its own and the page crops again.
2. **Edit the still for any content change**, then animate that.
3. **Animate** with the still as `--start-image`.
4. **Build the loop** (see below).
5. **Encode** for web and generate a poster from the video's own first frame.
6. **Verify text contrast** over the finished video, every frame.

## `start_image` pins frame one, so additions go in the still

Anything that should be *present* in the scene has to be added to the still
before animating: flowers on a hill, a tent, a product. Ask the video model to
add it and it must appear from nothing partway through the clip, because frame
one is fixed by the start image.

So: image model first (Nano Banana handles reference-driven edits well; pass a
photo of the thing as a second `--image` for style), then animate the result.

Two rules that follow:

- **Rebuild from the clean original, never edit an edit.** Adding to an
  already-edited frame compounds artefacts and can leave two of the thing.
- **Watch the image model's `aspect_ratio` default.** Nano Banana defaults to
  `1:1` and will silently hand back a square recomposition of a 16:9 scene.

## Plan tier and credits are separate gates

`generate cost` will happily price a model the account's plan cannot run. A
cost table therefore says nothing about eligibility, and the only way to find
out is to attempt the job. Rejections are free and charge nothing, so probing
is safe, but never present a cost comparison as if it were a menu of options.

Check `higgsfield account status` for the plan, not just the balance.

## Loop construction depends on the camera

| Camera | Loop | Why |
|---|---|---|
| Locked off | Cross-fade tail into head, ~0.6s | First and last frames are near-identical; the blend is invisible |
| Locked off | Palindrome also fine | Reversed cloud and grass motion reads as the breeze easing |
| Travelling | Palindrome only | A cross-fade would dissolve between two different viewpoints |

Drop one frame at each join so neither the turnaround nor the loop point
duplicates a frame and stutters.

```bash
# Palindrome, forward then reversed, no duplicated frames at either join
DUR=$(ffprobe -v error -show_entries format=duration -of csv=p=0 in.mp4)
FR=0.0416667                      # one frame at 24fps
END=$(echo "$DUR - $FR" | bc -l)
ffmpeg -i in.mp4 -i in.mp4 -filter_complex \
  "[0:v]setpts=PTS-STARTPTS[f];[1:v]reverse,trim=start=${FR}:end=${END},setpts=PTS-STARTPTS[r];[f][r]concat=n=2:v=1:a=0[v]" \
  -map "[v]" -an loop.mp4
```

## Do not pin `--end-image` to the start frame

It looks like the obvious way to get a seamless loop on a locked shot, and it
does return close to the opening frame. But forcing the return warps the
subject mid-clip as the model bends back toward it: on a 12s clip a face
visibly melted around the middle, coherent at both ends. Shorter durations
suffer less. Prefer no end pin plus one of the loop methods above.

Also note the returned frames are near-identical but not pixel-identical, so a
hard loop still jumps. The end pin buys nothing a cross-fade does not.

## Encoding

- **Moving camera needs roughly 4x the bitrate of a locked shot.** The same CRF
  gave 1.1MB for a near-static clip and 16MB for a slow orbit, because every
  frame changes and inter-frame compression has nothing to work with.
- Sanity target for a hero: **under about 3MB**. Compare CRFs by extracting the
  same frame from each and the master and looking at 1:1 — behind a scrim,
  CRF 30 is often indistinguishable from CRF 26 and a third of the size.
- **Always re-encode from the master.** Flipping or trimming the finished web
  file adds a second generation of compression for nothing.
- **Poster from the video's own first frame**, not the original still, so
  playback starts without a jump.

```bash
ffmpeg -i loop.mp4 -c:v libx264 -profile:v high -pix_fmt yuv420p \
  -crf 30 -preset veryslow -movflags +faststart -an out.mp4
ffmpeg -i out.mp4 -frames:v 1 -q:v 3 poster.jpg
```

## Verify text contrast, every frame

Text over video cannot be checked by eye: the worst case is a bright frame
nobody looked at. Measure it.

**A working checker ships with this skill**: `scripts/check-contrast.mjs`. It
needs only Node and a Chrome binary — the PNG decoder is inlined. Run it
against a served page:

```bash
node <skill-dir>/scripts/check-contrast.mjs --url http://localhost:3000
```

Tag the text to measure with `data-contrast="<label>"`. Requirements are derived
from each element's computed font size and weight, so there is nothing to
configure. It exits non-zero on failure, so it can gate a build; wire it up as
an npm script and symlink it into the project rather than copying, so the two
cannot drift.

The method, if you ever need to rebuild it: screenshot each second of the clip
twice, once normally and once with the measured text blanked, difference the
pair to find the pixels the glyphs actually cover, and compute the ratio only
there.

**Sample glyphs, not bounding boxes.** A rect includes padding, borders and
icons. A bordered play-icon inside a link reported 3.28:1 when the text was
actually at 10.25:1, and a gradient button reported 4.02:1 when its glyphs sat
over the darker end at 4.62:1. Both were false failures that nearly triggered
pointless design changes.

**Read colours via a canvas, not by parsing strings.** Tailwind v4 compiles
`text-white/60` to `color-mix(in oklab, ...)`, which computes to `oklab(1 0 0 /
0.6)`. A naive RGB regex reads that white as near-black.

**Fix the scrim, not the text opacity.** When dim text fails, raising its
opacity enough to pass can lift it above the element above it and invert the
type hierarchy. Darkening the background behind it keeps the design intact. A
gradient at an angle also thins out where you least expect, so a second
bottom-weighted pass is often what a low caption actually needs.

## Reference the video against the page, not in isolation

Composition only makes sense in context. Map the page's text bounding boxes
into the video's coordinate space before judging where a subject or an added
object sits, remembering `object-cover` crops:

```
scale   = containerHeight / videoHeight        # when filling height
cropX   = (videoWidth * scale - containerWidth) / 2
videoX  = (pageX + cropX) / scale
videoY  = pageY / scale
```

A subject that looks well placed in the raw frame can land squarely behind the
body copy once the page crops and the hero text is overlaid.
