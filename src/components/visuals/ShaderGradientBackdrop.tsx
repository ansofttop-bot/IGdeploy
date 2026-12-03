import { useEffect, useRef, useState } from 'react';

type RGB = [number, number, number];

interface Palette {
  c1: RGB;
  c2: RGB;
  c3: RGB;
  base: RGB;
  isDark: boolean;
}

const VERTEX_SHADER = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 outColor;

uniform vec2 u_resolution;
uniform float u_time;
uniform vec2 u_pointer;
uniform vec3 u_color1;
uniform vec3 u_color2;
uniform vec3 u_color3;
uniform vec3 u_base;
uniform float u_dark;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.52;
  mat2 rot = mat2(0.80, 0.60, -0.60, 0.80);
  for (int i = 0; i < 4; i++) {
    v += a * noise(p);
    p = rot * p * 2.02 + vec2(1.7, 9.2);
    a *= 0.5;
  }
  return v;
}

float surfaceHeight(vec2 p, float t) {
  vec2 q = vec2(
    fbm(p * 1.15 + vec2(t * 0.14, -t * 0.10)),
    fbm(p * 1.15 + vec2(-t * 0.11 + 4.2, t * 0.13 + 1.8))
  );
  vec2 r = vec2(
    fbm(p * 1.35 + 1.9 * q + vec2(1.7, 9.2) + t * 0.08),
    fbm(p * 1.35 + 1.9 * q + vec2(8.3, 2.8) - t * 0.07)
  );
  float wave = sin(p.x * 2.4 + r.x * 3.2 + t * 0.35) * 0.18
             + cos(p.y * 2.1 - r.y * 2.9 + t * 0.28) * 0.18;
  return fbm(p * 1.2 + 2.1 * r) + wave;
}

void main() {
  vec2 uv = v_uv;
  float aspect = u_resolution.x / max(u_resolution.y, 1.0);
  vec2 p = (uv - 0.5) * vec2(aspect, 1.0);

  vec2 ptr = (u_pointer - 0.5) * 0.28;
  p += ptr * vec2(aspect, 1.0) * 0.35;

  float t = u_time * 0.65;
  float h = surfaceHeight(p * 1.15, t);

  float eps = 0.015;
  float hx = surfaceHeight((p + vec2(eps, 0.0)) * 1.15, t);
  float hy = surfaceHeight((p + vec2(0.0, eps)) * 1.15, t);
  vec3 normal = normalize(vec3((h - hx) * 7.5, (h - hy) * 7.5, 1.0));

  vec3 lightDir = normalize(vec3(0.45 + ptr.x, 0.55 - ptr.y, 0.85));
  vec3 viewDir = vec3(0.0, 0.0, 1.0);
  vec3 halfDir = normalize(lightDir + viewDir);

  float diff = clamp(dot(normal, lightDir), 0.0, 1.0);
  float spec = pow(max(dot(normal, halfDir), 0.0), mix(18.0, 28.0, u_dark));
  float fresnel = pow(1.0 - max(dot(normal, viewDir), 0.0), 2.4);

  float band1 = smoothstep(0.18, 0.82, h);
  float band2 = smoothstep(0.32, 0.96, h + normal.x * 0.22);

  vec3 col = mix(u_color1, u_color2, band1);
  col = mix(col, u_color3, band2 * 0.72);
  col = mix(u_base, col, mix(0.68, 0.82, u_dark));

  col += diff * mix(0.09, 0.14, u_dark);
  col += spec * mix(0.26, 0.32, u_dark) * mix(vec3(1.0), u_color3 + 0.35, 0.45);
  col += fresnel * mix(0.08, 0.18, u_dark) * u_color2;

  float grain = (hash(gl_FragCoord.xy + fract(u_time) * 100.0) - 0.5) * 0.022;
  col = clamp(col + grain, 0.0, 1.0);

  outColor = vec4(col, 1.0);
}
`;

function parseHexOrRgb(raw: string): RGB | null {
  const value = raw.trim();
  if (value.startsWith('#')) {
    const hex = value.slice(1);
    if (hex.length === 3) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      if (!Number.isNaN(r)) return [r / 255, g / 255, b / 255];
    } else if (hex.length === 6) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if (!Number.isNaN(r)) return [r / 255, g / 255, b / 255];
    }
  }
  const m = value.match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/i);
  if (m) {
    return [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255];
  }
  return null;
}

function readPalette(): Palette {
  if (typeof document === 'undefined') {
    return {
      isDark: false,
      base: [0.96, 0.965, 0.985],
      c1: [0.85, 0.89, 0.99],
      c2: [0.95, 0.87, 0.96],
      c3: [0.82, 0.94, 0.97],
    };
  }
  const doc = document.documentElement;
  const isDark = doc.classList.contains('dark');
  const style = getComputedStyle(doc);
  const brand = parseHexOrRgb(style.getPropertyValue('--brand')) ?? (isDark ? [0.94, 0.27, 0.27] : [0.24, 0.35, 0.85]);

  const isNearNeutral =
    Math.max(brand[0], brand[1], brand[2]) - Math.min(brand[0], brand[1], brand[2]) < 0.08;

  if (isDark) {
    const accent: RGB = isNearNeutral ? [0.46, 0.54, 0.96] : brand;
    return {
      isDark: true,
      base: [0.045, 0.048, 0.065],
      c1: [accent[0] * 0.55 + 0.06, accent[1] * 0.45 + 0.05, accent[2] * 0.65 + 0.14],
      c2: [accent[0] * 0.85 + 0.08, accent[1] * 0.72 + 0.08, accent[2] * 0.9 + 0.12],
      c3: [0.22 + accent[2] * 0.35, 0.25 + accent[0] * 0.28, 0.44 + accent[1] * 0.32],
    };
  }

  const tint: RGB = isNearNeutral ? [0.36, 0.49, 0.94] : brand;
  return {
    isDark: false,
    base: [0.965, 0.97, 0.99],
    c1: [0.84 + tint[0] * 0.14, 0.88 + tint[1] * 0.09, 0.97 + tint[2] * 0.02],
    c2: [0.93 + tint[0] * 0.06, 0.84 + tint[1] * 0.12, 0.93 + tint[2] * 0.06],
    c3: [0.81 + tint[2] * 0.14, 0.92 + tint[1] * 0.06, 0.96 + tint[0] * 0.03],
  };
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader | null {
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

export function ShaderGradientBackdrop() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [fallback, setFallback] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'low-power',
    });

    if (!gl) {
      setFallback(true);
      return;
    }

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    if (!vs || !fs) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      setFallback(true);
      return;
    }

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      setFallback(true);
      return;
    }

    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      gl.deleteProgram(program);
      setFallback(true);
      return;
    }

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );

    const posLoc = gl.getAttribLocation(program, 'a_pos');
    const uRes = gl.getUniformLocation(program, 'u_resolution');
    const uTime = gl.getUniformLocation(program, 'u_time');
    const uPointer = gl.getUniformLocation(program, 'u_pointer');
    const uC1 = gl.getUniformLocation(program, 'u_color1');
    const uC2 = gl.getUniformLocation(program, 'u_color2');
    const uC3 = gl.getUniformLocation(program, 'u_color3');
    const uBase = gl.getUniformLocation(program, 'u_base');
    const uDark = gl.getUniformLocation(program, 'u_dark');

    gl.useProgram(program);
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    let targetPalette = readPalette();
    const cur: Palette = {
      isDark: targetPalette.isDark,
      base: [...targetPalette.base],
      c1: [...targetPalette.c1],
      c2: [...targetPalette.c2],
      c3: [...targetPalette.c3],
    };
    let curDark = targetPalette.isDark ? 1 : 0;

    const pointerTarget = { x: 0.5, y: 0.5 };
    const pointerCur = { x: 0.5, y: 0.5 };
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      const w = Math.max(1, Math.floor(window.innerWidth * dpr));
      const h = Math.max(1, Math.floor(window.innerHeight * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        gl.viewport(0, 0, w, h);
      }
    };
    resize();

    const onPointerMove = (e: PointerEvent) => {
      pointerTarget.x = e.clientX / Math.max(window.innerWidth, 1);
      pointerTarget.y = e.clientY / Math.max(window.innerHeight, 1);
    };

    const observer = new MutationObserver(() => {
      targetPalette = readPalette();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style'],
    });

    const onContextLost = (e: Event) => {
      e.preventDefault();
      setFallback(true);
    };

    window.addEventListener('resize', resize, { passive: true });
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    canvas.addEventListener('webglcontextlost', onContextLost);

    let rafId = 0;
    let start = performance.now();
    let elapsed = 0;

    const lerp3 = (a: RGB, b: RGB, k: number) => {
      a[0] += (b[0] - a[0]) * k;
      a[1] += (b[1] - a[1]) * k;
      a[2] += (b[2] - a[2]) * k;
    };

    const renderFrame = (now: number) => {
      if (document.hidden) {
        start = now - elapsed * 1000;
        rafId = requestAnimationFrame(renderFrame);
        return;
      }

      elapsed = (now - start) * 0.001;
      pointerCur.x += (pointerTarget.x - pointerCur.x) * 0.04;
      pointerCur.y += (pointerTarget.y - pointerCur.y) * 0.04;

      lerp3(cur.base, targetPalette.base, 0.08);
      lerp3(cur.c1, targetPalette.c1, 0.08);
      lerp3(cur.c2, targetPalette.c2, 0.08);
      lerp3(cur.c3, targetPalette.c3, 0.08);
      curDark += ((targetPalette.isDark ? 1 : 0) - curDark) * 0.08;

      gl.uniform2f(uRes, canvas.width, canvas.height);
      gl.uniform1f(uTime, reducedMotion ? 1.8 : elapsed);
      gl.uniform2f(uPointer, pointerCur.x, pointerCur.y);
      gl.uniform3f(uC1, cur.c1[0], cur.c1[1], cur.c1[2]);
      gl.uniform3f(uC2, cur.c2[0], cur.c2[1], cur.c2[2]);
      gl.uniform3f(uC3, cur.c3[0], cur.c3[1], cur.c3[2]);
      gl.uniform3f(uBase, cur.base[0], cur.base[1], cur.base[2]);
      gl.uniform1f(uDark, curDark);

      gl.drawArrays(gl.TRIANGLES, 0, 6);

      if (!reducedMotion) {
        rafId = requestAnimationFrame(renderFrame);
      }
    };

    rafId = requestAnimationFrame(renderFrame);

    return () => {
      cancelAnimationFrame(rafId);
      observer.disconnect();
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('webglcontextlost', onContextLost);
      gl.deleteBuffer(buf);
      gl.deleteProgram(program);
    };
  }, []);

  if (fallback) {
    return <div aria-hidden="true" className="igseek-shader-backdrop igseek-shader-fallback" />;
  }

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="igseek-shader-backdrop"
    />
  );
}
