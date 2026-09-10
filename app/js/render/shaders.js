export const VERT = `#version 300 es
in vec2 aPos;
uniform float uFlipUV;
out vec2 vUV;
void main() {
  vec2 uv = aPos * 0.5 + 0.5;
  // Textures upload with the image's top row at t=0, but the framebuffer's origin is bottom-left.
  // Every offscreen pass keeps the "t=0 is the top of the image" convention so region maths is the
  // same everywhere; only the final draw to the visible canvas flips, to undo that once.
  vUV = vec2(uv.x, uFlipUV > 0.5 ? 1.0 - uv.y : uv.y);
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

/** Straight blit, used to downsample the source into the blur chain. */
export const FRAG_BLIT = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uTex;
uniform int uRot;
out vec4 fragColor;

/**
 * Maps an output coordinate back to the source, undoing the track's rotation.
 *
 * Doing this in the shader is what lets a rotated frame go straight from the decoder to a texture.
 * The previous route — draw the frame into a rotated 2D canvas, then upload that canvas — cost two
 * full copies of an 8-megapixel image per frame, and portrait 4K video is the common case on a
 * phone, not a rare one.
 */
vec2 unrotate(vec2 uv, int rot) {
  if (rot == 1) return vec2(uv.y, 1.0 - uv.x);          // source rotated 90 clockwise
  if (rot == 2) return vec2(1.0 - uv.x, 1.0 - uv.y);
  if (rot == 3) return vec2(1.0 - uv.y, uv.x);
  return uv;
}

void main() {
  fragColor = texture(uTex, unrotate(vUV, uRot));
}`;

/**
 * Separable Gaussian, 9 taps using linear-sampling pairs so it covers a 17-tap kernel for the
 * cost of 9 fetches. Run once horizontally and once vertically.
 */
export const FRAG_BLUR = `#version 300 es
precision highp float;
in vec2 vUV;
uniform sampler2D uTex;
uniform vec2 uDir;      // (1/width, 0) or (0, 1/height)
uniform float uRadius;  // multiplier on the tap spacing
out vec4 fragColor;

const float W0 = 0.2270270270;
const float W1 = 0.3162162162;
const float W2 = 0.0702702703;
const float O1 = 1.3846153846;
const float O2 = 3.2307692308;

void main() {
  vec4 sum = texture(uTex, vUV) * W0;
  vec2 d1 = uDir * O1 * uRadius;
  vec2 d2 = uDir * O2 * uRadius;
  sum += texture(uTex, vUV + d1) * W1;
  sum += texture(uTex, vUV - d1) * W1;
  sum += texture(uTex, vUV + d2) * W2;
  sum += texture(uTex, vUV - d2) * W2;
  fragColor = sum;
}`;

export const MAX_REGIONS = 48;

/**
 * Composite pass.
 *
 * Two things here are deliberate and load-bearing for the product's actual promise:
 *
 * 1. Region strength selects a *mip level of the blurred texture* rather than mixing the blurred
 *    image back toward the original. Mixing leaves a scaled copy of the original pixels in the
 *    output, which is exactly what makes a weak blur recoverable — the face is still in there, just
 *    quieter. Sampling a coarser level instead means the detail is genuinely gone.
 *
 * 2. The mosaic samples the blurred chain, not the source. Point-sampling the source produces a
 *    mosaic whose every cell is one original pixel, which is both aliased and a far better
 *    starting point for a reconstruction attack than an averaged cell is.
 */
export const FRAG_COMPOSITE = `#version 300 es
precision highp float;
in vec2 vUV;

uniform sampler2D uSource;
uniform sampler2D uBlur;
uniform vec2 uResolution;
uniform vec2 uBlurSize;   // dimensions of the blur chain's base level, in texels
uniform int uRegionCount;
uniform float uMaxLod;

// xy = centre, zw = half-extent, all normalized
uniform vec4 uRect[${MAX_REGIONS}];
// x = strength 0..1, y = style (0 blur, 1 pixelate), z = feather 0..1, w = shape (0 ellipse, 1 rect)
uniform vec4 uParams[${MAX_REGIONS}];

uniform int uRot;
out vec4 fragColor;

/**
 * Maps an output coordinate back to the source, undoing the track's rotation.
 *
 * Doing this in the shader is what lets a rotated frame go straight from the decoder to a texture.
 * The previous route — draw the frame into a rotated 2D canvas, then upload that canvas — cost two
 * full copies of an 8-megapixel image per frame, and portrait 4K video is the common case on a
 * phone, not a rare one.
 */
vec2 unrotate(vec2 uv, int rot) {
  if (rot == 1) return vec2(uv.y, 1.0 - uv.x);          // source rotated 90 clockwise
  if (rot == 2) return vec2(1.0 - uv.x, 1.0 - uv.y);
  if (rot == 3) return vec2(1.0 - uv.y, uv.x);
  return uv;
}

float coverage(vec2 uv, vec4 r, float feather, float shape) {
  vec2 d = abs(uv - r.xy) / max(r.zw, vec2(1e-5));
  float dist = shape < 0.5 ? length(d) : max(d.x, d.y);
  // Feather inward from the edge so the boundary never shows a hard seam, which is both uglier
  // and a visual cue pointing at what was hidden.
  float inner = 1.0 - clamp(feather, 0.0, 0.95);
  return 1.0 - smoothstep(inner, 1.0, dist);
}

void main() {
  vec4 base = texture(uSource, unrotate(vUV, uRot));
  vec4 outColor = base;

  for (int i = 0; i < ${MAX_REGIONS}; i++) {
    if (i >= uRegionCount) break;
    vec4 r = uRect[i];
    vec4 p = uParams[i];
    float cov = coverage(vUV, r, p.z, p.w);
    if (cov <= 0.001) continue;

    vec4 effect;
    if (p.y < 0.5) {
      // Radius is a fraction of the region's own width, so a close-up and a face in the background
      // get the same treatment — an absolute radius tuned on one is wrong on the other.
      //
      // The range is narrow, and deliberately so. Both bounds are carried over from the iOS
      // renderer, where they were found by rendering real photos rather than by reasoning: push it
      // much higher and the kernel averages in a wide ring of background, collapsing the face to a
      // flat grey blob that reads as paint rather than as a blurred face. What makes it *look*
      // right is destroying detail while leaving the head's own shape, colour and hairline intact.
      // Expressed against the padded region, which is twice the face box.
      float texels = r.z * 2.0 * uBlurSize.x;
      float radius = mix(0.06, 0.12, clamp(p.x, 0.0, 1.0)) * texels;
      float lod = clamp(log2(max(radius, 1.0)), 0.0, uMaxLod);
      effect = textureLod(uBlur, vUV, lod);
    } else {
      // Cell size scales with the region so a small face and a large one get a comparable number
      // of cells across, instead of a distant face becoming a single flat square.
      //
      // Two things had to be right for this to read as a mosaic rather than as smeared blobs.
      //
      // The cells must be *square*. Deriving the cell size from the region's width and height gave
      // cells stretched to the region's aspect ratio, which never looks like pixellation.
      //
      // And each cell must be *flat*. Sampling the blurred chain at a fixed level takes one soft
      // sample near the cell rather than an average of it, so neighbouring cells bleed together.
      // Choosing the mip level whose texels match the cell size makes the sample a genuine box
      // average, and taking it at the cell's centre makes that one value cover the whole cell —
      // which is what produces hard edges between blocks.
      float cellsAcross = mix(20.0, 10.0, clamp(p.x, 0.0, 1.0));
      float cellW = max((r.z * 2.0) / cellsAcross, 1.0 / uResolution.x);
      float cellH = cellW * (uResolution.x / uResolution.y);
      vec2 cell = vec2(cellW, cellH);

      vec2 corner = r.xy - r.zw;
      vec2 snapped = (floor((vUV - corner) / cell) + 0.5) * cell + corner;

      float lod = clamp(log2(max(cellW * uBlurSize.x, 1.0)), 0.0, uMaxLod);
      effect = textureLod(uBlur, clamp(snapped, vec2(0.0), vec2(1.0)), lod);
    }

    outColor = mix(outColor, effect, cov);
  }

  fragColor = vec4(outColor.rgb, base.a);
}`;
