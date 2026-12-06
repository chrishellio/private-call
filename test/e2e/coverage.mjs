import { writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export async function collectCoverage(pages, baseURL) {
  const directory = process.env.NODE_V8_COVERAGE;
  if (!directory) return async () => {};

  await Promise.all(pages.map(page => page.coverage.startJSCoverage({ resetOnNavigation: false })));
  return async () => {
    const reports = await Promise.all(pages.map(page => page.coverage.stopJSCoverage()));
    const result = reports.flat().flatMap(({ url, scriptId, functions }) => {
      const script = new URL(url);
      if (script.origin !== baseURL || !/^\/[\w-]+\.mjs$/.test(script.pathname)) return [];
      const source = resolve("public", script.pathname.slice(1));
      return [{ scriptId, url: pathToFileURL(source).href, functions }];
    });
    await writeFile(resolve(directory, `coverage-chromium-${randomUUID()}.json`), JSON.stringify({ result }));
  };
}
