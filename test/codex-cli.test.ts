import test from "node:test";
import { verifyPackagedCli, verifyPackagedStartupPrompt } from "./support/codex-cli-harness.ts";

for (const modelId of ["gpt-5.6-luna", "gpt-6-sol", "gpt-6-luna", "gpt-6.2-sol"]) {
  for (const lite of [false, true]) {
    test(
      `packaged Pi CLI ${modelId} transcript lifecycle (Lite=${String(lite)})`,
      {
        timeout: 120_000,
      },
      async (t) => verifyPackagedCli(t, { live: false, lite, modelId }),
    );
  }
}

for (const replay of ["function", "foreign", "model"] as const) {
  for (const lite of [false, true]) {
    test(
      `packaged Pi CLI resumes ${replay} grammar history (Lite=${String(lite)})`,
      { timeout: 120_000 },
      async (t) => verifyPackagedCli(t, { live: false, lite, modelId: "gpt-5.6-luna", replay }),
    );
  }
}

test(
  "packaged Pi CLI holds a prompt sent during session start until the package is set up",
  {
    timeout: 120_000,
  },
  async (t) => verifyPackagedStartupPrompt(t, { live: false, modelId: "gpt-6.2-sol" }),
);

test(
  "packaged Pi CLI openai gpt-6.2-sol transcript lifecycle through the OpenAI API route",
  { timeout: 120_000 },
  async (t) =>
    verifyPackagedCli(t, { live: false, lite: false, modelId: "gpt-6.2-sol", provider: "openai" }),
);
