# Sensitive-data filter

> Draft copy, pending approval (internal #549). The block message below is the same one shown to users.

TotalReclaw checks every memory before it is stored, and keeps secrets and sensitive identifiers out of your vault unless you say otherwise. The check runs on your own machine, inside the TotalReclaw client, before anything is encrypted or written on-chain.

It checks all the free text that is stored with a memory: the text, the reason ("because …"), the names and roles of people and things in it, and every list of a session summary. The reason is also read together with the text, so "my PIN code" with the reason "4821" is caught.

## What it catches

| Category | Examples | How it is recognised |
|---|---|---|
| API keys | OpenAI, Anthropic, GitHub, GitLab, Google, AWS, Stripe, Slack, Hugging Face, npm, PyPI, Groq, xAI, OpenRouter, Telegram bot tokens; `api_key = …`, `client_secret: …`, `GITHUB_TOKEN=…` | Provider prefixes, or a key name followed by a long value |
| Access tokens | JWTs, `Bearer …`, `Authorization: Basic …` / `token …`, `access_token=…` | Token shape or header syntax |
| Passwords and PINs | "my wifi password is …", "PIN code: …", `DB_PASSWORD=…`, `postgres://user:pass@host` | A password/PIN keyword followed by a secret-looking value, or credentials inside a URL |
| Private keys | 64/128-character hex keys, PEM `PRIVATE KEY` blocks, `xprv…` extended keys, base58/WIF keys | Shape. Hex and base58 strings count as a key when a word like "private key" or "seed" comes before them |
| Wallet recovery phrases | 12–24 words from the BIP-39 word list | Word list plus the BIP-39 checksum |
| Payment cards | Visa, Mastercard, Amex, Discover, JCB, Diners, UnionPay, Maestro | Issuer prefix, length and the Luhn check digit |
| Bank accounts | IBANs | Country length and the IBAN mod-97 check |
| Government IDs | Portuguese NIF and Cartão de Cidadão, Spanish DNI/NIE, Italian codice fiscale, French social security number, US SSN, Brazilian CPF; passport, ID card, driving licence, National Insurance, NHS, Aadhaar, BSN, Steuer-ID and PESEL numbers named as such | Official check digits, or the ID's name followed by the number |

Not filtered: names, e-mail addresses, phone numbers, street addresses, dates, and facts *about* a sensitive item that leave out the value ("I use a hardware wallet", "my doctor is Dr. Sousa"). The extraction prompt also asks the model not to extract secrets, so most never reach the filter.

The filter works on patterns. It can miss a secret written in an unusual way, so don't rely on it alone.

## What happens

- **Automatic memory** (Hermes and OpenClaw extraction every few turns, session summaries, imports on OpenClaw, mirrors of Hermes' built-in memory tool): anything the filter catches is dropped. In a session summary, a list entry (an outcome, a topic, a file name) is removed on its own; the summary is dropped only when its text or title is caught, or when the text, the title, the summary text and the entries together hold a clear match.
- The OpenClaw digest is built only from memories the filter allows, and a stored digest is checked again before it is shown. An import of exported memories says how many it left out.
- **Session summaries the agent writes with `totalreclaw_debrief`** (MCP): a list entry is removed in the same way. If the text itself is a clear match, the agent asks you first. Only the category is logged, never the text.
- **The OpenClaw plugin's remember command in a terminal:** a clear match is not stored, and there is no override there.
- **When you ask the agent to remember something:**
  - a clear match (a valid card number, a checksum-valid recovery phrase, a named password…) is **not stored**. The agent tells you, in the words shown below, and stores it only if you confirm;
  - a weaker match (a hex string with no "private key" label, an SSN-shaped number with no "SSN" label, a failed check digit) is stored, because you asked.

The messages are the same on every client:

> Not saved: this looks like it contains a payment card number. TotalReclaw doesn't store financial identifiers unless you confirm you want it saved.

To store it anyway, tell the agent you really want it saved. The agent then repeats the call with `allow_sensitive: true`, with the exact same text and reason. If the text and the reason hold two kinds of sensitive data, you get one question that names both. Your vault is end-to-end encrypted, so this is your call to make. The filter exists so nothing lands there by accident.

## For integrators

- A `confirm_token` authorizes exactly the normalized value it was issued for: the blocked text, the blocked reason, or both. A field that was not blocked can change. Values are compared normalized (NFKC, case-folded, whitespace-collapsed; MCP uses `toLowerCase()`, slightly weaker than Python `casefold()` on exotic input). The token is also bound to the issuing conversation where the client has conversation ids (MCP: value only). Any other value or conversation re-blocks with a fresh token.
- One save can need more than one question (Hermes): sensitive data, a forgotten fact, a pinned memory. The next call takes one `confirm_token`: pass the newest one. It carries the answers already given, for what each question named. Keep `allow_sensitive=true`.
- Core function: `pii_filter(text)` in `totalreclaw-core`. WASM `piiFilter`, PyO3 `pii_filter`. Both return `{"decision":"allow"}` or `{"decision":"block"|"flag","category":"…","message":"…"}`.
- Blocked explicit remember result (Hermes): `{"stored": false, "blocked": "sensitive", "category": "…", "message": "…", "override": "allow_sensitive"}`. `category` is one tag, or two joined with ", " when two fields are blocked for different kinds.
- Contract: [client-consistency spec](../specs/totalreclaw/client-consistency.md#sensitive-data-pii--credential-filter). Test corpus: `tests/parity/pii/corpus.json`.
- MCP `totalreclaw_debrief`: a blocked narrative gives the same result with `"success": false` in front. `removed_sensitive` counts what was left out (list entries, and a session id that holds a clear match), and `removed_categories` names the kinds. If the narrative and the list entries only hold a clear match together ("PIN code" and "4821"), you are asked in the same way. If the check itself cannot run on a list entry, or on the narrative read together with the entries, the answer is `"success": false` and nothing is stored.
- Wired into Hermes, the MCP server (`totalreclaw_remember` and `totalreclaw_debrief`, managed and self-hosted, plus the trajectory poller) and the OpenClaw plugin (automatic writes, imports, `memory_save` and the terminal remember command). ZeroClaw does not run the filter yet; see Known Gaps in the repository `CLAUDE.md`.
- OpenClaw `memory_save`: a clear match answers `confirmation_required` with `blocked: "sensitive"`. The yes (`allow_sensitive: true` and the `confirm_token`) counts only after a new message from the same user in the chat that asked (the same holds for the yes to forget a memory). Where OpenClaw gives no session key that matches a message, for example for a scheduled run, a new message from that user in any chat counts. If the check cannot run, the memory is stored and the answer says so (`sensitive_check`); an automatic write is left out and counted in the log.
- Hermes: a confirmation counts only from the person that was asked. In a group where Hermes does not say who wrote a message, the agent cannot take a yes: confirm in a direct chat or in the terminal.
- Hermes confirmation token: a new message is known by its time, or by the turn id. Hermes always gives the time. In a host that gives neither, the end of a turn counts instead, so the late end of the turn before can count as a new message.
- MCP confirmation token: the MCP server has no conversation-turn signal, so a confirm token only needs to be at least 5 seconds old (Hermes requires a new message from the user). An agent can therefore confirm without the user; this is a known gap.
