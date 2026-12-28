import { newMockEvent } from "matchstick-as/assembly/index";
import { Address, BigInt, Bytes, ethereum } from "@graphprotocol/graph-ts";
import { Log } from "../generated/EventfulDataEdgeV2/EventfulDataEdgeV2";
import { handleLog } from "../src/mapping";

// Test-only protobuf writer for the fields the mapping reads.

export const ALICE = "0x00000000000000000000000000000000000000a1";
export const BOB = "0x00000000000000000000000000000000000000b2";

/** A tag as clients write them: 64 lowercase hex characters. */
export function tag(n: i32): string {
  return n.toString(16).padStart(64, "0");
}

export function text(length: i32, ch: string = "a"): string {
  return ch.repeat(length);
}

export class Payload {
  bytes: u8[] = [];

  byte(value: i32): Payload {
    this.bytes.push(<u8>value);
    return this;
  }

  varint(value: u64): Payload {
    while (value > 127) {
      this.byte(<i32>(value & 127) | 128);
      value >>= 7;
    }
    return this.byte(<i32>value);
  }

  str(field: i32, value: string): Payload {
    let encoded = Uint8Array.wrap(String.UTF8.encode(value));
    this.varint(<u64>((field << 3) | 2)).varint(<u64>encoded.length);
    for (let i = 0; i < encoded.length; i++) this.bytes.push(encoded[i]);
    return this;
  }

  decay(value: f64): Payload {
    this.byte((6 << 3) | 1);
    let bits = reinterpret<u64>(value);
    for (let b = 0; b < 8; b++) this.byte(<i32>((bits >> (8 * b)) & 255));
    return this;
  }

  /** Field 14, index_scheme = 1. A record without it does not count. */
  mark(): Payload {
    return this.varint(14 << 3).varint(1);
  }

  hex(): string {
    let out = new Array<string>(this.bytes.length);
    for (let i = 0; i < this.bytes.length; i++) {
      out[i] = (this.bytes[i] < 16 ? "0" : "") + this.bytes[i].toString(16);
    }
    return "0x" + out.join("");
  }
}

/** A live fact with the given id and tags. */
export function fact(id: string, tags: string[]): Payload {
  let p = new Payload().str(1, id).str(4, "cipher").decay(1.0).str(10, "fp").mark();
  for (let i = 0; i < tags.length; i++) p.str(5, tags[i]);
  return p;
}

/** What a forget writes: an empty blob, no tags, decay 0. */
export function tombstone(id: string): Payload {
  return new Payload().str(1, id).str(4, "").decay(0.0).mark();
}

export function send(sender: string, payload: Payload, logIndex: i32 = 0): void {
  let mock = newMockEvent();
  mock.logIndex = BigInt.fromI32(logIndex);
  mock.parameters = [
    new ethereum.EventParam("sender", ethereum.Value.fromAddress(Address.fromString(sender))),
    new ethereum.EventParam("data", ethereum.Value.fromBytes(Bytes.fromHexString(payload.hex()))),
  ];
  handleLog(changetype<Log>(mock));
}
