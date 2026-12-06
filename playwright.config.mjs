import { defineConfig } from "@playwright/test";

const port = 8790;
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "./test/e2e",
  workers: 1,
  use: {
    baseURL,
    actionTimeout: 8000,
    browserName: "chromium",
    launchOptions: {
      args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
    },
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  webServer: {
    command: `npm run dev -- --ip 127.0.0.1 --port ${port} --inspector-port 0 --env-file test/e2e/worker.vars --persist-to .wrangler/e2e`,
    env: { WRANGLER_LOG_PATH: ".wrangler/e2e.log", WRANGLER_SEND_METRICS: "false" },
    url: baseURL,
    timeout: 60_000,
  },
});
