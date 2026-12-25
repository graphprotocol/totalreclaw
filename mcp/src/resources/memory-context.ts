// ── Resource Definition ──────────────────────────────────────────────────────

export const memoryContextResource = {
  uri: 'memory://context/summary',
  name: 'Memory Summary',
  title: 'Your TotalReclaw Context',
  description:
    'A summary of your most important and recent memories. Include this for personalized responses.',
  mimeType: 'text/markdown',
  annotations: {
    audience: ['assistant'] as string[],
    priority: 0.9,
  },
};
