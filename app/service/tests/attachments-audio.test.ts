import { describe, expect, it } from "vitest";
import { audioSeconds } from "../src/attachments/audio.ts";
import { sniff } from "../src/attachments/sniff.ts";
import { memo, wave } from "./helpers/audio.ts";

describe("the duration that admits a clip", () => {
  it("reads the sample count of a wave and rejects a short data chunk or a false byte rate", () => {
    const b = wave(60, 16000);
    expect(audioSeconds("audio/wav", b)).toBe(60);
    expect(audioSeconds("audio/wav", b.subarray(0, -1))).toBeNull();
    b.writeUInt32LE(128000, 28);
    expect(audioSeconds("audio/wav", b)).toBeNull();
  });

  it("normalises the sniffed M4A brand and reads either version of the sound track clock after the media", async () => {
    for (const version of [0, 1]) {
      const b = memo(37, version, ["vide", "soun"]);
      expect((await sniff(b.subarray(0, 4096))).mime).toBe("audio/mp4");
      expect(audioSeconds("audio/mp4", b)).toBe(37);
      expect(audioSeconds("audio/mp4", b.subarray(0, -1))).toBeNull();
    }
  });

  it("neither a movie clock nor a clock from another track can time the recording", () => {
    expect(audioSeconds("audio/mp4", memo(37, 0, []))).toBeNull();
    expect(audioSeconds("audio/mp4", memo(37, 0, ["vide"]))).toBeNull();
    for (const offset of [12, 16]) {
      const b = memo(37, 0, ["vide", "soun"]);
      b.writeUInt32BE(0, b.lastIndexOf("mdhd") + 4 + offset);
      expect(audioSeconds("audio/mp4", b)).toBeNull();
    }
    const missing = memo(37, 0, ["soun", "vide"]);
    missing.write("free", missing.indexOf("mdhd"));
    expect(audioSeconds("audio/mp4", missing)).toBeNull();
  });

  it("uses the frame count of Xing and VBRI and checks a constant bitrate through the last frame", () => {
    const frame = Buffer.alloc(417);
    frame.writeUInt32BE(0xfffb9000);
    const b = Buffer.concat(Array<Buffer>(20).fill(frame));
    const duration = 20 * 1152 / 44100;
    expect(audioSeconds("audio/mpeg", b)).toBeCloseTo(duration);
    b[417 * 14 + 2] = 0x80;
    expect(audioSeconds("audio/mpeg", b)).toBeNull();
    b.write("Xing", 36);
    b.writeUInt32BE(1, 40);
    b.writeUInt32BE(20, 44);
    expect(audioSeconds("audio/mpeg", b)).toBeCloseTo(duration);
    b.write("VBRI", 36);
    b.writeUInt32BE(20, 50);
    expect(audioSeconds("audio/mpeg", b)).toBeCloseTo(duration);
  });

  it("a declared frame count cannot describe hours of sound inside one MP3 frame", () => {
    const b = Buffer.alloc(417);
    b.writeUInt32BE(0xfffb9000);
    b.write("Xing", 36);
    b.writeUInt32BE(1, 40);
    b.writeUInt32BE(10_000_000, 44);
    expect(audioSeconds("audio/mpeg", b)).toBeNull();
  });

  it("checks the last frame even past a hundred thousand frames of a low bitrate recording", () => {
    const frame = Buffer.alloc(104);
    frame.writeUInt32BE(0xfffb1000);
    const count = 100_001;
    const b = Buffer.alloc(count * frame.length, frame);
    expect(audioSeconds("audio/mpeg", b)).toBeCloseTo(count * 1152 / 44100);
    b[b.length - frame.length + 2] = 0x20;
    expect(audioSeconds("audio/mpeg", b)).toBeNull();
  });

  it("takes the last granule on the same Ogg stream with the codec clock and Opus pre-skip", () => {
    const page = (flags: number) => {
      const b = Buffer.alloc(48);
      b.write("OggS");
      b[5] = flags;
      b[26] = 1;
      b[27] = 20;
      return b;
    };
    const first = page(2);
    const last = page(4);
    first.write("OpusHead", 28);
    first.writeUInt16LE(312, 38);
    last.writeBigUInt64LE(48312n, 6);
    expect(audioSeconds("audio/ogg", Buffer.concat([first, last]))).toBe(1);
    first.write("\x01vorbis", 28);
    first.writeUInt32LE(24156, 40);
    expect(audioSeconds("audio/ogg", Buffer.concat([first, last]))).toBe(2);
    last[14] = 1;
    expect(audioSeconds("audio/ogg", Buffer.concat([first, last]))).toBeNull();
  });

  it("gives up on truncated headers, invalid sizes and unknown formats", () => {
    for (const mime of ["audio/wav", "audio/mp4", "audio/mpeg", "audio/ogg", "video/webm"]) {
      for (const b of [Buffer.alloc(0), Buffer.alloc(32), Buffer.alloc(80, 255)]) expect(audioSeconds(mime, b)).toBeNull();
    }
  });
});
