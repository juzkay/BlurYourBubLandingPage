/**
 * WebGL2 blur compositor. Used identically for stills, bulk batches and every video frame, so
 * what the user sees in the editor is what lands in the exported file.
 */

import { VERT, FRAG_BLIT, FRAG_BLUR, FRAG_COMPOSITE, MAX_REGIONS } from './shaders.js';

/** The blur chain runs at a quarter of the source's linear resolution. Cheap, and the discarded
 *  detail is discarded permanently, which is the point. */
const BLUR_SCALE = 0.25;
/** Horizontal+vertical pairs. Two widens the effective kernel well past what one 17-tap pass gives. */
const BLUR_PASSES = 2;

function compile(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error('Shader compile failed: ' + log);
  }
  return sh;
}

function link(gl, vsSrc, fsSrc) {
  const p = gl.createProgram();
  const vs = compile(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fsSrc);
  gl.attachShader(p, vs); gl.attachShader(p, fs);
  gl.bindAttribLocation(p, 0, 'aPos');
  gl.linkProgram(p);
  gl.deleteShader(vs); gl.deleteShader(fs);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(p);
    gl.deleteProgram(p);
    throw new Error('Program link failed: ' + log);
  }
  return p;
}

function makeTexture(gl, w, h, { mipmap = false } = {}) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmap ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  return t;
}

export class BlurRenderer {
  /** @param {HTMLCanvasElement|OffscreenCanvas} [canvas] */
  constructor(canvas) {
    this.canvas = canvas || (typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(1, 1)
      : document.createElement('canvas'));

    const gl = this.canvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 is required and is not available in this browser.');
    this.gl = gl;

    this.progBlit = link(gl, VERT, FRAG_BLIT);
    this.progBlur = link(gl, VERT, FRAG_BLUR);
    this.progComposite = link(gl, VERT, FRAG_COMPOSITE);

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    this.srcTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

    this.width = 0; this.height = 0;
    this.fbo = gl.createFramebuffer();
    this.ping = null; this.pong = null;
    this._rectBuf = new Float32Array(MAX_REGIONS * 4);
    this._paramBuf = new Float32Array(MAX_REGIONS * 4);
  }

  /**
   * Blanks the visible canvas and forgets the cached size.
   *
   * Anything that resizes the canvas element directly must go through here. `setSize` skips work
   * when the requested dimensions match what it last set, so a canvas resized behind its back left
   * the renderer convinced it was already the right size — and re-opening a photo in a batch drew
   * into a 1x1 canvas and showed nothing at all.
   */
  clear() {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, 1, 1);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.canvas.width = 1;
    this.canvas.height = 1;
    this.width = 0;
    this.height = 0;
  }

  setSize(width, height) {
    if (this.width === width && this.height === height) return;
    const gl = this.gl;
    this.width = width; this.height = height;
    this.canvas.width = width; this.canvas.height = height;

    this.bw = Math.max(2, Math.round(width * BLUR_SCALE));
    this.bh = Math.max(2, Math.round(height * BLUR_SCALE));

    if (this.ping) gl.deleteTexture(this.ping);
    if (this.pong) gl.deleteTexture(this.pong);
    this.ping = makeTexture(gl, this.bw, this.bh);
    this.pong = makeTexture(gl, this.bw, this.bh);
    this.maxLod = Math.floor(Math.log2(Math.max(this.bw, this.bh)));
  }

  _drawTo(texture, w, h) {
    const gl = this.gl;
    if (texture) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
    gl.viewport(0, 0, w, h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /**
   * @param {TexImageSource} source
   * @param {{box:{x:number,y:number,w:number,h:number}, style?:'blur'|'pixelate', intensity?:number, feather?:number, shape?:'ellipse'|'rect'}[]} regions
   */
  render(source, regions, rotation = 0) {
    const gl = this.gl;
    const sw = source.width || source.videoWidth || source.displayWidth || source.codedWidth;
    const sh = source.height || source.videoHeight || source.displayHeight || source.codedHeight;
    // Quarter turns swap the output's dimensions; the source texture keeps its own.
    const rot = ((Math.round((rotation || 0) / 90) % 4) + 4) % 4;
    const swap = rot === 1 || rot === 3;
    const w = swap ? sh : sw;
    const h = swap ? sw : sh;
    this.setSize(w, h);

    gl.bindVertexArray(this.vao);
    gl.disable(gl.BLEND);

    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);

    // 1. Downsample into the blur chain.
    gl.useProgram(this.progBlit);
    gl.uniform1f(gl.getUniformLocation(this.progBlit, 'uFlipUV'), 0);
    gl.uniform1i(gl.getUniformLocation(this.progBlit, 'uTex'), 0);
    gl.uniform1i(gl.getUniformLocation(this.progBlit, 'uRot'), rot);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    this._drawTo(this.ping, this.bw, this.bh);

    // 2. Separable Gaussian, ping-ponging between the two half-size targets.
    gl.useProgram(this.progBlur);
    const uDir = gl.getUniformLocation(this.progBlur, 'uDir');
    const uRadius = gl.getUniformLocation(this.progBlur, 'uRadius');
    gl.uniform1f(gl.getUniformLocation(this.progBlur, 'uFlipUV'), 0);
    gl.uniform1i(gl.getUniformLocation(this.progBlur, 'uTex'), 0);
    gl.bindTexture(gl.TEXTURE_2D, this.ping);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    for (let pass = 0; pass < BLUR_PASSES; pass++) {
      const radius = 1 + pass;
      gl.bindTexture(gl.TEXTURE_2D, this.ping);
      gl.uniform2f(uDir, 1 / this.bw, 0);
      gl.uniform1f(uRadius, radius);
      this._drawTo(this.pong, this.bw, this.bh);

      gl.bindTexture(gl.TEXTURE_2D, this.pong);
      gl.uniform2f(uDir, 0, 1 / this.bh);
      gl.uniform1f(uRadius, radius);
      this._drawTo(this.ping, this.bw, this.bh);
    }

    // Mipmaps are generated *after* the blur passes and the min filter is flipped back to plain
    // LINEAR before the next frame's passes. A texture carrying a mipmap min filter without any
    // mipmap levels is "incomplete" and samples as solid black, which silently turned the very
    // first render of every image into a black box — the levels only existed from frame two on.
    gl.bindTexture(gl.TEXTURE_2D, this.ping);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);

    // 3. Composite regions over the untouched source.
    const prog = this.progComposite;
    gl.useProgram(prog);
    gl.uniform1f(gl.getUniformLocation(prog, 'uFlipUV'), 1);
    gl.uniform1i(gl.getUniformLocation(prog, 'uSource'), 0);
    gl.uniform1i(gl.getUniformLocation(prog, 'uBlur'), 1);
    gl.uniform2f(gl.getUniformLocation(prog, 'uResolution'), w, h);
    gl.uniform1i(gl.getUniformLocation(prog, 'uRot'), rot);
    gl.uniform2f(gl.getUniformLocation(prog, 'uBlurSize'), this.bw, this.bh);
    gl.uniform1f(gl.getUniformLocation(prog, 'uMaxLod'), this.maxLod);

    const list = (regions || []).slice(0, MAX_REGIONS);
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      const b = r.box;
      this._rectBuf[i * 4 + 0] = b.x + b.w / 2;
      this._rectBuf[i * 4 + 1] = b.y + b.h / 2;
      this._rectBuf[i * 4 + 2] = b.w / 2;
      this._rectBuf[i * 4 + 3] = b.h / 2;
      this._paramBuf[i * 4 + 0] = r.intensity ?? 0.6;
      this._paramBuf[i * 4 + 1] = r.style === 'pixelate' ? 1 : 0;
      this._paramBuf[i * 4 + 2] = r.feather ?? 0.35;
      this._paramBuf[i * 4 + 3] = r.shape === 'rect' ? 1 : 0;
    }
    gl.uniform1i(gl.getUniformLocation(prog, 'uRegionCount'), list.length);
    gl.uniform4fv(gl.getUniformLocation(prog, 'uRect'), this._rectBuf);
    gl.uniform4fv(gl.getUniformLocation(prog, 'uParams'), this._paramBuf);

    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.ping);
    this._drawTo(null, w, h);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindVertexArray(null);
    return this.canvas;
  }

  dispose() {
    const gl = this.gl;
    [this.ping, this.pong, this.srcTex].forEach((t) => t && gl.deleteTexture(t));
    [this.progBlit, this.progBlur, this.progComposite].forEach((p) => p && gl.deleteProgram(p));
    gl.deleteFramebuffer(this.fbo);
    gl.deleteVertexArray(this.vao);
  }
}
