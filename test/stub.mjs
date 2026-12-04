// Minimal stand-in for @opencode/plugin so the server entrypoint can be
// exercised with a mock plugin context in tests.
export const Plugin = { define: (definition) => definition };
