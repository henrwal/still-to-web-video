# still-to-web-video

A Claude Code skill for turning a still image into a looping video background for a web page, via Higgsfield.

It covers the parts that only bite once the video has to sit behind text: getting the still right before animating, building a loop that does not stutter, encoding for the web, and verifying the text stays legible over every frame.

A supplement to `higgsfield-generate`, not a replacement - that skill covers model selection and prompt style.

## Example

The hero background on [etuda.app](https://etuda.app) was made with this pipeline.
Each scene starts as a still, is animated from that still, and the scenes are cut together into an 11 second loop encoded to 1.3MB.

| A source still | The finished hero |
|---|---|
| <img src="examples/still-piano.jpg" width="320" alt="Still: a person at an upright piano by a window"> | <img src="examples/hero-loop.gif" width="320" alt="The finished hero loop, four scenes"> |

The GIF is a reduced preview at 300px and 8fps.
The real encoded output is [`examples/hero-loop.mp4`](examples/hero-loop.mp4) - 720x960, 24fps, 11s, 1.3MB, which is the sub-3MB target the skill argues for.

## Install

```bash
git clone https://github.com/henrwal/still-to-web-video.git ~/.claude/skills/still-to-web-video
```

Or just ask Claude:

> Add the skill at https://github.com/henrwal/still-to-web-video

## Using it

Name the skill, then say what you are making and where it goes.

> `/still-to-web-video` animate src/assets/hero.jpg into the landing page hero, 3:4, slow drift in the trees, headline sits over the top left. Serving on localhost:4200

The name alone is not enough - it needs the source still, the aspect ratio the hero crops to, and the page URL, because the last step measures text contrast against the real page.

Claude also loads the skill on its own if you just describe the job in those terms.

## Contrast checker

`scripts/check-contrast.mjs` ships with the skill and runs standalone.
It drives headless Chrome, steps the video a second at a time, and measures the actual glyph pixels rather than bounding boxes.

```bash
node scripts/check-contrast.mjs --url http://localhost:3000
```

Tag the text to measure with `data-contrast="<label>"`.
Requirements come from each element's computed font size and weight, so there is nothing to configure.
It needs only Node and a Chrome binary (`CHROME_PATH` overrides the default), and exits non-zero on failure so it can gate a build.
