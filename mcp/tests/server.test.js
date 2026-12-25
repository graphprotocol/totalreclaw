/**
 * @jest-environment node
 */

const {
  rememberToolDefinition,
  recallToolDefinition,
  forgetToolDefinition,
  exportToolDefinition,
  importToolDefinition,
} = require('../dist/tools/index.js');

describe('MCP Tool Definitions', () => {
  it('should define remember tool with correct schema', () => {
    expect(rememberToolDefinition.name).toBe('totalreclaw_remember');
    // Batch mode: neither fact nor facts is strictly required (one or the other)
    expect(rememberToolDefinition.inputSchema.properties.fact.type).toBe('string');
    expect(rememberToolDefinition.inputSchema.properties.facts.type).toBe('array');
    expect(rememberToolDefinition.inputSchema.properties.importance.minimum).toBe(1);
    expect(rememberToolDefinition.inputSchema.properties.importance.maximum).toBe(10);
    // Tool annotations
    expect(rememberToolDefinition.annotations.idempotentHint).toBe(true);
    expect(rememberToolDefinition.annotations.readOnlyHint).toBe(false);
  });

  it('should define recall tool with correct schema', () => {
    expect(recallToolDefinition.name).toBe('totalreclaw_recall');
    expect(recallToolDefinition.inputSchema.required).toContain('query');
    expect(recallToolDefinition.inputSchema.properties.query.type).toBe('string');
    expect(recallToolDefinition.inputSchema.properties.k.default).toBe(16);
  });

  it('should define forget tool with correct schema', () => {
    expect(forgetToolDefinition.name).toBe('totalreclaw_forget');
    expect(forgetToolDefinition.inputSchema.properties.fact_id).toBeDefined();
    expect(forgetToolDefinition.inputSchema.properties.query).toBeDefined();
  });

  it('should define export tool with correct schema', () => {
    expect(exportToolDefinition.name).toBe('totalreclaw_export');
    expect(exportToolDefinition.inputSchema.properties.format.enum).toContain('markdown');
    expect(exportToolDefinition.inputSchema.properties.format.enum).toContain('json');
  });

  it('should define import tool with correct schema', () => {
    expect(importToolDefinition.name).toBe('totalreclaw_import');
    expect(importToolDefinition.inputSchema.required).toContain('content');
    expect(importToolDefinition.inputSchema.properties.merge_strategy.enum).toContain('skip_existing');
    expect(importToolDefinition.inputSchema.properties.merge_strategy.enum).toContain('overwrite');
    expect(importToolDefinition.inputSchema.properties.merge_strategy.enum).toContain('merge');
  });
});
