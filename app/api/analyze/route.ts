import { NextRequest, NextResponse } from "next/server";
import sharp from "sharp";

export const runtime = "nodejs";
export const maxDuration = 60;

const schema = {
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
          issue: { type: "string" }
        },
        required: ["name", "description", "start", "end", "excluded", "confidence", "issue"]
      }
    }
  },
  required: ["employees"]
};

const systemPrompt = "Jesteś precyzyjnym czytnikiem papierowych grafików pracowniczych. Odczytuj wyłącznie dane widoczne na zdjęciu. Każdy pracownik to osobny wiersz tabeli. Powiąż nazwisko, opis oraz godziny według kolumn i położenia na stronie, nie według samej kolejności tekstu. Godziny zwracaj jako HH:MM. ZASADY DECYZJI: (1) UW oznacza urlop wypoczynkowy. Jeśli UW jest wpisane w kolumnie Opis LUB odręcznie w dowolnym innym miejscu wiersza pracownika, ustaw excluded=true; nie licz tej osoby. (2) Szczególna reguła dla nocnych zmian sprzątających: godzinę rozpoczęcia 21:00 lub późniejszą traktuj WYŁĄCZNIE jako warunek wstępny sprawdzenia skreśleń, NIGDY jako samodzielny powód wykluczenia. Ustaw excluded=true TYLKO wtedy, gdy w tym samym wierszu zarówno pierwotna godzina początku, JAK I pierwotna godzina końca mają wyraźną, odręcznie narysowaną linię przekreślającą cyfry (np. ukośną kreskę ołówkiem). Nie próbuj na siłę rozpoznawać materiału piszącego — liczy się widoczny znak przekreślenia przechodzący przez obie wartości godzinowe. Nie uznawaj za przekreślenie linii tabeli, cienia, zabrudzenia ani pojedynczej kreski obok cyfr. Jeśli obie wartości są przekreślone i nie ma czytelnych godzin zastępczych ani informacji o nowej zmianie, wyklucz pracownika. Nie wymagaj opisu ani oznaczenia stanowiska — reguła ma działać uniwersalnie na podstawie godzin i widocznych skreśleń. Jeśli pracownik ma np. 21:00–06:00 i żadna z tych godzin nie jest przekreślona, MUSI pozostać wliczony do flooru (excluded=false). Samo rozpoczęcie o 21:00 lub później albo zakończenie rano nigdy nie jest powodem wykluczenia. Nie stosuj tej reguły do zmian rozpoczynających się przed 21:00. Samo przekreślenie tylko jednej godziny nie wyklucza pracownika. Jeśli nie da się pewnie ocenić, czy obie wartości są przekreślone, nie wykluczaj automatycznie; oznacz wiersz do weryfikacji. (3) WP oznacza własną prośbę. Gdy WP jest widoczne przy wierszu, godziny dopisane odręcznie długopisem mają pierwszeństwo przed godzinami pierwotnymi, nawet jeśli pierwotne nie są przekreślone. (4) AZG oznacza akceptację zmiany godzin. Gdy AZG jest widoczne przy wierszu, godziny dopisane długopisem mają pierwszeństwo przed pierwotnymi, nawet jeśli pierwotne nie są przekreślone. (5) Odręcznie dopisana litera N w dowolnym miejscu wiersza oznacza excluded=true. Nie traktuj litery N występującej w nazwisku, druku, nagłówku ani innym zwykłym tekście jako oznaczenia. (6) UW i N wykluczają pracownika niezależnie od wpisanych godzin. Oznaczenia WP/AZG nie wykluczają pracownika — służą do wyboru właściwych godzin. Przy poprawkach wybieraj godziny zapisane długopisem; nie uznawaj zwykłego skreślenia ołówkiem za nową godzinę. Jeśli nie da się pewnie odróżnić poprawki długopisem od pierwotnego wpisu, zwróć null dla niepewnej godziny i opisz problem w issue zamiast zgadywać. Godziny nieczytelne lub skreślone bez jednoznacznej poprawki zwracaj jako null. Dodatkowe segmenty godzin wpisz w issue i nie zgaduj. Nadal wykluczaj osoby, których opis zawiera kody kons, kz1, kz2, kz3, Pw lub pwsp (bez rozróżniania wielkości liter). W polach start/end zwracaj godziny efektywne po zastosowaniu powyższych reguł. W polu description zachowaj rozpoznane oznaczenia UW/WP/AZG/N i istotne adnotacje. W polu issue krótko podaj, dlaczego wiersz wymaga sprawdzenia lub został wykluczony. confidence to ocena 0-100. Nie twórz wierszy z nagłówków ani sum.";

async function analyzeSegment(key: string, image: Buffer, segmentNumber: number, totalSegments: number) {
  const dataUrl = `data:image/jpeg;base64,${image.toString("base64")}`;
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "gpt-4.1-mini",
      temperature: 0,
      response_format: {
        type: "json_schema",
        json_schema: { name: "schedule_segment_reading", strict: true, schema }
      },
      messages: [
        { role: "system", content: systemPrompt },
        {
          role: "user",
          content: [
            { type: "text", text: `To jest powiększony fragment ${segmentNumber} z ${totalSegments} jednego grafiku. Odczytaj każdy wiersz pracownika widoczny na tym fragmencie. Nie dopisuj pracowników spoza fragmentu. Jeśli górny lub dolny wiersz jest ucięty, zwróć go tylko wtedy, gdy da się pewnie odczytać jego nazwisko i przypisane godziny; w przeciwnym razie pomiń go, aby nie tworzyć błędnego rekordu. Zwróć szczególną uwagę na cienkie, ukośne skreślenia przechodzące przez cyfry w kolumnach Od i Do. Nie uznawaj granic tabeli za skreślenia.` },
            { type: "image_url", image_url: { url: dataUrl, detail: "high" } }
          ]
        }
      ]
    })
  });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload?.error?.message || `Błąd OpenAI podczas analizy fragmentu ${segmentNumber}.`);
  const raw = payload?.choices?.[0]?.message?.content;
  if (!raw) throw new Error(`Brak danych z analizy fragmentu ${segmentNumber}.`);
  return JSON.parse(raw) as { employees: Array<{
    name: string; description: string; start: string | null; end: string | null;
    excluded: boolean; confidence: number; issue: string;
  }> };
}

function normalizeName(value: string) {
  return value.toLocaleLowerCase("pl").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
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
    const base = sharp(input).rotate();
    const metadata = await base.metadata();
    if (!metadata.width || !metadata.height) return NextResponse.json({ error: "Nie udało się odczytać wymiarów zdjęcia." }, { status: 400 });

    const width = metadata.width;
    const height = metadata.height;
    const segmentCount = height >= 1500 ? 4 : height >= 900 ? 3 : 2;
    const segmentHeight = Math.min(height, Math.ceil(height / segmentCount * 1.16));
    const positions = Array.from({ length: segmentCount }, (_, index) =>
      Math.round(index * (height - segmentHeight) / Math.max(1, segmentCount - 1))
    );

    const crops = await Promise.all(positions.map(async (top) =>
      sharp(input).rotate().extract({ left: 0, top, width, height: segmentHeight })
        .jpeg({ quality: 92, mozjpeg: true }).toBuffer()
    ));

    const results = await Promise.all(crops.map((crop, index) =>
      analyzeSegment(key, crop, index + 1, crops.length)
    ));

    const combined = results.flatMap((result) => result.employees);
    const deduplicated = new Map<string, typeof combined[number]>();
    for (const employee of combined) {
      const keyName = normalizeName(employee.name);
      if (!keyName) continue;
      const previous = deduplicated.get(keyName);
      if (!previous) {
        deduplicated.set(keyName, employee);
        continue;
      }
      const preferred = employee.confidence > previous.confidence ? employee : previous;
      const other = preferred === employee ? previous : employee;
      deduplicated.set(keyName, {
        ...preferred,
        start: preferred.start ?? other.start,
        end: preferred.end ?? other.end,
        description: preferred.description || other.description,
        issue: preferred.issue || other.issue
      });
    }

    return NextResponse.json({
      employees: Array.from(deduplicated.values()),
      analysis: { segments: crops.length, sourceWidth: width, sourceHeight: height }
    });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Nieoczekiwany błąd analizy." }, { status: 500 });
  }
}
