import assert from "node:assert/strict";
import test from "node:test";
import { Account, BASE_FEE, Contract, Keypair, Networks, TransactionBuilder, nativeToScVal } from "@stellar/stellar-sdk/base";
import { maxFee, signCall } from "../client/wallet.js";

const CONTRACT = "CABMCMJTBHMV2P2YDFI6NVR3XGQJSKVRNHBM6EV33KHJZEPRD4QAUNIK";
const SAC = "CA7MVFHFIOGYTMVVJCALDMMEEYWL6XXG53WMJCKUKFGXQT6OTCINSZDO";
const ORDER = "ab".repeat(32);
const kp = Keypair.random();

function payTx({ source = kp.publicKey(), price = 1_000_000_000n, method = "pay", contract = CONTRACT } = {}) {
  return new TransactionBuilder(new Account(source, "1"), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contract).call(method,
      nativeToScVal(Buffer.from(ORDER, "hex"), { type: "bytes" }),
      nativeToScVal(price, { type: "i128" }),
      nativeToScVal(SAC, { type: "address" }),
      nativeToScVal(2000n, { type: "u64" })))
    .setTimeout(300)
    .build()
    .toXDR();
}

const shown = { contract: CONTRACT, method: "pay", args: [ORDER, "1000000000", SAC, "2000"] };

test("signs a transaction that matches what was shown", () => {
  const signed = TransactionBuilder.fromXDR(signCall(kp, payTx(), Networks.TESTNET, shown), Networks.TESTNET);
  assert.equal(signed.signatures.length, 1);
  assert.equal(maxFee(payTx(), Networks.TESTNET), BASE_FEE);
});

test("refuses a different price", () => {
  assert.throws(() => signCall(kp, payTx({ price: 2_000_000_000n }), Networks.TESTNET, shown), /arguments/);
});

test("refuses a different method or contract", () => {
  assert.throws(() => signCall(kp, payTx({ method: "flag" }), Networks.TESTNET, shown), /method/);
  assert.throws(() => signCall(kp, payTx({ contract: SAC }), Networks.TESTNET, shown), /contract/);
});

test("refuses a transaction sourced from another account", () => {
  assert.throws(() => signCall(kp, payTx({ source: Keypair.random().publicKey() }), Networks.TESTNET, shown), /source/);
});
