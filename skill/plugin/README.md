# TotalReclaw for OpenClaw

End-to-end encrypted memory for [OpenClaw](https://github.com/openclaw/openclaw) agents. Memories are encrypted on your machine with a key from your 12-word recovery phrase; the server cannot decrypt them. Search tags are keyed with a key from the same phrase, so words cannot be read back from them; the service still sees which memories share a tag ([details](https://github.com/graphprotocol/totalreclaw/blob/main/docs/SECURITY.md#what-the-search-tags-reveal)). The embedding library's usage reports are switched off.

## Install

```bash
openclaw plugins install npm:@totalreclaw/totalreclaw
openclaw plugins enable totalreclaw
```

Then ask your agent to *"set up TotalReclaw"*. It gives you a link and a PIN; you create or enter the recovery phrase in your browser. Never paste the phrase into the chat.

Full steps and troubleshooting: [setup guide](../../docs/guides/openclaw-setup.md). Agent instructions: [`SKILL.md`](./SKILL.md).

## What it does

- **Recall:** relevant memories are added before the agent answers; `memory_search` and `memory_get` look them up.
- **Capture:** facts are extracted from the conversation in the background, with the model provider you chose. It can be off until there is a model and key for it ([which model](../../docs/guides/openclaw-setup.md#which-model-reads-your-chats)). `memory_save` stores one on request.
- **Curation:** `memory_pin`, `memory_unpin`, `memory_retype`, `memory_set_scope`, and `memory_forget` when you ask to forget.
- **Types:** `claim`, `preference`, `directive`, `commitment`, `episode`, `summary` ([guide](../../docs/guides/memory-types-guide.md)).
- **Group chats:** memory is off until the owner allows the group ([rules](../../docs/guides/openclaw-setup.md#group-chats)).
- **Sensitive data:** passwords, card numbers and the like are not stored automatically ([filter](../../docs/guides/sensitive-data-filter.md)).
- **Import** from Mem0, MCP Memory, ChatGPT, Claude and Gemini (Pro on the managed service, [guide](../../docs/guides/importing-memories.md)). An import asks before it sends text to your model provider.

Recall and capture read the conversation, so OpenClaw asks for conversation access. `plugins.entries.totalreclaw.hooks.allowPromptModification: false` (`allowPromptInjection` on 2026.6.11) turns automatic recall off.

## Configuration

Defaults work for the managed service. Set `TOTALRECLAW_SERVER_URL` only for staging. Self-hosted mode is not available yet: see the [self-hosted guide](../../docs/guides/self-hosted-deployment.md). All variables: [env vars reference](../../docs/guides/env-vars-reference.md).

## Development

```bash
cd skill/plugin
npm install
npm run build
npm test
```

## License

MIT, see the repository LICENSE file.
