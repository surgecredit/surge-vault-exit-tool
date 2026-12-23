import * as bitcoin from "bitcoinjs-lib";
import ecc from "@bitcoinerlab/secp256k1";
import {
  NETWORK,
  Utxo,
  pushTx,
  estimateExitTxVsize,
  selectSweepUtxos,
  MAX_FEE_SHARE,
  getFeeRates,
  getTipHeight,
} from "./bitcoin";
import { createExitScript } from "./scripts";
import { VaultInfo } from "./vault";

bitcoin.initEccLib(ecc);

export type ExitTransactionResult = {
  txid: string;
  txHex: string;
  fee: number;
  amountSent: number;
  uneconomic: number;
  remaining: number;
  spent: string[]; // txid:vout
};

export type ExitTransactionBuildResult = {
  psbtHex: string;
  fee: number;
  amountSent: number;
  // Kept from the build so the broadcast check does not trust wallet-returned data.
  inputs: { txid: string; vout: number; value: number }[];
  outputScriptHex: string;
  // Eligible outputs left out: too costly at the current fee rate, or over the per-sweep limit.
  uneconomic: number;
  remaining: number;
};

/**
 * Build an exit transaction PSBT for wallet signing.
 *
 * This uses the EXIT script path (user-only, after timelock).
 */
export async function buildExitTransaction(
  vault: VaultInfo,
  eligibleUtxos: Utxo[],
  destinationAddress: string,
  userXOnly: Buffer,
): Promise<ExitTransactionBuildResult> {
  if (eligibleUtxos.length === 0) {
    throw new Error("No UTXOs available in the vault");
  }

  const feeRates = await getFeeRates(); // validated: 1..MAX_FEE_RATE_SAT_VB
  const feeRate = Math.ceil(feeRates.halfHourFee);
  const { selected: utxos, uneconomic, remaining } = selectSweepUtxos(eligibleUtxos, feeRate);
  if (utxos.length === 0) {
    throw new Error(
      `At ${feeRate} sat/vB the fee is more than ${MAX_FEE_SHARE * 100}% of what can be recovered. Wait for lower fees.`,
    );
  }

  // --- Step 1: Rebuild the exit script and get its control block ---

  const exitScript = createExitScript(userXOnly, vault.timelockBlocks);

  const redeemExit = {
    output: exitScript,
    redeemVersion: 0xc0,
  };

  // p2tr with redeem to get the control block for the exit leaf
  const paymentWithRedeem = bitcoin.payments.p2tr({
    internalPubkey: vault.internalXOnly,
    scriptTree: vault.scriptTree as any,
    redeem: redeemExit,
    network: NETWORK,
  });

  const controlBlock =
    paymentWithRedeem.witness![paymentWithRedeem.witness!.length - 1];

  const tapLeafScriptExit = {
    leafVersion: redeemExit.redeemVersion,
    script: redeemExit.output,
    controlBlock,
  };

  // --- Step 2: Create the PSBT ---

  const psbt = new bitcoin.Psbt({ network: NETWORK });

  // Transaction version must be >= 2 for CSV (OP_CHECKSEQUENCEVERIFY)
  psbt.setVersion(2);
  // Lock one block behind the tip, so a node that is a block behind still
  // accepts it.
  psbt.setLocktime(Math.max(0, (await getTipHeight()) - 1));

  // Use the vault's output script (no redeem — just the overall Taproot output)
  const vaultPayment = bitcoin.payments.p2tr({
    internalPubkey: vault.internalXOnly,
    scriptTree: vault.scriptTree as any,
    network: NETWORK,
  });

  // Sweep the selected outputs
  let totalInput = 0;
  for (const utxo of utxos) {
    psbt.addInput({
      hash: utxo.txid,
      index: utxo.vout,
      witnessUtxo: {
        script: vaultPayment.output!,
        value: utxo.value,
      },
      tapInternalKey: vault.internalXOnly,
      tapLeafScript: [tapLeafScriptExit as any],
      // nSequence must be >= timelockBlocks for CSV to pass
      sequence: vault.timelockBlocks,
    });
    totalInput += utxo.value;
  }

  // --- Step 3: Estimate fee ---

  const vsize = estimateExitTxVsize(utxos.length, false); // no change, sweeping all
  const rateFee = vsize * feeRate;
  const fee = Math.max(rateFee, 250); // minimum 250 sats

  // Cap the rate-driven fee only, so the 250-sat floor never blocks a small vault.
  if (rateFee > totalInput * MAX_FEE_SHARE) {
    throw new Error(
      `Fee of ${rateFee} sats (${feeRate} sat/vB) is more than ${MAX_FEE_SHARE * 100}% of the vault. Wait for lower fees.`,
    );
  }

  const amountToSend = totalInput - fee;

  if (amountToSend <= 546) {
    throw new Error(
      `Amount after fee (${amountToSend} sats) is below dust limit. Need more BTC in vault.`,
    );
  }

  // --- Step 4: Add output ---

  psbt.addOutput({
    address: destinationAddress,
    value: amountToSend,
  });

  return {
    psbtHex: psbt.toHex(),
    fee,
    amountSent: amountToSend,
    inputs: utxos.map((u) => ({ txid: u.txid, vout: u.vout, value: u.value })),
    outputScriptHex: bitcoin.address.toOutputScript(destinationAddress, NETWORK).toString("hex"),
    uneconomic,
    remaining,
  };
}

export async function finalizeAndBroadcastExitPsbt(
  signedPsbtHex: string,
  built: ExitTransactionBuildResult,
): Promise<ExitTransactionResult> {
  const { fee, amountSent } = built;
  const psbt = bitcoin.Psbt.fromHex(signedPsbtHex, { network: NETWORK });

  const needsFinalize = psbt.data.inputs.some(
    (input) => !input.finalScriptWitness && !input.finalScriptSig,
  );

  if (needsFinalize) {
    psbt.finalizeAllInputs();
  }

  const tx = psbt.extractTransaction(true);

  // extractTransaction(true) skips the fee check: require the built inputs, output script and amount exactly.
  const outpoint = (txid: string, vout: number) => `${txid}:${vout}`;
  const builtInputs = new Map(built.inputs.map((i) => [outpoint(i.txid, i.vout), i.value]));
  const signedInputs = tx.ins.map((i) =>
    outpoint(Buffer.from(i.hash).reverse().toString("hex"), i.index),
  );
  const sameInputs =
    signedInputs.length === builtInputs.size &&
    new Set(signedInputs).size === signedInputs.length &&
    signedInputs.every((o) => builtInputs.has(o));
  const sameOutput =
    tx.outs.length === 1 &&
    Number(tx.outs[0].value) === amountSent &&
    Buffer.from(tx.outs[0].script).toString("hex") === built.outputScriptHex;
  const inputTotal = built.inputs.reduce((sum, i) => sum + i.value, 0);
  if (!sameInputs || !sameOutput || inputTotal - amountSent !== fee) {
    throw new Error(
      "Signed transaction does not match the one built (inputs, destination, amount or fee changed). Not broadcasting.",
    );
  }

  const rawTxHex = tx.toHex();
  const txid = await pushTx(rawTxHex);

  return {
    txid,
    txHex: rawTxHex,
    fee,
    amountSent,
    uneconomic: built.uneconomic,
    remaining: built.remaining,
    spent: signedInputs,
  };
}
