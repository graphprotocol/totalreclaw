/** Every sentence of the connect page. The assistant's name is one setting (config.ts). */
import { ASSISTANT_NAME as NAME } from "./config";

export const TITLE = `Connect ${NAME} to TotalReclaw`;
export const WHAT_IT_CAN_DO = `${NAME} will be able to save, read and forget your memories.`;
export const NOT_END_TO_END = `This is not end-to-end encrypted like our apps: our server for ${NAME} holds your vault’s keys and reads your memories to answer ${NAME}.`;
export const ONLY_IF_YOU_STARTED = `Continue only if you started this in ${NAME} yourself. If somebody sent you this link, close this page.`;

export const CHECKING = "Checking the server…";
export const CONNECT_WITH_PASSKEY = "Connect with passkey";
export const USE_PHRASE = "Use a recovery phrase instead";
export const PHRASE_LABEL = "Recovery phrase";
export const CONNECT = "Connect";
export const CONNECTING = "Connecting…";

export const NO_MEMORIES = "This phrase opens a vault with no memories. If you expected memories, check the phrase.";
export const OTHER_VAULT = "This phrase opens a different vault than the one saved on this device.";
export const CONNECT_ANYWAY = "Connect anyway";
export const CHANGE_PHRASE = "Change the phrase";

export const DEAD_LINK = `This link no longer works. Start connecting again in ${NAME}.`;
export const CHECK_FAILED =
  "We could not check the server, so nothing was sent. Try again later. If it keeps happening, please tell us and give this code: C1.";
export const CLOCK_WRONG = "Check your device’s date and time, then start connecting again from your assistant.";
export const TOOK_TOO_LONG = `This took too long. Start again in ${NAME}.`;
export const ALREADY_CONNECTED = `${NAME} is already connected. Go back to ${NAME}.`;
export const CONNECT_FAILED = `Connecting did not work. Start again in ${NAME}. Code: C2.`;

export const TEST_PAGE = "This is a test page. Nothing was sent.";
export const UNREACHABLE = "We can’t reach TotalReclaw right now.";
export const NOT_A_PHRASE = "That isn’t a valid recovery phrase. Check each word and try again.";
export const CANNOT_UNLOCK = "Couldn’t unlock on this device. Try your recovery phrase.";
