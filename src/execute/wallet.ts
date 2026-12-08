import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AnchorProvider, Wallet } from "@anchor-lang/core";
import { Connection, Keypair } from "@solana/web3.js";

/**
 * Demo wallet for devnet trades — a FRESH keypair generated for this
 * hackathon demo only. It has no relationship to any real wallet:
 * never the user's make.fun / Bybit / sweep wallet, never a mainnet key.
 * The secret key lives in exactly one file, outside the git repo,
 * mode 0600. Reports print only the public key.
 */

const here = dirname(fileURLToPath(import.meta.url));

/** Default path: work/keys/devnet-demo-keypair.json (outside the repo). */
export function defaultKeypairPath(): string {
  return (
    process.env.RADAR_DEVNET_KEYPAIR ??
    join(here, "..", "..", "..", "keys", "devnet-demo-keypair.json")
  );
}

export interface DemoKeypair {
  keypair: Keypair;
  /** True when the file was created by this call (fresh wallet). */
  created: boolean;
  path: string;
}

/** Load the demo keypair, generating + saving one (mode 0600) if absent. */
export async function loadOrCreateDemoKeypair(
  path: string = defaultKeypairPath(),
): Promise<DemoKeypair> {
  try {
    const raw = await readFile(path, "utf8");
    const secret = Uint8Array.from(JSON.parse(raw) as number[]);
    if (secret.length !== 64) {
      throw new Error(`demo keypair file ${path} is not a 64-byte secret key`);
    }
    return { keypair: Keypair.fromSecretKey(secret), created: false, path };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    const keypair = Keypair.generate();
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(Array.from(keypair.secretKey)), {
      mode: 0o600,
    });
    // writeFile mode only applies on creation; enforce explicitly.
    await chmod(path, 0o600);
    return { keypair, created: true, path };
  }
}

/** Anchor provider bound to the demo wallet (signing). */
export function buildDemoProvider(
  connection: Connection,
  keypair: Keypair,
): AnchorProvider {
  return new AnchorProvider(connection, new Wallet(keypair), {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
}
