// The plugin has no react-dom of its own; vitest.config.ts aliases it to the UI kit's copy (PAR-16280).
declare module "react-dom/server" {
  export function renderToStaticMarkup(element: unknown): string;
}
