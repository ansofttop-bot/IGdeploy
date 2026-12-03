import { useEffect } from 'react';

export const LIQUID_GLASS_FILTER_ID = 'igseek-liquid-glass-refract';

/**
 * SVG filter refs inside `backdrop-filter: url(#...)` only actually render on
 * Chromium; Firefox/Safari accept the syntax but drop the displacement. Opt in
 * via `html[data-lg-refract='on']` (consumed by src/liquid-enhancements.css)
 * only when the browser can really refract, motion is allowed and we are not
 * inside the performance-sensitive Android WebView shell.
 */
function refractionSupported(): boolean {
  try {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return false;
    if (document.documentElement.classList.contains('apk-shell')) return false;
    const ua = navigator.userAgent;
    if (/Firefox|FxiOS/.test(ua)) return false;
    if (!/Chrome|Chromium|Edg\//.test(ua)) return false;
    if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function') return false;
    return CSS.supports('backdrop-filter', 'url(#f) blur(1px)');
  } catch {
    return false;
  }
}

/**
 * Declares the displacement filter used for true glass refraction on
 * Chromium desktop (idea follows dashersw/liquid-glass-js: displacement +
 * blur + tint layered on the backdrop — but as a zero-dependency SVG filter
 * instead of html2canvas page snapshots).
 */
export function LiquidGlassDefs() {
  useEffect(() => {
    document.documentElement.dataset.lgRefract = refractionSupported() ? 'on' : 'off';
    return () => {
      delete document.documentElement.dataset.lgRefract;
    };
  }, []);

  return (
    <svg
      aria-hidden="true"
      focusable="false"
      style={{
        position: 'fixed',
        width: 0,
        height: 0,
        pointerEvents: 'none',
        overflow: 'hidden',
      }}
    >
      <defs>
        <filter
          id={LIQUID_GLASS_FILTER_ID}
          x="-10%"
          y="-10%"
          width="120%"
          height="120%"
          colorInterpolationFilters="sRGB"
        >
          <feTurbulence
            type="fractalNoise"
            baseFrequency="0.009 0.013"
            numOctaves={2}
            seed={7}
            result="noise"
          />
          <feGaussianBlur in="noise" stdDeviation={2.2} result="softNoise" />
          <feDisplacementMap
            in="SourceGraphic"
            in2="softNoise"
            scale={9}
            xChannelSelector="R"
            yChannelSelector="G"
          />
        </filter>
      </defs>
    </svg>
  );
}
