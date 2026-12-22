/** The client signs only a sponsored call that it built itself: the helper of the staging scripts. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { applySponsorship, checkedNonce } from "./sponsor.mjs";

const PAYMASTER = "0x2222222222222222222222222222222222222222";
const built = () => ({
  sender: "0x1111111111111111111111111111111111111111",
  nonce: "0x0",
  callData: "0x01",
  callGasLimit: "0x0",
  verificationGasLimit: "0x0",
  preVerificationGas: "0x0",
  maxFeePerGas: "0x2",
  maxPriorityFeePerGas: "0x2",
});

describe("applySponsorship", () => {
  it("copies only the gas, fee and paymaster fields", () => {
    const op = built();
    applySponsorship(op, {
      paymaster: PAYMASTER, paymasterData: "0x02", callGasLimit: "0x3", maxFeePerGas: null,
      sender: "0x9999999999999999999999999999999999999999", nonce: "0x63", callData: "0xbad0",
      factory: PAYMASTER, factoryData: "0x04",
    });
    expect(op).toEqual({ ...built(), paymaster: PAYMASTER, paymasterData: "0x02", callGasLimit: "0x3" });
  });

  it.each([
    null, {}, { paymaster: null }, { paymaster: "0x1234" }, { paymaster: `0x${"zz".repeat(20)}` }, { paymaster: 5 },
    { paymaster: `0x${"0".repeat(40)}` }, { paymaster: `0x${"22".repeat(21)}` }, { paymaster: `junk${PAYMASTER}` },
    { paymaster: PAYMASTER, maxFeePerGas: "1000" }, { paymaster: PAYMASTER, callGasLimit: "0x" },
    { paymaster: PAYMASTER, callGasLimit: `0x${"1".repeat(33)}` }, { paymaster: PAYMASTER, preVerificationGas: 5 },
  ])(
    "refuses %j",
    (sponsor) => {
      expect(() => applySponsorship(built(), sponsor)).toThrow(
        "The relay did not sponsor this write. Nothing was signed.",
      );
    },
  );
});

describe("sponsor numbers", () => {
  it("accepts 32 hex digits", () => {
    const op = built();
    applySponsorship(op, { paymaster: PAYMASTER, maxFeePerGas: `0x${"f".repeat(32)}` });
    expect(op.maxFeePerGas).toBe(`0x${"f".repeat(32)}`);
  });
});

describe("the finished operation", () => {
  const fields = ["callGasLimit", "verificationGasLimit", "preVerificationGas", "maxFeePerGas", "maxPriorityFeePerGas"];
  const refused = "The relay did not sponsor this write. Nothing was signed.";
  const padded = (value) => `0x${value.padStart(64, "0")}`;

  // A value from the gas price or the batch estimate, which the sponsor answer leaves alone.
  it.each(fields)("refuses a bad %s that was set before the sponsor answer", (field) => {
    for (const bad of ["1000", `0x1${"0".repeat(32)}`, null, undefined]) {
      for (const sponsor of [{ paymaster: PAYMASTER }, { paymaster: PAYMASTER, [field]: null }]) {
        expect(() => applySponsorship({ ...built(), [field]: bad }, sponsor)).toThrow(refused);
      }
    }
  });

  it("refuses a padded number above 128 bits and paymasterData that is not whole bytes", () => {
    expect(() => applySponsorship(built(), { paymaster: PAYMASTER, maxFeePerGas: padded(`1${"0".repeat(32)}`) })).toThrow(refused);
    for (const paymasterData of ["0x1", "01", "0xzz", 5]) {
      expect(() => applySponsorship(built(), { paymaster: PAYMASTER, paymasterData })).toThrow(refused);
    }
  });

  it("accepts a zero-padded number and empty paymasterData", () => {
    const op = built();
    applySponsorship(op, { paymaster: PAYMASTER, paymasterData: "0x", maxFeePerGas: padded("3") });
    expect(op.maxFeePerGas).toBe(padded("3"));
  });
});

describe("checkedNonce", () => {
  it("accepts a nonce of key 0 and reads an empty answer as 0", () => {
    expect(checkedNonce(`0x${"0".repeat(63)}5`)).toBe(`0x${"0".repeat(63)}5`);
    expect(checkedNonce(`0x${"f".repeat(16)}`)).toBe(`0x${"f".repeat(16)}`);
    for (const empty of [null, undefined, "", "0x"]) expect(checkedNonce(empty)).toBe("0x0");
  });

  it.each([`0x1${"0".repeat(16)}`, `0x${"0".repeat(65)}`, "0xzz", 5])("refuses %j", (answer) => {
    expect(() => checkedNonce(answer)).toThrow("The account nonce is not usable. Nothing was signed.");
  });
});

describe.each(["delete-onchain.mjs", "pin-onchain.mjs", "retype-setscope-onchain.mjs"])("%s", (script) => {
  it("uses both checks", () => {
    const source = readFileSync(new URL(script, import.meta.url), "utf8");
    expect(source).toContain("applySponsorship(op, sponsor)");
    expect(source).toContain("checkedNonce(");
    expect(source).not.toContain("Object.assign(op,");
  });
});
