// The keyword trigger's match chips: every mode the matcher knows, read back
// from the stored match_type, and "Detect words" / "AI intent" switching.
import { describe, expect, it } from "vitest";

import { keywordTriggerMatches } from "@/lib/flows/triggers";
import { keywordMatchMode, setKeywordMatchMode } from "./trigger-fields";
import { KEYWORD_MATCH_MODES } from "./triggers/match-mode-chips";

describe("keyword match chips", () => {
  it("offers the matcher's word modes and reads unknown values as contains, as the matcher does", () => {
    expect(KEYWORD_MATCH_MODES).toEqual(["exact", "contains", "word", "starts_with", "not_contains", "regex"]);
    for (const mode of KEYWORD_MATCH_MODES) expect(keywordMatchMode(mode)).toBe(mode);
    expect(keywordMatchMode(undefined)).toBe("contains");
    expect(keywordMatchMode("intent")).toBe("contains");
  });

  it("the ignores-case note is true: word matching ignores case unless Match case is on", async () => {
    expect(await keywordTriggerMatches("PRICE please", { match_type: "contains", keywords: ["price"] })).toBe(true);
    expect(await keywordTriggerMatches("PRICE please", { match_type: "contains", keywords: ["price"], case_sensitive: true })).toBe(false);
  });

  it("switching to AI intent keeps the keywords and back restores word matching", () => {
    const meaning = setKeywordMatchMode({ match_type: "word", keywords: ["price"] }, true);
    expect(meaning).toMatchObject({ match_type: "intent", intent: "", keywords: ["price"] });
    const words = setKeywordMatchMode(meaning, false);
    expect(words).toEqual({ match_type: "contains", keywords: ["price"] });
  });
});
