import { writeFileSync } from "node:fs";

// Pass the marked and clean readiness probes before injecting a scan fault.
export const passReadiness = `
  if (id === 1) {
    const marked = Buffer.concat([clean, Buffer.alloc(8)]);
    marked.writeUInt32BE(1, 8);
    marked.writeUInt32BE(8, 12);
    marked.writeUInt32BE(length - 1, 16);
    await Bun.write(Bun.stdout, marked);
    continue;
  }
  if (id === 2) {
    await Bun.write(Bun.stdout, clean);
    continue;
  }
`;

// The client sends only one request at a time. Consume each body before
// sending a scripted response, even for a frame larger than the pipe.
export function writeHelper(
  path: string,
  reply: string,
  greeting = "gategoblin/2 betterleaks/2.0.3 re2 lazy\n",
) {
  writeFileSync(
    path,
    `#!${process.execPath}
    await Bun.write(Bun.stdout,${JSON.stringify(greeting)});
    const header = Buffer.alloc(8), count = Buffer.alloc(4);
    let used = 0, last = 0;
    for await (let chunk of Bun.stdin.stream()) {
      if (used < 8) {
        const n = Math.min(8-used,chunk.length);
        header.set(chunk.subarray(0,n),used);
        used += n;
        chunk = chunk.subarray(n);
        if (used < 8) continue;
      }
      const id = header.readUInt32BE(), encoded = header.readUInt32BE(4);
      const length = encoded & 0x7fffffff;
      if (encoded !== length && used < 12) {
        const n = Math.min(12-used,chunk.length);
        count.set(chunk.subarray(0,n),used-8);
        used += n;
        chunk = chunk.subarray(n);
        if (used < 12) continue;
      }
      const table = encoded === length ? 0 : 4 + count.readUInt32BE()*4;
      used += chunk.length;
      if (used < length + 8 + table) continue;
      if (used !== length + 8 + table || id !== ++last) process.exit(1);
      used = 0;
      const clean = Buffer.concat([header,Buffer.alloc(4)]);
      ${reply}
    }
  `,
    { mode: 0o700 },
  );
}
