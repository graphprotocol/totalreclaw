# Phrase backups (retired)

**We can't recover your vault. Your recovery phrase is the only way back if you lose your devices** (unless you already have one of the retired backups below). Write it down and keep it somewhere safe and private before you use your vault.

The vault app (`app.totalreclaw.xyz`) used to offer two encrypted backups of the recovery phrase: one stored with TotalReclaw, and one downloaded as a file. **The app no longer makes either one.** Backups that already exist still work for now, but don't rely on them.

This affects only the vault app. Agent clients (Hermes, the MCP server, the OpenClaw plugin, ZeroClaw) never used these backups.

## A passkey is not a backup

A passkey unlocks your vault in one browser. Unless you made a backup with it earlier, it opens the keys stored in that browser and nothing else. A passkey that syncs to your other devices does not bring your vault to them.

## If you already have a backup

1. Find your written recovery phrase and check that all 12 words are readable.
2. If you don't have it, keep your backup and the passkey that made it. Neither the browser nor TotalReclaw can show you the phrase.

Anyone who gets into the account that syncs your passkey (Apple, Google or your password manager), along with its PIN or device passcode, could open a backup stored with TotalReclaw. A file backup kept in that same account has the same weakness.

**Settings → Existing backups** lists the backups stored with TotalReclaw and lets you remove one. Remove one only if you have your written phrase. Removing it does not undo an earlier theft: if someone may have opened it, treat the phrase as exposed. If your memories are sensitive, start a new vault.

## Recovering a vault

On a new or wiped device, pick **I already have one**:

- **Use recovery phrase instead**: type your 12 words. This device enrols its own passkey.
- **Recover with passkey**: works only if this passkey has an existing backup with TotalReclaw.
- **Open a backup file**: works only with the passkey that made the file.

If you have neither your phrase nor an existing backup with its passkey, nothing recovers the vault on a new device. A mechanism that could do so would let someone other than you do it too.
