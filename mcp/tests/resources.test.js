/**
 * @jest-environment node
 */

/** The memory context resource. */

const { memoryContextResource } = require('../dist/resources/memory-context.js');

describe('Memory Context Resource Definition', () => {
  it('has correct URI', () => {
    expect(memoryContextResource.uri).toBe('memory://context/summary');
  });

  it('has a name and title', () => {
    expect(typeof memoryContextResource.name).toBe('string');
    expect(memoryContextResource.name.length).toBeGreaterThan(0);
    expect(typeof memoryContextResource.title).toBe('string');
    expect(memoryContextResource.title.length).toBeGreaterThan(0);
  });

  it('has text/markdown mimeType', () => {
    expect(memoryContextResource.mimeType).toBe('text/markdown');
  });

  it('has annotations with assistant audience and high priority', () => {
    expect(memoryContextResource.annotations.audience).toContain('assistant');
    expect(memoryContextResource.annotations.priority).toBeGreaterThanOrEqual(0.8);
  });
});
