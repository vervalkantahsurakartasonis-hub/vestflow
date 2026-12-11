import {
  BlockfrostProvider,
  BrowserWallet,
  KoiosProvider,
} from "@meshsdk/core";
import {
  credentialFromAddress,
  listPositions,
  positionView,
  VestFlow,
  vestingAddress,
  type Credential,
  type VestingPosition,
} from "vestflow-off-chain/vesting";

// VestFlow frontend (Cardano preprod).
//
// Reads positions at the linear-vesting script address through Koios'
// public preprod API by default; set BLOCKFROST_PREPROD_KEY in frontend/.env
// (see .env.example) to use your own Blockfrost project instead. Connecting
// a CIP-30 wallet enables creating positions and claiming/cancelling your
// own. All transaction building goes through the off-chain library
// (../off-chain), which wraps the ContractsLibrary MeshJS builders.

const NETWORK_ID = 0 as const; // preprod
const SCRIPT_ADDRESS = vestingAddress(NETWORK_ID);

type Config = { blockfrostKey?: string };

let provider: BlockfrostProvider | KoiosProvider;
let wallet: BrowserWallet | null = null;
let walletAddress: string | null = null;
let walletCredential: Credential | null = null;
let positions: VestingPosition[] = [];

const $ = (id: string) => document.getElementById(id)!;

function setStatus(message: string, isError = false) {
  const el = $("status");
  el.textContent = message;
  el.className = isError ? "status error" : "status";
}

function fmtAda(lovelace: bigint): string {
  const ada = Number(lovelace) / 1_000_000;
  return `${ada.toLocaleString(undefined, { maximumFractionDigits: 6 })} ADA`;
}

function fmtAsset(policyId: string, assetName: string, quantity: bigint): string {
  if (policyId === "") return fmtAda(quantity);
  let name = assetName;
  try {
    name = new TextDecoder().decode(
      Uint8Array.from(assetName.match(/../g) ?? [], (h) => parseInt(h, 16)),
    );
  } catch {
    /* keep hex */
  }
  return `${quantity.toLocaleString()} ${name} (${policyId.slice(0, 8)}…)`;
}

function fmtDate(ms: number): string {
  return new Date(ms).toLocaleString();
}

function isMine(position: VestingPosition, role: "beneficiary" | "locker") {
  if (!walletCredential) return false;
  const c = position.datum[role];
  return c.kind === walletCredential.kind && c.hash === walletCredential.hash;
}

function renderPositions() {
  const container = $("positions");
  const now = Date.now();
  const visible = walletCredential
    ? positions.filter((p) => isMine(p, "beneficiary") || isMine(p, "locker"))
    : positions;
  $("positions-title").textContent = walletCredential
    ? `My positions (${visible.length} of ${positions.length} at the script)`
    : `Positions at the script address (${positions.length})`;

  if (visible.length === 0) {
    container.innerHTML = `<p class="muted">${
      walletCredential
        ? "No positions for this wallet yet — create one below."
        : "No positions found."
    }</p>`;
    return;
  }

  container.innerHTML = "";
  for (const position of visible) {
    const view = positionView(position, now);
    const card = document.createElement("article");
    card.className = "card";
    const pct = Math.round(view.progress * 100);
    const assets = view.assets
      .map(
        (a) =>
          `<li>${fmtAsset(a.policyId, a.assetName, a.total)} total · ` +
          `<strong>${fmtAsset(a.policyId, a.assetName, a.claimable)}</strong> claimable now · ` +
          `${fmtAsset(a.policyId, a.assetName, a.locked)} locked</li>`,
      )
      .join("");
    card.innerHTML = `
      <div class="row spread">
        <code title="${position.utxo.input.txHash}#${position.utxo.input.outputIndex}">
          ${position.utxo.input.txHash.slice(0, 12)}…#${position.utxo.input.outputIndex}
        </code>
        <span class="badge">${pct}% vested</span>
      </div>
      <div class="bar"><div style="width:${pct}%"></div></div>
      <ul>${assets}</ul>
      <p class="muted">
        ${fmtDate(position.datum.startTime)} → ${fmtDate(position.datum.endTime)}
        · recovery after ${fmtDate(position.datum.recoveryTime)}
        ${isMine(position, "beneficiary") ? "· you are the beneficiary" : ""}
        ${isMine(position, "locker") ? "· you are the locker" : ""}
      </p>
      <div class="row actions"></div>`;
    const actions = card.querySelector(".actions")!;
    if (wallet && isMine(position, "beneficiary")) {
      const claimable = view.assets.some((a) => a.claimable > 0n);
      const btn = document.createElement("button");
      btn.textContent = claimable ? "Claim vested" : "Nothing claimable yet";
      btn.disabled = !claimable;
      btn.onclick = () => void runTx("Claim", () => vestflow().claim(position));
      actions.appendChild(btn);
    }
    if (wallet && isMine(position, "locker")) {
      const btn = document.createElement("button");
      btn.textContent = view.cancellable
        ? "Cancel & recover"
        : "Cancel (after recovery)";
      btn.disabled = !view.cancellable;
      btn.onclick = () => void runTx("Cancel", () => vestflow().cancel(position));
      actions.appendChild(btn);
    }
    container.appendChild(card);
  }
}

function vestflow(): VestFlow {
  if (!wallet) throw new Error("Connect a wallet first");
  return new VestFlow({
    provider,
    network: "preprod",
    wallet: wallet as never,
    networkId: NETWORK_ID,
  });
}

async function runTx(
  label: string,
  build: () => Promise<{
    txHash: string;
    sign: () => Promise<unknown>;
    submit: () => Promise<unknown>;
  }>,
) {
  try {
    setStatus(`Building ${label} transaction…`);
    const built = await build();
    setStatus(`Sign the ${label} transaction in your wallet…`);
    await built.sign();
    await built.submit();
    setStatus(`${label} submitted: ${built.txHash}`);
    await refresh();
  } catch (error) {
    setStatus(`${label} failed: ${(error as Error).message}`, true);
  }
}

async function refresh() {
  setStatus("Loading positions from preprod…");
  positions = await listPositions(provider, { networkId: NETWORK_ID });
  renderPositions();
  setStatus(
    `Loaded ${positions.length} position(s) from ${SCRIPT_ADDRESS.slice(0, 24)}…`,
  );
}

async function connectWallet() {
  const installed = BrowserWallet.getInstalledWallets();
  if (installed.length === 0) {
    setStatus(
      "No CIP-30 wallet found. Install a Cardano wallet (e.g. Eternl, Lace) set to preprod.",
      true,
    );
    return;
  }
  const first = installed[0]!;
  wallet = await BrowserWallet.enable(first.name);
  walletAddress = await wallet.getChangeAddress();
  walletCredential = credentialFromAddress(walletAddress);
  $("wallet").textContent = `${first.name}: ${walletAddress.slice(0, 20)}…`;
  ($("locker") as HTMLInputElement).value = walletAddress;
  renderPositions();
  setStatus("Wallet connected.");
}

function localInputToMs(id: string): number {
  const value = ($(id) as HTMLInputElement).value;
  const ms = new Date(value).getTime();
  if (!Number.isFinite(ms)) throw new Error(`Invalid date in #${id}`);
  return ms;
}

async function createPosition(event: Event) {
  event.preventDefault();
  if (!wallet || !walletAddress) {
    setStatus("Connect a wallet first.", true);
    return;
  }
  const beneficiary = ($("beneficiary") as HTMLInputElement).value.trim();
  const ada = Number(($("amount") as HTMLInputElement).value);
  if (!beneficiary || !(ada > 0)) {
    setStatus("Enter a beneficiary address and a positive ADA amount.", true);
    return;
  }
  await runTx("Lock", () =>
    vestflow().lock({
      beneficiaryAddress: beneficiary,
      lockerAddress: walletAddress!,
      assets: [
        { policyId: "", assetName: "", total: BigInt(Math.round(ada * 1_000_000)) },
      ],
      startTime: localInputToMs("start"),
      endTime: localInputToMs("end"),
      recoveryTime: localInputToMs("recovery"),
    }),
  );
}

async function main() {
  $("script-address").textContent = SCRIPT_ADDRESS;
  let config: Config = {};
  try {
    config = (await (await fetch("/config.json")).json()) as Config;
  } catch {
    /* defaults below */
  }
  provider = config.blockfrostKey
    ? new BlockfrostProvider(config.blockfrostKey)
    : // Same-origin proxy (server.mjs) to Koios' public preprod API.
      new KoiosProvider(`${location.origin}/koios`);
  $("provider").textContent = config.blockfrostKey
    ? "Blockfrost (your key)"
    : "Koios public preprod API (via local proxy)";

  // Sensible defaults: start now, end in 30 days, recovery 7 days after end.
  const toLocal = (ms: number) =>
    new Date(ms - new Date().getTimezoneOffset() * 60_000)
      .toISOString()
      .slice(0, 16);
  const now = Date.now();
  ($("start") as HTMLInputElement).value = toLocal(now);
  ($("end") as HTMLInputElement).value = toLocal(now + 30 * 86_400_000);
  ($("recovery") as HTMLInputElement).value = toLocal(now + 37 * 86_400_000);

  $("connect").addEventListener("click", () => void connectWallet());
  $("refresh").addEventListener("click", () => void refresh());
  $("create-form").addEventListener("submit", (e) => void createPosition(e));
  await refresh();
}

void main().catch((error: Error) => setStatus(error.message, true));
