// Small helpers for Arabic, Urdu and other right-to-left languages.
// Prefer start/end styles in new code; flipStyle is for older left/right styles.

const RTL_LANGUAGES = new Set(["ar", "he", "fa", "ur", "ps", "sd", "yi", "dv", "ug", "ckb"]);

export function isRTL(locale: string): boolean {
  return RTL_LANGUAGES.has(locale.toLowerCase().split(/[-_]/)[0]);
}

const PAIRS: Array<[string, string]> = [
  ["marginLeft", "marginRight"],
  ["paddingLeft", "paddingRight"],
  ["left", "right"],
  ["borderLeftWidth", "borderRightWidth"],
  ["borderLeftColor", "borderRightColor"],
  ["borderTopLeftRadius", "borderTopRightRadius"],
  ["borderBottomLeftRadius", "borderBottomRightRadius"],
];

/** Mirrors left/right style keys and textAlign for a right-to-left layout. */
export function flipStyle(style: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...style };
  for (const [a, b] of PAIRS) {
    const va = style[a];
    const vb = style[b];
    delete out[a];
    delete out[b];
    if (va !== undefined) out[b] = va;
    if (vb !== undefined) out[a] = vb;
  }
  if (style.textAlign === "left") out.textAlign = "right";
  else if (style.textAlign === "right") out.textAlign = "left";
  return out;
}

/** Locale-aware numbers, e.g. Arabic-Indic digits for "ar-u-nu-arab". */
export function formatNumber(value: number, locale: string, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(locale, options).format(value);
}
