# still-to-web-video

A Claude Code skill for turning a still image into a looping video background for a web page, via Higgsfield.

It covers the parts that only bite once the video has to sit behind text: getting the still right before animating, building a loop that does not stutter, encoding for the web, and verifying the text stays legible over every frame.

A supplement to `higgsfield-generate`, not a replacement - that skill covers model selection and prompt style.

## Example

The hero background on [etuda.app](https://etuda.app) was made with this pipeline: a still, animated from that still, looped, and encoded to 1.3MB.
The headline and nav sitting over it are tagged with `data-contrast` and checked by the script below.

## Install

```bash
git clone https://github.com/henrwal/still-to-web-video.git ~/.claude/skills/still-to-web-video
```

## Contrast checker

`scripts/check-contrast.mjs` ships with the skill and runs standalone.
It drives headless Chrome, steps the video a second at a time, and measures the actual glyph pixels rather than bounding boxes.

```bash
node scripts/check-contrast.mjs --url http://localhost:3000
```

Tag the text to measure with `data-contrast="<label>"`.
Requirements come from each element's computed font size and weight, so there is nothing to configure.
It needs only Node and a Chrome binary (`CHROME_PATH` overrides the default), and exits non-zero on failure so it can gate a build.
