import { describe, expect, it } from "vitest";
import { isEmptyFolderView, newAutomationFolder } from "./new-in-folder";

const F = "0b9a3c2e-6a51-4d1e-9a51-1f2e3d4c5b6a";

describe("newAutomationFolder", () => {
  const base = { foldersOn: true, folderFilter: F, folderChannel: "whatsapp" as const, channel: "whatsapp" as const };

  it("files a new flow in the picked folder", () => {
    expect(newAutomationFolder(base)).toBe(F);
  });

  it("files nothing for All, No folder, folders off, or another channel", () => {
    expect(newAutomationFolder({ ...base, folderFilter: "all" })).toBeNull();
    expect(newAutomationFolder({ ...base, folderFilter: "none" })).toBeNull();
    expect(newAutomationFolder({ ...base, foldersOn: false })).toBeNull();
    expect(newAutomationFolder({ ...base, channel: "instagram" })).toBeNull();
    expect(newAutomationFolder({ ...base, folderChannel: null })).toBeNull();
  });
});

describe("isEmptyFolderView", () => {
  const base = { folderId: F, query: "", statusFilter: "all", triggerFilter: "all", kindTab: "all" };

  it("is an empty folder when only the folder is picked", () => {
    expect(isEmptyFolderView(base)).toBe(true);
    expect(isEmptyFolderView({ ...base, kindTab: "flow", query: "  " })).toBe(true);
  });

  it("is the filters' empty state when a filter could be hiding rows", () => {
    expect(isEmptyFolderView({ ...base, folderId: null })).toBe(false);
    expect(isEmptyFolderView({ ...base, query: "promo" })).toBe(false);
    expect(isEmptyFolderView({ ...base, statusFilter: "archived" })).toBe(false);
    expect(isEmptyFolderView({ ...base, triggerFilter: "whatsapp:keyword" })).toBe(false);
    expect(isEmptyFolderView({ ...base, kindTab: "rule" })).toBe(false);
  });
});
