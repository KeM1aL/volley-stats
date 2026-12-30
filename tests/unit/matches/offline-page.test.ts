import fs from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveCachedUser } from "@/lib/auth/user-cache";
import { LAST_LIVE_MATCH_KEY, saveLastLiveMatch } from "@/lib/matches/last-live-match";
import type { User } from "@/lib/types";
import { memoryStorage } from "../helpers/storage";

const HTML = fs.readFileSync(fileURLToPath(new URL("../../../public/offline.html", import.meta.url)), "utf8");
const SCRIPT = /<script>([\s\S]*)<\/script>/.exec(HTML)![1];
const LIVE_URL = "/matches/live?id=20000000-0000-4000-8000-000000000001&team=30000000-0000-4000-8000-000000000001";

const LABELS = {
  en: { resume: "Back to the live match", back: "Go back" },
  fr: { resume: "Retour au match en direct", back: "Retour" },
  es: { resume: "Volver al partido en directo", back: "Volver" },
  it: { resume: "Torna alla partita in diretta", back: "Indietro" },
  pt: { resume: "Voltar ao jogo ao vivo", back: "Voltar" },
};

/** Opens public/offline.html on a device whose storage the app left as it is now. */
function openOfflinePage(locale: string) {
  localStorage.setItem("volleystats:locale", locale);
  const elements = new Map<string, { textContent: string; click: () => void; addEventListener: Function }>();
  const element = (id: string) => {
    if (!elements.has(id)) {
      const created = {
        textContent: "",
        click: () => {},
        addEventListener: (_type: string, listener: () => void) => (created.click = listener),
      };
      elements.set(id, created);
    }
    return elements.get(id)!;
  };
  const location = { href: "/teams", reload: vi.fn() };
  const history = { back: vi.fn() };
  vm.runInNewContext(SCRIPT, {
    document: { documentElement: {}, getElementById: element },
    navigator: { language: "en" },
    window: { addEventListener: vi.fn() },
    localStorage,
    location,
    history,
  });
  return { button: element("back"), location, history };
}

function stubDevice({ signedIn, record }: { signedIn?: string; record?: { userId: string; url: string } }) {
  vi.stubGlobal("localStorage", memoryStorage());
  if (signedIn) saveCachedUser({ id: signedIn } as User);
  if (record) saveLastLiveMatch(record.userId, record.url);
}

describe("public/offline.html", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(Object.entries(LABELS))("offers the live match to the person who left it (%s)", (locale, labels) => {
    stubDevice({ signedIn: "user-1", record: { userId: "user-1", url: LIVE_URL } });
    const page = openOfflinePage(locale);
    expect(page.button.textContent).toBe(labels.resume);
    page.button.click();
    expect(page.location.href).toBe(LIVE_URL);
    expect(page.history.back).not.toHaveBeenCalled();
  });

  it.each(Object.entries(LABELS))("goes back when there is no live match to offer (%s)", (locale, labels) => {
    stubDevice({ signedIn: "user-1" });
    const page = openOfflinePage(locale);
    expect(page.button.textContent).toBe(labels.back);
    page.button.click();
    expect(page.history.back).toHaveBeenCalled();
    expect(page.location.href).toBe("/teams");
  });

  it.each([
    ["another account's match", { signedIn: "user-2", record: { userId: "user-1", url: LIVE_URL } }],
    ["a match when nobody is signed in", { record: { userId: "user-1", url: LIVE_URL } }],
    ["an address that is not a live match", { signedIn: "user-1", record: { userId: "user-1", url: "//evil.example" } }],
  ])("does not offer %s", (_name, device) => {
    stubDevice(device);
    expect(openOfflinePage("en").button.textContent).toBe(LABELS.en.back);
  });

  it("does not offer a match from an unreadable record", () => {
    stubDevice({ signedIn: "user-1" });
    localStorage.setItem(LAST_LIVE_MATCH_KEY, "not json");
    expect(openOfflinePage("en").button.textContent).toBe(LABELS.en.back);
  });
});
