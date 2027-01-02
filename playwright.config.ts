import { defineConfig, devices } from "@playwright/test";

// End-to-end tests for the stream features. They expect a running stack (frontend + backend +
// media server); by default the docker compose dev stack, whose frontend is on http://localhost:5173.
// Override with E2E_BASE_URL.
export default defineConfig({
    testDir: "./tests/e2e",
    testMatch: "**/*.spec.ts",
    // Each test spawns its users in its own room, so tests can run in parallel (except the
    // backend-restart project, see below).
    fullyParallel: true,
    workers: process.env.E2E_WORKERS ? Number(process.env.E2E_WORKERS) : 3,
    timeout: 120_000,
    expect: { timeout: 20_000 },
    // One retry by default: with Janus in Docker Desktop, the publisher's ICE connection occasionally
    // stays in "checking" (and the stream never becomes ready). Retried tests are reported as "flaky".
    // Use E2E_RETRIES=0 to see every failure.
    retries: process.env.E2E_RETRIES ? Number(process.env.E2E_RETRIES) : 1,
    reporter: [["list"], ["html", { open: "never" }]],
    use: {
        baseURL: process.env.E2E_BASE_URL ?? "http://localhost:5173",
        permissions: ["camera", "microphone"],
        trace: "retain-on-failure",
        screenshot: "only-on-failure",
        launchOptions: {
            args: [
                "--use-fake-device-for-media-stream",
                "--use-fake-ui-for-media-stream",
                "--autoplay-policy=no-user-gesture-required",
            ],
        },
    },
    projects: [
        {
            name: "chromium",
            testIgnore: "**/backend-restart.spec.ts",
            use: { ...devices["Desktop Chrome"] },
        },
        {
            // These tests restart the backend container, which would disturb any other test running
            // at the same time. Depending on the "chromium" project makes them start only after all the
            // other tests have finished (and get skipped if any of those failed), and fullyParallel: false
            // runs the tests of the single spec file one after the other in a single worker.
            // Run only these with: yarn test:e2e:restart
            name: "backend-restart",
            testMatch: "**/backend-restart.spec.ts",
            dependencies: ["chromium"],
            fullyParallel: false,
            retries: 0,
            use: { ...devices["Desktop Chrome"] },
        },
    ],
});
