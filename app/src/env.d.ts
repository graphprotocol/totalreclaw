/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SERVER_URL: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
/** True in the builds that contain the connect page (vite.config.ts). */
declare const __CONNECT_PAGE__: boolean;
/** The local server's `127.0.0.1:port` in a local build with the stand-in proof, else "". */
declare const __CONNECT_STANDIN__: string;
/** In a local build, the account code that takes server keys on its local chain, else "". */
declare const __CONNECT_ACCOUNT__: string;
