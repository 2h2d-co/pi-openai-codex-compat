import test from "node:test";
import { verifyPackagedCli, verifyPackagedStartupPrompt } from "./support/codex-cli-harness.ts";

for (const modelId of ["gpt-6.2-sol", "gpt-6.2-astra"]) {
  for (const lite of [false, true]) {
    test(
      `live packaged Pi CLI ${modelId} transcript lifecycle (Lite=${String(lite)})`,
      {
        skip: process.env["PI_CODEX_LIVE_TEST"] !== "1",
        timeout: 240_000,
      },
      async (t) => verifyPackagedCli(t, { live: true, lite, modelId }),
    );
  }
}

for (const replay of ["function", "foreign", "model"] as const) {
  for (const lite of [false, true]) {
    test(
      `live packaged Pi CLI resumes ${replay} grammar history (Lite=${String(lite)})`,
      { skip: process.env["PI_CODEX_LIVE_TEST"] !== "1", timeout: 120_000 },
      async (t) => verifyPackagedCli(t, { live: true, lite, modelId: "gpt-6.2-sol", replay }),
    );
  }
}

test(
  "live packaged Pi CLI holds a prompt sent during session start until the package is set up",
  { skip: process.env["PI_CODEX_LIVE_TEST"] !== "1", timeout: 120_000 },
  async (t) => verifyPackagedStartupPrompt(t, { live: true, modelId: "gpt-6.2-sol" }),
);

// The same models through the OpenAI API with an API key. Responses Lite is a Codex envelope.
for (const modelId of ["gpt-6.2-sol", "gpt-6.2-astra"]) {
  test(
    `live packaged Pi CLI openai/${modelId} transcript lifecycle through the OpenAI API`,
    { skip: process.env["PI_PLATFORM_LIVE_TEST"] !== "1", timeout: 240_000 },
    async (t) => verifyPackagedCli(t, { live: true, lite: false, modelId, provider: "openai" }),
  );
}
