export const pushEn = {
  "decisionNeeded.bodyFallback": "An agent is waiting for your decision.",
  "decisionNeeded.title": "{brand} — Decision needed",
  "runFailed.bodyFallback": "An agent run encountered an error.",
  "runFailed.title": "{brand} — Run failed",
  "test.body": "Background alerts are connected. Tap to return to {brand}.",
  "test.title": "{brand} — Push notifications active",
} as const satisfies Record<string, string>;
