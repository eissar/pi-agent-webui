import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export function assertLocalPiSdk() {
  const sdkRoot = path.join(homedir(), ".pi", "agent", "sdk");
  let version;
  try {
    const output = execFileSync("pi", ["--version"], {
      encoding: "utf8",
      timeout: 10000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    const match = output.match(/^(?:pi\s+(?:v)?)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/);
    if (!match) throw new Error(`Unexpected pi --version output: ${JSON.stringify(output)}`);
    version = match[1];
  } catch (error) {
    throw new Error(`Cannot verify the local Pi SDK at ${sdkRoot}.\nRun pi --version and ensure pi is on PATH.\n${error.message}`);
  }
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  const install = `npm install --prefix ${quote(sdkRoot)} --save-exact ${quote(`@earendil-works/pi-coding-agent@${version}`)}`;
  const instructions = `Detected Pi CLI version: ${version}\nInstall the matching SDK:\n  ${install}\nThen rerun npm run serve.`;
  const manifest = path.join(sdkRoot, "node_modules", "@earendil-works", "pi-coding-agent", "package.json");
  let sdk;
  try {
    sdk = JSON.parse(readFileSync(manifest, "utf8"));
  } catch {
    throw new Error(`Local Pi SDK missing or invalid at ${manifest}.\n${instructions}`);
  }
  if (sdk.name !== "@earendil-works/pi-coding-agent" || sdk.version !== version) {
    throw new Error(`Local Pi SDK version mismatch at ${sdkRoot}: SDK ${sdk.version ?? "unknown"}, pi CLI ${version}.\n${instructions}`);
  }
  return { sdkRoot, version };
}
