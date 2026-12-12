// Use a named OpenAI-compatible model from the integration workspace.
export const integrationModel = process.env.BL_TEST_MODEL?.trim() || "sandbox-openai"
