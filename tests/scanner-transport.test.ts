import { expect, spyOn, test } from "bun:test";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_INPUT_BYTES,
  startHelper,
} from "../src/adapters/scanner/transport.ts";
import { writeHelper } from "./scanner-fixture.ts";

const marker = "GG_SYNTHETIC_SECRET_TOKEN_9876543210";

function fixture(directory: string, reply: string, greeting?: string) {
  const path = join(directory, "helper");
  writeHelper(path, reply, greeting);
  return startHelper(path);
}

test("an incompatible helper cannot return a clean decision", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "scanner-"));
  for (const greeting of [
    "",
    "gategoblin/1 betterleaks/2.0.3 re2 lazy\n",
    "gategoblin/2 betterleaks/2.0.2 re2 lazy\n",
    "gategoblin/2 betterleaks/2.0.3 stdlib lazy\n",
    "gategoblin/2 betterleaks/2.0.3 re2 precompiled\n",
  ]) {
    const helper = fixture(
      root.path,
      "await Bun.write(Bun.stdout,clean);",
      greeting,
    );
    try {
      await rejected(helper.scan(marker), /^Incompatible helper$/);
    } finally {
      await helper.close();
    }
  }
});

function frame(...fields: number[]) {
  const bytes = Buffer.alloc(fields.length * 4);
  fields.forEach((value, i) => bytes.writeUInt32BE(value, i * 4));
  return bytes;
}

test("a rejected batch leaves the helper usable, but a scalar reply cannot verify a batch", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "scanner-"));
  const helper = fixture(
    root.path,
    `
    if (id === 1) clean.writeUInt32BE(0x80000002, 8);
    if (id === 3) clean.writeUInt32BE(length, 4);
    await Bun.write(Bun.stdout, clean);
  `,
  );
  try {
    expect(await helper.scan(["é", "x"])).toMatchObject({
      batch: "rejected",
      prefix: 2,
    });
    expect((await helper.scan("next")).spans).toEqual([]);
    await rejected(helper.scan(["é", "x"]), /^Invalid response header$/);
    await helper.exited;
  } finally {
    await helper.close();
  }
});

test("a zero-prefix rejected batch leaves the helper usable, while an out-of-range prefix retires it", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "scanner-"));
  const helper = fixture(
    root.path,
    `
    if (id === 1) clean.writeUInt32BE(0x80000000, 8);
    if (id === 3) clean.writeUInt32BE(0x80000003, 8);
    await Bun.write(Bun.stdout, clean);
  `,
  );
  try {
    expect(await helper.scan(["é", "x"])).toMatchObject({
      batch: "rejected",
      prefix: 0,
    });
    expect((await helper.scan("next")).spans).toEqual([]);
    await rejected(helper.scan(["é", "x"]), /^Invalid response header$/);
    await helper.exited;
    await rejected(helper.scan("after"), /^Helper closed$/);
  } finally {
    await helper.close();
  }
});

async function rejected(result: Promise<unknown>, message: RegExp) {
  const error: unknown = await result.then(
    () => null,
    (cause: unknown) => cause,
  );
  expect(error instanceof Error && message.test(error.message)).toBeTrue();
}

test("startup failures exclude the binary path", () => {
  for (const path of ["", "relative/helper", "/bad\0path"])
    expect(() => startHelper(path)).toThrow("Invalid helper binary path");
  expect(() => startHelper(`/nonexistent/${marker}`)).toThrow(
    /^Helper startup failed$/,
  );
});

test("the helper runs outside the checkout with no arguments, environment or stderr forwarding", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "scanner-"));
  const helper = fixture(
    root.path,
    `
    if(process.argv.length!==2 || Object.keys(process.env).length || process.cwd()!=="/") process.exit(1);
    process.stderr.write("stderr noise");
    await Bun.write(Bun.stdout,clean);
  `,
  );
  try {
    expect((await helper.scan("")).spans).toEqual([]);
  } finally {
    await helper.close();
  }
});

test("split UTF-8 range frames and concurrent rejection preserve the active request", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "scanner-"));
  const helper = fixture(
    root.path,
    `
    const out = id === 1 ? Buffer.from([${frame(1, 13, 2, 0, 5, 5, 10).join(",")}]) : clean;
    for(let i=0;i<out.length;i+=3) {
      await Bun.write(Bun.stdout,out.subarray(i,i+3));
      await Bun.sleep(1);
    }
  `,
  );
  try {
    const first = helper.scan("café 😀 ok");
    await rejected(helper.scan(marker), /^Helper busy$/);
    expect(await first).toEqual({
      bytes: Buffer.from("café 😀 ok"),
      spans: [
        [0, 5],
        [5, 10],
      ],
    });
    expect((await helper.scan("second")).spans).toEqual([]);
  } finally {
    await helper.close();
  }
});

test("oversized or malformed input leaves the healthy helper available", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "scanner-"));
  const helper = fixture(root.path, "await Bun.write(Bun.stdout,clean);");
  try {
    const exact = "x".repeat(MAX_INPUT_BYTES);
    for (const large of [marker + exact, "€".repeat(3 * 1024 * 1024)])
      await rejected(helper.scan(large), /^Input exceeds maximum size$/);
    for (const bad of [`${marker}\ud800`, `\udc00${marker}`, `\ud800a`])
      await rejected(helper.scan(bad), /^Invalid UTF-16 input$/);
    expect((await helper.scan(exact)).spans).toEqual([]);
    expect((await helper.scan("still healthy")).spans).toEqual([]);
  } finally {
    await helper.close();
  }
});

const size = Buffer.byteLength(`café ${marker}`);
for (const [name, reply] of [
  ["empty", frame()],
  ["short header", frame(1)],
  ["wrong ID", frame(2, size, 0)],
  ["zero ID", frame(0, size, 0)],
  ["wrong length", frame(1, size + 1, 0)],
  ["too many spans", frame(1, size, 65537)],
  ["short body", frame(1, size, 1, 0)],
  ["extra data", frame(1, size, 0, 1)],
  ["empty span", frame(1, size, 1, 2, 2)],
  ["inverted", frame(1, size, 1, 2, 1)],
  ["outside", frame(1, size, 1, 0, size + 1)],
  ["unordered", frame(1, size, 2, 5, 6, 0, 2)],
  ["overlap", frame(1, size, 2, 0, 6, 5, 7)],
  ["split start", frame(1, size, 1, 4, 5)],
  ["split end", frame(1, size, 1, 0, 4)],
] as const) {
  test(`invalid reply retires helper: ${name}`, async () => {
    using root = mkdtempDisposableSync(join(tmpdir(), "scanner-"));
    const truncated = name === "empty" || name.startsWith("short");
    const helper = fixture(
      root.path,
      `
      await Bun.write(Bun.stdout, Buffer.from([${reply.join(",")} ]));
      ${truncated ? "process.exit(0);" : "await Bun.sleep(30000);"}
    `,
    );
    try {
      await rejected(
        helper.scan(`café ${marker}`),
        truncated
          ? /^(Truncated response|Helper exited)$/
          : /^(Invalid response (header|spans)|Excess response data)$/,
      );
      await helper.exited;
      await rejected(helper.scan("next"), /^Helper closed$/);
    } finally {
      await helper.close();
    }
  });
}

test("extra output before flush invalidates an already parsed reply", async () => {
  const flush = Promise.withResolvers<number>();
  const exit = Promise.withResolvers<number>();
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        Buffer.from("gategoblin/2 betterleaks/2.0.3 re2 lazy\n"),
      );
      controller.enqueue(frame(1, 2, 0));
      controller.enqueue(frame(1));
    },
  });
  // Control the pipe ordering independently of OS buffering and scheduling.
  const child = {
    stdin: {
      write: (bytes: Uint8Array) => bytes.length,
      flush: () => flush.promise,
      end: () => 0,
    },
    stdout,
    exited: exit.promise,
    kill: () => exit.resolve(1),
  } as Bun.Subprocess<"pipe", "pipe", "ignore">;
  let helper;
  {
    using spawn = spyOn(Bun, "spawn");
    spawn.mockReturnValueOnce(child);
    helper = startHelper("/synthetic");
  }
  try {
    const pending = rejected(helper.scan("ok"), /^Helper closed$/);
    await helper.exited;
    flush.resolve(0);
    await pending;
  } finally {
    await helper.close();
  }
});

test("unsolicited idle output retires the helper", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "scanner-"));
  const helper = fixture(
    root.path,
    `
    await Bun.write(Bun.stdout,clean);
    await Bun.sleep(25);
    await Bun.write(Bun.stdout,clean);
  `,
  );
  try {
    expect((await helper.scan("ok")).spans).toEqual([]);
    await helper.exited;
    await rejected(helper.scan("next"), /^Helper closed$/);
  } finally {
    await helper.close();
  }
});

test("close interrupts pending reads and writes and is idempotent", async () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "scanner-"));
  const hung = join(root.path, "hung");
  writeFileSync(hung, `#!${process.execPath}\nawait Bun.sleep(60000);`, {
    mode: 0o700,
  });
  for (const input of [marker, "x".repeat(MAX_INPUT_BYTES)]) {
    const helper = startHelper(hung);
    const pending = rejected(helper.scan(input), /^Helper closed$/);
    await Bun.sleep(10);
    const start = performance.now();
    await Promise.all([helper.close(), helper.close(), helper.exited]);
    expect(performance.now() - start).toBeLessThan(1000);
    await pending;
  }
});
