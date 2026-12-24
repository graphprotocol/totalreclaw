/** OpenClaw sets this for the commands an agent runs; a person's own shell does not have it. */
export const inAgentShell = (): boolean => process.env.OPENCLAW_SHELL === 'exec';
