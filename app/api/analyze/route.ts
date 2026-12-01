import { NextRequest, NextResponse } from "next/server";
import sharp from "sharp";

export const runtime = "nodejs";
export const maxDuration = 60;

const firstPassSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    employees: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          name: { type: "string" },
          description: { type: "string" },
          start: { type: ["string", "null"] },
          end: { type: ["string", "null"] },
          excluded: { type: "boolean" },
          confidence: { type: "number" },
          issue: { type: "string" },
          rowTop: { type: "number" },
          rowBottom: { type: "number" }
        },
        required: ["name", "description", "start", "end", "excluded", "confidence", "issue", "rowTop", "rowBottom"]
      }
    }
  },
  required: ["employees"]
};

const strikeSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    checks: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          rowIndex: { type: "integer" },
          startCrossedOut: { type: "boolean" },
          endCrossedOut: { type: "boolean" },
          confidence: { type: "number" },
          evidence: { type: "string" }
        },
        required: ["rowIndex", "startCrossedOut", "endCrossedOut", "confidence", "evidence"]
      }
    }
  },
  required: ["checks"]
};

const firstPassPrompt = "Jesteś precyzyjnym czytnikiem papierowych grafików pracowniczych. Odczytuj wyłącznie dane widoczne na zdjęciu. Każdy pracownik to osobny wiersz tabeli. Powiąż nazwisko, opis oraz godziny według kolumn i położenia na stronie. Godziny zwracaj jako HH:MM. Dla każdego pracownika podaj rowTop i rowBottom jako współrzędne pionowe w skali 0–1000, mierzone względem CAŁEJ wysokości przesłanego zdjęcia: rowTop to górna granica jego wiersza, rowBottom to dolna granica. Współrzędne mają obejmować cały wiersz, z niewielkim marginesem, ale nie sąsiednie wiersze. ZASADY: UW w kolumnie Opis lub odręcznie w dowolnym miejscu wiersza oznacza urlop i excluded=true. Odręcznie dopisana litera N w wierszu oznacza excluded=true; nie myl jej z literą w nazwisku lub druku. WP i AZG oznaczają, że godziny dopisane długopisem mają pierwszeństwo przed pierwotnymi, także gdy pierwotne nie są skreślone. Przy poprawkach wybieraj godziny zapisane długopisem; jeśli nie da się pewnie odczytać, zwróć null i opisz issue. Wykluczaj także kody kons, kz1, kz2, kz3, Pw lub pwsp w opisie. BARDZO WAŻNE: na tym pierwszym etapie NIE WYKLUCZAJ pracownika z powodu skreślenia godzin, nawet jeśli obie godziny wyglądają na przekreślone. Nie oceniaj tutaj skreśleń — zrobi to osobny drugi etap na powiększonym wycinku wiersza. Nie twórz wierszy z nagłówków ani sum. confidence to ocena 0-100.";

const strikePrompt = "Otrzymujesz osobne, mocno powiększone wycinki wierszy z papierowego grafiku. Każdy wycinek ma etykietę ROW_INDEX. Oceniaj WYŁĄCZNIE dwie pierwotnie wydrukowane wartości godzinowe w kolumnach Od i Do. Dla każdego wycinka odpowiedz osobno: czy cyfry godziny rozpoczęcia są wyraźnie przecięte odręczną kreską oraz czy cyfry godziny zakończenia są wyraźnie przecięte odręczną kreską. Przekreślenie musi fizycznie przechodzić przez same cyfry obu wartości, a nie tylko obok nich. Nie uznawaj linii siatki tabeli, podkreślenia, cienia, zabrudzenia ani fragmentu sąsiedniego wiersza za skreślenie. Sprawdzaj osobno obie godziny. Jeśli choć jedna godzina jest czytelna i nieprzekreślona, ustaw dla niej false. Jeśli wycinek zawiera sąsiedni wiersz lub nie pokazuje wyraźnie obu pól godzinowych, ustaw obie wartości false i niskie confidence. Nie wymagaj rozpoznania, czy kreska jest ołówkiem czy długopisem. Nie zgaduj. Zwróć dokładnie jeden wynik dla każdego ROW_INDEX. To jest kontrola wizualna, nie odczyt godzin ani nazwisk.";

function dataUrl(buffer: Buffer) {
  return `data:image/jpeg;base64,${buffer.toString("base64")}`;
}

async function callOpenAI(key: string, messages: unknown[], schema: object, schemaName: string) {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "gpt-4.1-mini",
      temperature: 0,
      response_format: {
        type: "json_schema",
        json_schema: { name: schemaName, strict: true, schema }
      },
      messages
    })
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload?.error?.message || "Błąd analizy OpenAI.");
  const raw = payload?.choices?.[0]?.message?.content;
  if (!raw) throw new Error("OpenAI nie zwróciło danych do analizy.");
  return JSON.parse(raw);
}

function startHour(value: string | null) {
  if (!value) return null;
  const match = value.match(/^(\d{1,2}):([0-5]\d)$/);
  if (!match) return null;
  const hour = Number(match[1]);
  return hour >= 0 && hour < 24 ? hour : null;
}

export async function POST(request: NextRequest) {
  try {
    const key = process.env.OPENAI_API_KEY;
    if (!key) return NextResponse.json({ error: "Brak OPENAI_API_KEY w ustawieniach Vercel." }, { status: 500 });

    const form = await request.formData();
    const file = form.get("image");
    if (!(file instanceof File)) return NextResponse.json({ error: "Nie otrzymano zdjęcia." }, { status: 400 });
    if (!file.type.startsWith("image/")) return NextResponse.json({ error: "Plik nie jest obrazem." }, { status: 400 });
    if (file.size > 15 * 1024 * 1024) return NextResponse.json({ error: "Zdjęcie przekracza limit 15 MB." }, { status: 413 });

    const input = Buffer.from(await file.arrayBuffer());
    const normalized = await sharp(input).rotate().jpeg({ quality: 95 }).toBuffer();
    const metadata = await sharp(normalized).metadata();
    if (!metadata.width || !metadata.height) return NextResponse.json({ error: "Nie udało się odczytać wymiarów zdjęcia." }, { status: 400 });
    const width = metadata.width;
    const height = metadata.height;

    // Pass 1: scan the ENTIRE page in overlapping horizontal bands.
    const bandHeight = Math.min(height, Math.max(260, Math.round(height * 0.24)));
    const overlap = Math.min(64, Math.round(bandHeight * 0.22));
    const step = Math.max(1, bandHeight - overlap);
    const bands: Array<{ top: number; height: number; buffer: Buffer }> = [];
    for (let top = 0; top < height; top += step) {
      const currentHeight = Math.min(bandHeight, height - top);
      if (currentHeight < 90) break;
      const buffer = await sharp(normalized)
        .extract({ left: 0, top, width, height: currentHeight })
        .resize({ width: Math.min(2600, Math.max(width * 2, 1800)), withoutEnlargement: false, kernel: "lanczos3" })
        .sharpen()
        .jpeg({ quality: 96, mozjpeg: true })
        .toBuffer();
      bands.push({ top, height: currentHeight, buffer });
      if (top + currentHeight >= height) break;
    }

    const detected: Array<{
      name: string; description: string; start: string | null; end: string | null;
      excluded: boolean; confidence: number; issue: string; rowTop: number; rowBottom: number;
      globalTop: number; globalBottom: number;
    }> = [];

    for (let bandIndex = 0; bandIndex < bands.length; bandIndex++) {
      const band = bands[bandIndex];
      const result = await callOpenAI(key, [
        { role: "system", content: firstPassPrompt },
        { role: "user", content: [
          { type: "text", text: `Fragment ${bandIndex + 1} z ${bands.length}. Odczytaj KAŻDY widoczny wiersz pracownika. rowTop i rowBottom podaj względem TEGO FRAGMENTU w skali 0–1000. Nie pomijaj wierszy przy krawędziach fragmentu.` },
          { type: "image_url", image_url: { url: dataUrl(band.buffer), detail: "high" } }
        ]}
      ], firstPassSchema, "schedule_rows_segment") as {
        employees: Array<{
          name: string; description: string; start: string | null; end: string | null;
          excluded: boolean; confidence: number; issue: string; rowTop: number; rowBottom: number;
        }>
      };

      for (const employee of result.employees) {
        let localTop = Number(employee.rowTop);
        let localBottom = Number(employee.rowBottom);
        if (localTop <= 1 && localBottom <= 1) { localTop *= 1000; localBottom *= 1000; }
        const valid = Number.isFinite(localTop) && Number.isFinite(localBottom) &&
          localTop >= 0 && localBottom <= 1000 && localBottom > localTop &&
          localBottom - localTop <= 250;
        const globalTop = band.top + (valid ? Math.floor(localTop / 1000 * band.height) : 0);
        const globalBottom = band.top + (valid ? Math.ceil(localBottom / 1000 * band.height) : band.height);
        detected.push({ ...employee, globalTop, globalBottom });
      }
    }

    // Merge duplicate rows from overlapping bands; keep the clearest occurrence.
    const normalizeName = (value: string) => value.toLocaleLowerCase("pl")
      .normalize("NFD").replace(/[\\u0300-\\u036f]/g, "")
      .replace(/[^a-z0-9 ]/g, " ").replace(/\\s+/g, " ").trim();
    const merged = new Map<string, typeof detected[number]>();
    for (const employee of detected) {
      const keyName = normalizeName(employee.name);
      const key = keyName || `${employee.start ?? ""}-${employee.end ?? ""}-${employee.globalTop}`;
      const existing = merged.get(key);
      if (!existing || employee.confidence > existing.confidence) merged.set(key, employee);
    }
    const allEmployees = [...merged.values()].sort((a, b) => a.globalTop - b.globalTop);
    const first = { employees: allEmployees.map((employee) => ({
      ...employee,
      rowTop: employee.globalTop / height * 1000,
      rowBottom: employee.globalBottom / height * 1000
    })) };
    // Pass 2: physically crop every shift beginning at/after 21:00, upscale it,
    // and independently inspect the printed start/end digits for strike-throughs.
    const nightIndexes = first.employees
      .map((employee, index) => ({ employee, index }))
      .filter(({ employee }) => (startHour(employee.start) ?? -1) >= 21);

    const cropResults: Array<{ rowIndex: number; buffer: Buffer }> = [];
    for (const { employee, index } of nightIndexes) {
      // Models may return coordinates either as 0-1000 values or 0-1 fractions.
      let topValue = Number(employee.rowTop);
      let bottomValue = Number(employee.rowBottom);
      if (topValue <= 1 && bottomValue <= 1) {
        topValue *= 1000;
        bottomValue *= 1000;
      }
      let rawTop: number;
      let rawBottom: number;
      const validCoordinates =
        Number.isFinite(topValue) &&
        Number.isFinite(bottomValue) &&
        topValue >= 0 && bottomValue <= 1000 &&
        bottomValue > topValue &&
        bottomValue - topValue <= 100;
      if (validCoordinates) {
        rawTop = Math.floor((topValue / 1000) * height);
        rawBottom = Math.ceil((bottomValue / 1000) * height);
      } else {
        // Fallback: estimate row position from its order among all detected employees.
        // This is safer than silently skipping the close-up inspection.
        const rowPosition = first.employees.length > 1
          ? index / (first.employees.length - 1)
          : 0.5;
        const estimatedCenter = Math.round(height * (0.08 + rowPosition * 0.84));
        const estimatedRowHeight = Math.max(24, Math.round(height / Math.max(1, first.employees.length) * 1.35));
        rawTop = Math.max(0, estimatedCenter - Math.round(estimatedRowHeight / 2));
        rawBottom = Math.min(height, rawTop + estimatedRowHeight);
      }
      const rowHeight = Math.max(1, rawBottom - rawTop);
      const padding = Math.max(8, Math.round(rowHeight * 0.25));
      const top = Math.max(0, rawTop - padding);
      const bottom = Math.min(height, rawBottom + padding);
      const cropHeight = Math.max(1, bottom - top);
      // Keep the full row width so both time columns are guaranteed to be present.
      const buffer = await sharp(normalized)
        .extract({ left: 0, top, width, height: cropHeight })
        .resize({ width: Math.min(4096, width * 3), withoutEnlargement: false, kernel: "lanczos3" })
        .sharpen()
        .jpeg({ quality: 96, mozjpeg: true })
        .toBuffer();
      cropResults.push({ rowIndex: index, buffer });
    }

    const strikeChecks = new Map<number, { startCrossedOut: boolean; endCrossedOut: boolean; confidence: number; evidence: string }>();
    if (cropResults.length) {
      const content: Array<Record<string, unknown>> = [
        { type: "text", text: `Sprawdź skreślenia w ${cropResults.length} wycinkach. Zwróć rowIndex zgodny z etykietą przy każdym obrazie.` }
      ];
      for (const crop of cropResults) {
        content.push({ type: "text", text: `ROW_INDEX=${crop.rowIndex}` });
        content.push({ type: "image_url", image_url: { url: dataUrl(crop.buffer), detail: "high" } });
      }
      const second = await callOpenAI(key, [
        { role: "system", content: strikePrompt },
        { role: "user", content }
      ], strikeSchema, "night_shift_strike_checks") as {
        checks: Array<{
          rowIndex: number; startCrossedOut: boolean; endCrossedOut: boolean; confidence: number; evidence: string;
        }>
      };
      for (const check of second.checks) {
        strikeChecks.set(check.rowIndex, check);
      }
    }

    const employees = first.employees.map((employee, index) => {
      const hour = startHour(employee.start);
      if (hour === null || hour < 21) return employee;
      const check = strikeChecks.get(index);
      if (!check) {
        return { ...employee, excluded: false, issue: [employee.issue, "Nie udało się przygotować powiększonego wycinka — sprawdź ręcznie skreślenia."].filter(Boolean).join(" ") };
      }
      const bothCrossed = check.startCrossedOut && check.endCrossedOut && check.confidence >= 92 && check.evidence.trim().length >= 20;
      const uncertain = check.confidence < 92 || check.startCrossedOut !== check.endCrossedOut;
      if (bothCrossed) {
        return { ...employee, excluded: true, issue: [employee.issue, "Obie pierwotne godziny są wyraźnie przekreślone (pewność kontroli co najmniej 92%) — wykluczono po analizie powiększonego wycinka."].filter(Boolean).join(" ") };
      }
      if (uncertain) {
        return { ...employee, excluded: false, issue: [employee.issue, `Niepewna ocena skreśleń godzin (start: ${check.startCrossedOut ? "skreślona" : "bez pewnego skreślenia"}, koniec: ${check.endCrossedOut ? "skreślona" : "bez pewnego skreślenia"}). Wymaga sprawdzenia.`].filter(Boolean).join(" ") };
      }
      return { ...employee, excluded: false };
    });

    return NextResponse.json({
      employees,
      analysis: {
        method: "full-page-overlapping-bands-upscaled-2x-row-crop-3x-two-pass",
        sourceWidth: width,
        sourceHeight: height,
        inspectedNightRows: cropResults.length
      }
    });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Nieoczekiwany błąd analizy." }, { status: 500 });
  }
}
