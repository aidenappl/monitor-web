/**
 * The top bar's painted colour in each theme, for <meta name="theme-color">.
 *
 * The header is `bg-white/80` / `bg-zinc-900/80` with a backdrop blur over the
 * zinc-50 / zinc-950 page, so these are those blends, not the raw utilities.
 * On an installed iPhone app (black-translucent status bar) the page shows
 * through the status bar, and Safari's own bars take this colour in a tab.
 *
 * layout.tsx emits one tag per prefers-color-scheme; ThemeProvider then points
 * both at the theme picked in the app, so a "dark" choice on a light-mode phone
 * still gets dark bars.
 */
export const THEME_COLOR = { light: "#fefefe", dark: "#151518" } as const;
