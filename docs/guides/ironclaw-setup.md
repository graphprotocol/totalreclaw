# IronClaw Setup Guide

> **Status (paused 2026-04-18): first-class IronClaw integration is on hold.** IronClaw uses the generic TotalReclaw MCP server (`@totalreclaw/mcp-server`). There are no IronClaw lifecycle hooks, so nothing is recalled or stored by itself: the agent decides when to call a tool, or a routine asks it to.

## What you need

- A local IronClaw installation, v0.22 or later (with MCP client support). Hosted IronClaw (NEAR AI Cloud) has no Node.js and cannot run the server.
- Node.js 20 or later.
- About 230 MB of disk space for the embedding model, downloaded once.

## 1. Add the server

Add this to your IronClaw MCP configuration (typically `~/.ironclaw/mcp.json`, or through the dashboard), then restart IronClaw:

```json
{
  "mcpServers": {
    "totalreclaw": {
      "command": "npx",
      "args": ["-y", "@totalreclaw/mcp-server"]
    }
  }
}
```

No recovery phrase goes into this file.

## 2. Set up your account

Ask your agent to *"Set up TotalReclaw"*. It calls `totalreclaw_pair` and gives you a link and a 6-digit PIN. Open the link in any browser and enter the PIN. The page creates your 12-word recovery phrase, or takes the one you already have. The phrase never goes through the chat. **Write it down: it is the only way back into your memories.**

The link works for about 10 minutes. When the page is done, the memory tools work in the same conversation (server 3.6.1 or later). If a tool still says TotalReclaw is not configured, restart IronClaw.

## 3. Store memories after conversations (optional)

A routine can ask the agent to store what matters:

```json
{
  "name": "totalreclaw-extract",
  "schedule": "*/30 * * * *",
  "prompt": "Review your recent conversations. Store important facts, preferences and decisions with totalreclaw_remember, one fact per memory."
}
```

## Good to know

- The tools are the same in every MCP app: [available tools and what to say](./claude-code-setup.md#available-tools).
- Memories are encrypted on your computer. Recalled memories are decrypted there and put into the model's context, so your LLM provider can read them. With `ollama` they stay on your machine.
- IronClaw has its own `memory_write` and `memory_read` tools. If the agent uses those instead, tell it to use `totalreclaw_remember`.
- Plans and prices: [totalreclaw.xyz/pricing](https://totalreclaw.xyz/pricing/).
