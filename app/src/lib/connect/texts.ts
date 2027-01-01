/**
 * Every sentence of the connect page. A sentence that names the assistant takes
 * the name, which comes from the page's list (config.ts). Before the server is
 * checked the name is not known.
 */
export const TITLE_BEFORE_CHECK = "Connect to TotalReclaw";
export const title = (name: string) => `Connect ${name} to TotalReclaw`;
export const whatItCanDo = (name: string) => `${name} will be able to save, read and forget your memories.`;
export const notEndToEnd = (name: string) =>
  `This is not end-to-end encrypted like our apps: our server for ${name} holds your vault’s keys and reads your memories to answer ${name}.`;
export const onlyIfYouStarted = (name: string) =>
  `Continue only if you started this in ${name} yourself. If somebody sent you this link, close this page.`;

export const CHECKING = "Checking the server…";
export const CONNECT_WITH_PASSKEY = "Connect with passkey";
export const USE_PHRASE = "Use a recovery phrase instead";
export const PHRASE_LABEL = "Recovery phrase";
export const CONNECT = "Connect";
export const CONNECTING = "Connecting…";
export const NO_VAULT_YET = "I don’t have a vault yet";
export const HAVE_PHRASE = "I have a recovery phrase";
export const NOT_SAVED =
  "This browser could not save the vault with a passkey. Keep your recovery phrase: it is the only way back to this vault, and you need it to disconnect from another browser.";
export const CONNECT_WITHOUT_SAVING = "Connect without saving on this device";

export const NO_MEMORIES = "This phrase opens a vault with no memories. If you expected memories, check the phrase.";
export const OTHER_VAULT = "This phrase opens a different vault than the one saved on this device.";
export const CONNECT_ANYWAY = "Connect anyway";
export const CHANGE_PHRASE = "Change the phrase";

export const DEAD_LINK = "This link no longer works. Start connecting again from your assistant.";
export const CHECK_FAILED =
  "We could not check the server, so nothing was sent. Try again later. If it keeps happening, please tell us and give this code: C1.";
export const CLOCK_WRONG = "Check your device’s date and time, then start connecting again from your assistant.";
export const KEEP_NEW_PHRASE = "If you wrote down a new recovery phrase, keep it and use it.";
export const tookTooLong = (name: string) => `This took too long. Start again in ${name}. ${KEEP_NEW_PHRASE}`;
export const alreadyConnected = (name: string) => `${name} is already connected. Go back to ${name}.`;
export const connectFailed = (name: string) => `Connecting did not work. Start again in ${name}. Code: C2.`;

export const INVITATION_NEEDED = "This test is by invitation. Enter your invitation code.";
export const INVITATION_LABEL = "Invitation code";
export const INVITATION_FORM =
  "This is not an invitation code. A code has 16 letters and digits, like ABCD-EFGH-JKMN-PQRS.";
export const INVITATION_NOT_VALID = "This code was not accepted. Check it and try again. A code works once.";
export const tooManyTries = (name: string) => `Too many codes did not work. Start again in ${name}.`;
export const FULL = "This test has no free places at the moment.";
export const VAULT_STOPPED =
  "We have stopped this vault, so it cannot connect. Starting again does not help. If you think this is a mistake, please tell us.";

// A server with a key of its own: the account takes that key first.
/** Approved words. */
export const UPGRADE_CONSENT =
  "Connecting upgrades your account contract to allow revocable access; your address does not change.";
/** Shown before every new server key; after an upgrade, with UPGRADE_STAYS first. */
export const KEY_CONSENT =
  "Our server gets a key that can save to your vault for 90 days. You can turn it off in Settings.";
export const UPGRADE_STAYS = "This upgrade stays.";
export const ADDING_KEY = "Connecting… Your account is being updated first. This can take a minute.";
export const KEY_NOT_ADDED =
  "Your account could not be updated, so your keys were not sent. Try again in a moment.";
export const KEY_NOT_SEEN = "Our server does not see the change to your account yet. Try again in a moment.";
export const SERVER_BUSY = "Our server is busy. Try again in a moment.";
export const TRY_AGAIN = "Try again";
export const keyListFull = (name: string) =>
  `Your account has 8 server keys, the most it can hold. Disconnect one in Settings, then start again in ${name}.`;
export const KEYS_DAILY_LIMIT = "Too many changes to your account today. Try again tomorrow.";

export const TEST_PAGE = "This is a test page. Use a test vault.";
export const UNREACHABLE = "We can’t reach TotalReclaw right now.";
export const NOT_A_PHRASE = "That isn’t a valid recovery phrase. Check each word and try again.";
export const CANNOT_UNLOCK = "Couldn’t unlock on this device. Try your recovery phrase.";

/** On the connect page, under the warnings. */
export const howToEnd = (name: string) =>
  `To end it, press Disconnect in Settings in this web app. Removing the connector in ${name} alone does not delete our server’s copy of your keys.`;

// ── Settings: connected assistants ──────────────────────────────────────────

export const CONNECTIONS_TITLE = "Connected assistants";
export const CONNECTIONS_ABOUT = "Assistants that reach this vault through our server.";
export const REMOVING_IS_NOT_ENOUGH =
  "Removing the connector in your assistant does not delete our server’s copy of your keys. Disconnect here.";
export const KEYS_CANNOT_CHANGE =
  "Vault keys cannot be changed. If they ever leak from our server, only a new vault protects your memories.";
export const SHOW_CONNECTIONS = "Show connected assistants";
export const NO_CONNECTIONS = "No assistant is connected.";
export const DISCONNECT = "Disconnect";
export const UNKNOWN_ASSISTANT = "an assistant";
export const connectedTo = (name: string) => `Connected to ${name}`;
export const disconnected = (name: string) => `Disconnected ${name}.`;
export function disconnectQuestion(name: string, last: boolean): string {
  const deletes = last ? " Our server deletes your keys." : "";
  return `Disconnect ${name}?\n\nIt can no longer save or read your memories.${deletes} This does not undo what was already read.`;
}
// An assistant with its own server key. Our server looks at the chain, and
// ends a connection whose key is off, as a Disconnect does.
export const savesUntil = (day: string) => `can save until ${day}`;
export const serverKey = (key: string) => `Server key ${key.slice(0, 6)}…${key.slice(-4)}`;
export const keyOff = (name: string) => `${name} can no longer save memories.`;
export const CAN_STILL_STOP = "You can still stop a server key from saving here.";
export const SERVER_NOT_REACHED = `Our server cannot be reached. ${CAN_STILL_STOP}`;
export const SERVER_NOT_CHECKED = `${CHECK_FAILED} ${CAN_STILL_STOP}`;
/** For a key that is off on the chain while our server has not ended the connection. */
const STOPS_SOON =
  "The assistant stops within a few minutes, and up to one hour if our server cannot read the chain at that time.";
export const savingStopped = (name: string) =>
  `${name}: turned off. ${STOPS_SOON} Our server has not confirmed that it deleted your keys. Look here again later.`;
export const NOT_CONFIRMED = "Disconnecting is not confirmed yet. Look again in a few minutes.";
export const notTurnedOff = (why = "Try again.") => `Could not turn it off. ${why}`;
export const ACCOUNT_NOT_READ =
  "Your account could not be read just now, so nothing is known about your server keys. Try again in a moment.";
export const UNNAMED_KEY = "A key that our server does not name can still save. Disconnect it too if you do not know it.";
const keyOnly = (name: string, when: string) =>
  `Disconnect ${name}?\n\n${when} Our server may still hold a copy of your vault keys, which open your memories for reading.`;
/** Asked when our server cannot be reached. */
export const revokeQuestion = (name: string) => keyOnly(name, STOPS_SOON);
/** Asked about a key for which our server names no assistant. */
export const unnamedKeyQuestion = (name: string) => keyOnly(name, "It can no longer save memories.");
export const nothingChanged = (name: string) =>
  `Our server cannot be reached, so nothing was changed for ${name}. Try again later.`;
export const CONNECTIONS_FAILED = "That did not work. Try again.";
export const SHOW_AGAIN = "This took too long. Press the button to show your connections again.";

// A passkey question that the browser did not take, or that the user closed.
export const PASSKEY_ONE_MORE = "The passkey step did not open, or it was closed. Press the button to go on.";
export const CONTINUE_WITH_PASSKEY = "Continue with passkey";
export const CANCEL = "Cancel";
