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

export const NO_MEMORIES = "This phrase opens a vault with no memories. If you expected memories, check the phrase.";
export const OTHER_VAULT = "This phrase opens a different vault than the one saved on this device.";
export const CONNECT_ANYWAY = "Connect anyway";
export const CHANGE_PHRASE = "Change the phrase";

export const DEAD_LINK = "This link no longer works. Start connecting again from your assistant.";
export const CHECK_FAILED =
  "We could not check the server, so nothing was sent. Try again later. If it keeps happening, please tell us and give this code: C1.";
export const CLOCK_WRONG = "Check your device’s date and time, then start connecting again from your assistant.";
export const tookTooLong = (name: string) =>
  `This took too long. Start again in ${name}. If you wrote down a new recovery phrase, keep it and use it.`;
export const alreadyConnected = (name: string) => `${name} is already connected. Go back to ${name}.`;
export const connectFailed = (name: string) => `Connecting did not work. Start again in ${name}. Code: C2.`;

export const TEST_PAGE = "This is a test page. Nothing was sent.";
export const UNREACHABLE = "We can’t reach TotalReclaw right now.";
export const NOT_A_PHRASE = "That isn’t a valid recovery phrase. Check each word and try again.";
export const CANNOT_UNLOCK = "Couldn’t unlock on this device. Try your recovery phrase.";
