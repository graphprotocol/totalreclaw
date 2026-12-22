/** The client signs only a sponsored call that it built itself: the helper of the staging scripts. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { applySponsorship, checkedNonce } from "./sponsor.mjs";

const PAYMASTER = "0x2222222222222222222222222222222222222222";
const built = () => ({
  sender: "0x1111111111111111111111111111111111111111",
  nonce: "0x0",
  callData: "0x01",
  maxFeePerGas: "0x2",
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
