// A server-style entry that pulls in sharp, the way a Nitro/TanStack Start
// server bundle would. This is the file nf3 is asked to trace.
import sharp from "sharp";

export function blankPng() {
  return sharp({
    create: { width: 1, height: 1, channels: 3, background: "#fff" },
  })
    .png()
    .toBuffer();
}
