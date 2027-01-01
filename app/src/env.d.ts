/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SERVER_URL: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
/** True in the builds that contain the connect page (vite.config.ts). */
declare const __CONNECT_PAGE__: boolean;
