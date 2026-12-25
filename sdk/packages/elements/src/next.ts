/** Of all that is built here: see vite.config.ts. */
declare const __FLUX_BUILD__: string;

/** Where this script is from. In a plain one `import()` would look next to the page. */
export const here: string | undefined = (globalThis.document?.currentScript as HTMLScriptElement | null)?.src || import.meta.url;

/** Where a file is that was built with this one. */
export const next = (name: string): string => new URL(`./flux-elements.${name}.js?v=${__FLUX_BUILD__}`, here).href;
