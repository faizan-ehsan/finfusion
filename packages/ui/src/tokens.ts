// Typed accessor for the design tokens. Import in web apps for programmatic use.
import tokens from '../tokens.json' with { type: 'json' };

export type ColorScheme = keyof typeof tokens.color; // 'light' | 'dark' | 'trading'
export const designTokens = tokens;
export const lightColors = tokens.color.light;
export const darkColors = tokens.color.dark;
export const motion = tokens.motion;
export const breakpoints = tokens.breakpoint;

export default tokens;
