// Liest eine HUT-Aufstellung (Screenshot oder Foto) mit Gemini aus.
// Der API-Schluessel liegt als Secret GEMINI_API_KEY im Projekt und erreicht nie den Browser.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// Erstes verfuegbares Modell gewinnt; ein abgeschaltetes Modell wird uebersprungen.
const MODELS = (Deno.env.get("GEMINI_MODEL") ?? "gemini-3.5-flash-lite,gemini-3.5-flash,gemini-flash-lite-latest,gemini-flash-latest,gemini-3.8-flash")
  .split(",").map((m) => m.trim()).filter(Boolean);
const ALLOWED = ["https://ghchris97.github.io", "http://localhost:8765", "http://127.0.0.1:8765"];
const MAX_BYTES = 6_000_000;
const PER_MODEL_MS = 40_000;  // Supabase beendet eine Funktion nach 150 s, deshalb jedes Modell begrenzen
const TOTAL_MS = 135_000;

const PROMPT = `Das Bild zeigt eine Aufstellung aus "Hockey Ultimate Team" (EA SPORTS NHL), als Screenshot oder als Foto vom Fernseher.
Lies JEDE sichtbare Karte aus (Spieler UND Trainer). Pro Karte:
- kind: "coach" bei einer Trainerkarte (Schriftzug "COACH", Anzug statt Trikot, keine OVR-Zahl oben links), sonst "player"
- name: Vor- und Nachname genau wie auf der Karte, in Grossbuchstaben (z. B. "TYLER BERTUZZI")
- ovr: die grosse Zahl oben links auf der Karte
- pos: die Position auf der Karte oder darueber (LW, C, RW, LD, RD, G; deutsche Kuerzel umrechnen: LA=LW, RA=RW, LV=LD, RV=RD, Torhueter=G)
- line: die Reihe, falls erkennbar (z. B. "Angriff 1", "Verteidigung 2", "Goalies"), sonst leer
Bei Trainerkarten: name = Name des Trainers, ovr = 0, pos leer. Die Zahl unten rechts (z. B. 27) ist das Spieljahr, NICHT die OVR.
Lass nichts weg und erfinde nichts. Ist ein Name nur teilweise lesbar, gib den lesbaren Teil zurueck.`;

const SCHEMA = {
  type: "OBJECT",
  properties: {
    cards: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: { kind: { type: "STRING", enum: ["player", "coach"] }, name: { type: "STRING" }, ovr: { type: "INTEGER" }, pos: { type: "STRING" }, line: { type: "STRING" } },
        required: ["name", "ovr"],
      },
    },
  },
  required: ["cards"],
};

function cors(origin: string | null) {
  const ok = origin && ALLOWED.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin! : ALLOWED[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-client-info",
    "Vary": "Origin",
  };
}
function json(body: unknown, status: number, h: Record<string, string>) {
  return new Response(JSON.stringify(body), { status, headers: { ...h, "Content-Type": "application/json" } });
}

Deno.serve(async (req) => {
  const origin = req.headers.get("origin");
  const h = cors(origin);
  if (req.method === "OPTIONS") return new Response("ok", { headers: h });
  if (req.method !== "POST") return json({ error: "Nur POST" }, 405, h);
  if (!origin || !ALLOWED.includes(origin)) return json({ error: "Nicht erlaubt" }, 403, h);

  const key = Deno.env.get("GEMINI_API_KEY");
  if (!key) return json({ error: "Der Gemini-Schlüssel fehlt im Server." }, 500, h);

  let body: { image?: string; mime?: string };
  try { body = await req.json(); } catch { return json({ error: "Ungültige Anfrage" }, 400, h); }
  const image = String(body.image ?? "");
  const mime = /^image\/(jpeg|png|webp)$/.test(String(body.mime)) ? String(body.mime) : "image/jpeg";
  if (!image || image.length > MAX_BYTES) return json({ error: "Bild fehlt oder ist zu groß." }, 400, h);

  let res: Response | null = null, out: any = null, model = "";
  const tried: string[] = [];
  const started = Date.now();
  // Zwei Durchgaenge: sind alle Modelle gerade ueberlastet, kurz warten und noch einmal versuchen
  const queue = [...MODELS, "__wait__", ...MODELS];
  for (const m of queue) {
    if (m === "__wait__") {
      if (res && res.ok) break;
      await new Promise((r) => setTimeout(r, 4_000));
      continue;
    }
    const left = TOTAL_MS - (Date.now() - started);
    if (left < 8_000) break;
    model = m;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), Math.min(PER_MODEL_MS, left));
    try {
    res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ inline_data: { mime_type: mime, data: image } }, { text: PROMPT }] }],
        generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: SCHEMA },
      }),
      signal: ctrl.signal,
    });
    out = await res.json().catch(() => null);
    } catch {
      clearTimeout(timer);
      tried.push(`${m}:timeout`); res = null; out = null;
      continue;
    }
    clearTimeout(timer);
    const msg = String(out?.error?.message ?? "");
    tried.push(`${m}:${res.status}`);
    // abgeschaltet, ueberlastet oder Kontingent dieses Modells leer: naechstes Modell probieren
    const skip = res.status === 404 || res.status === 503 || res.status === 429 ||
      /no longer available|not found|not supported|high demand|overloaded|unavailable|quota/i.test(msg);
    if (!skip) break;
  }
  if (!res || !res.ok) {
    console.log(JSON.stringify({ tried, failed: true }));
    if (!res) return json({ error: "Gemini hat zu lange gebraucht. Versuch es in ein paar Minuten noch einmal." }, 504, h);
    const msg = out?.error?.message ?? `HTTP ${res?.status}`;
    const busy = res?.status === 429;
    const overloaded = /high demand|overloaded|unavailable/i.test(String(msg)) || res?.status === 503 || tried.some((t) => /:503$/.test(t));
    return json({ error: busy ? "Das kostenlose Gemini-Kontingent ist gerade ausgeschöpft. Versuch es später noch einmal."
      : overloaded ? "Gemini ist gerade überlastet (bei Google, nicht bei dir). Versuch es in ein paar Minuten noch einmal."
      : "Gemini-Fehler: " + msg, retry: busy || overloaded }, busy ? 429 : 502, h);
  }
  const text = out?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text ?? "").join("") ?? "";
  try {
    const parsed = JSON.parse(text);
    const cards = Array.isArray(parsed?.cards) ? parsed.cards : [];
    // Protokoll zur Fehlersuche: welches Modell, wie viele Karten, welche Namen (keine Bilddaten)
    console.log(JSON.stringify({ tried, model, n: cards.length, imgKB: Math.round(image.length * 0.75 / 1024),
      names: cards.map((c: { name?: string; ovr?: number }) => `${c.name} ${c.ovr}`) }));
    return json({ cards, model }, 200, h);
  } catch {
    return json({ error: "Gemini hat keine lesbare Liste geliefert." }, 502, h);
  }
});
