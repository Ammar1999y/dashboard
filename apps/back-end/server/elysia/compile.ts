import { aot } from 'elysia/plugin/aot/bun';

/**
 * Generate handlers for every route that could be registered at boot.
 * Keep Elysia's production checks dynamic and fail the build if a handler
 * still needs the runtime compiler. Bun's define contains a runtime read,
 * not a JSON constant for the plugin to evaluate during capture.
 */
export function compileRoutes(entry: string) {
  return aot(entry, {
    target: 'bun',
    strip: true,
    production: false,
    define: {},
  });
}
