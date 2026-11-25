import { assertLocalPiSdk } from "./assert-local-pi-sdk.mjs";

try {
  assertLocalPiSdk();
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

await import("../out/server/main.mjs");
