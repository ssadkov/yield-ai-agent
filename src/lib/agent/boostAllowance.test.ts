import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBoostAccount } from "./aptosAgent.ts";

test("Boost AI credits are read from the account answer", () => {
  const state = parseBoostAccount({
    data: {
      owner: "0x56ff2fc971deecd286314fe99b8ffd6a5e72e62eacdc46ae9b234c5282985f97",
      eligible: true,
      grainPerDay: 0.1225,
      aiCredits: 206.72,
      aiCreditsPerDay: 12.25,
      aiCreditsNextExpiry: "2027-05-17T00:00:00.000Z",
      byAgent: [],
    },
  });
  assert.ok(state);
  assert.equal(state.boost.aiCredits, 206.72);
  assert.equal(state.boost.aiCreditsPerDay, 12.25);
  assert.equal(state.boost.aiCreditsNextExpiry, "2027-05-17T00:00:00.000Z");
});

test("an API from before credits gives none", () => {
  const state = parseBoostAccount({ data: { owner: "0x1", eligible: true, byAgent: [] } });
  assert.ok(state);
  assert.equal(state.boost.aiCredits, 0);
  assert.equal(state.boost.aiCreditsNextExpiry, null);
});

test("garbage never becomes negative credits", () => {
  const state = parseBoostAccount({ data: { owner: "0x1", aiCredits: -5, aiCreditsPerDay: "abc", byAgent: [] } });
  assert.ok(state);
  assert.equal(state.boost.aiCredits, 0);
  assert.equal(state.boost.aiCreditsPerDay, 0);
});
