// A bot only sees tips: Joystick moves the tokens. Nothing on the site pages may suggest the bot handles a payment,
// holds tokens or gives any back.
import { expect, test } from "bun:test";
import { Glob } from "bun";

const FORBIDDEN = /refund|\bowe[sd]?\b|money back|tokens back|give (?:them |it )?back|pay (?:them |you )?back/i;

test("the site pages never talk about giving tokens back", async () => {
  const root = `${import.meta.dir}/../../src/site`;
  let files = 0;
  for await (const file of new Glob("**/*.{astro,ts,css}").scan(root)) {
    files++;
    const text = await Bun.file(`${root}/${file}`).text();
    expect({ file, hit: text.match(FORBIDDEN)?.[0] ?? null }).toEqual({ file, hit: null });
  }
  expect(files).toBeGreaterThan(0);
});
