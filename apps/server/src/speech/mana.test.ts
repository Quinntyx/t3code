import { expect, it } from "vite-plus/test";
import { manaFrame, manaText } from "./mana.ts";

it("uses only Mana's chosen face and keeps the spoken words when ranking fails", () => {
  const result = { raw: "fix this", emphasis: "FIX this", face: "(♡‿♡)", choices: ["other"] };
  expect(manaText(result, "Plain")).toBe("fix this");
  expect(manaText(result, "Emphasis")).toBe("FIX this");
  expect(manaText(result, "Kaomoji")).toBe("FIX this (♡‿♡)");
  expect(manaText({ ...result, face: "", degraded: true }, "Kaomoji")).toBe("FIX this");
  expect(manaText({ ...result, emphasis: "" }, "Kaomoji")).toBe("");
  expect(() => manaText({ problem: "Too short" }, "Plain")).toThrow("Too short");
});

it("frames only the selected PCM samples with Mana's byte count and sample rate", () => {
  const pool = Float32Array.of(99, 0.25, -0.5, 99);
  const frame = manaFrame([pool.subarray(1, 3), Float32Array.of(1)]);
  expect(frame.length).toBe(20);
  expect(frame.readUInt32LE(0)).toBe(16);
  expect(frame.readUInt32LE(4)).toBe(16000);
  expect([8, 12, 16].map((offset) => frame.readFloatLE(offset))).toEqual([0.25, -0.5, 1]);
  expect(() => manaFrame([new Float32Array(320001)])).toThrow("20 seconds");
});
