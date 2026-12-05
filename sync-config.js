/* Cloud sync settings for Talib Jan.
   Phones exchange inventory changes through the free ntfy.sh relay:
   each phone publishes its pending changes (AES-GCM encrypted) and listens
   for the changes made on the other phones. No account, no server to run. */
window.TSS_SYNC_CONFIG = Object.freeze({
  /* Virtual endpoint the app talks to. sync-bridge.js answers these calls
     locally, so nothing is ever sent to this address. */
  url: "https://talibjan-sync.local",
  apiKey: "local-bridge",

  /* Relay used to move changes between the phones. */
  ntfyUrl: "https://ntfy.sh",
  topic: "talibjan-d96e395267996a669318b75ba60ca9e2",

  /* Shared encryption key. Change it only together with every phone. */
  key: "YBdLDvL5fbDFBwQX8x6Xp1tpa3VBCxW6Ru+wxIdD4+E="
});
