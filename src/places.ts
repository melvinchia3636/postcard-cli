import readline from "node:readline";

export interface PlaceLocation {
  name: string;
  formattedAddress: string;
  location: {
    latitude: number;
    longitude: number;
  };
}

interface Prediction {
  placeId: string;
  mainText: string;
  secondaryText: string;
}

const AUTOCOMPLETE_URL = "https://places.googleapis.com/v1/places:autocomplete";
const PLACES_URL = "https://places.googleapis.com/v1/places";
const DEBOUNCE_MS = 300;

function apiKey(): string {
  const key = process.env.GOOGLE_MAPS_API_KEY;
  if (!key) {
    throw new Error("GOOGLE_MAPS_API_KEY is not set (check .env)");
  }
  return key;
}

async function apiError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: string; status?: string } };
    if (body?.error?.message) {
      return `${body.error.status ?? res.status}: ${body.error.message}`;
    }
  } catch {
    // ignore parse failures
  }
  return `HTTP ${res.status} ${res.statusText}`.trim();
}

async function searchPlaces(query: string, signal: AbortSignal): Promise<Prediction[]> {
  const res = await fetch(AUTOCOMPLETE_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": apiKey(),
    },
    body: JSON.stringify({ input: query }),
    signal,
  });
  if (!res.ok) {
    throw new Error(await apiError(res));
  }
  const data = (await res.json()) as {
    suggestions?: Array<{
      placePrediction?: {
        placeId?: string;
        text?: { text?: string };
        structuredFormat?: {
          mainText?: { text?: string };
          secondaryText?: { text?: string };
        };
      };
    }>;
  };
  return (data.suggestions ?? [])
    .map((s) => s.placePrediction)
    .filter((p): p is NonNullable<typeof p> => Boolean(p?.placeId))
    .map((p) => {
      const mainText = p.structuredFormat?.mainText?.text ?? p.text?.text ?? "";
      const secondaryText = p.structuredFormat?.secondaryText?.text ?? "";
      return { placeId: p.placeId as string, mainText, secondaryText };
    });
}

export async function getPlaceDetails(placeId: string): Promise<PlaceLocation> {
  const res = await fetch(`${PLACES_URL}/${encodeURIComponent(placeId)}`, {
    headers: {
      "X-Goog-Api-Key": apiKey(),
      "X-Goog-FieldMask": "displayName,formattedAddress,location",
    },
  });
  if (!res.ok) {
    throw new Error(await apiError(res));
  }
  const data = (await res.json()) as {
    displayName?: { text?: string };
    formattedAddress?: string;
    location?: { latitude?: number; longitude?: number };
  };
  if (
    !data.displayName?.text ||
    !data.formattedAddress ||
    typeof data.location?.latitude !== "number" ||
    typeof data.location?.longitude !== "number"
  ) {
    throw new Error("Place details response is missing required fields");
  }
  return {
    name: data.displayName.text,
    formattedAddress: data.formattedAddress,
    location: {
      latitude: data.location.latitude,
      longitude: data.location.longitude,
    },
  };
}

/**
 * Debounced Google Places autocomplete prompt.
 * Resolves to the chosen place, or null if the user pressed Esc / Ctrl-C.
 */
export function promptLocation(label = "Location"): Promise<PlaceLocation | null> {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error("Location prompt requires an interactive terminal"));
      return;
    }

    let query = "";
    let predictions: Prediction[] = [];
    let selected = 0;
    let loading = false;
    let errorMessage: string | null = null;
    let searchedQuery = "";
    let renderedLines = 0;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;
    let requestSeq = 0;
    let done = false;

    const out = process.stdout;
    const BAR = "\x1b[36m◆\x1b[39m";
    const DIM = "\x1b[2m";
    const DIM_OFF = "\x1b[22m";
    const CYAN = "\x1b[36m";
    const OFF = "\x1b[39m";

    function clearRendered() {
      if (renderedLines > 0) {
        out.write(`\x1b[${renderedLines}A\x1b[J`);
        renderedLines = 0;
      }
    }

    function render() {
      if (done) return;
      clearRendered();
      const lines: string[] = [];
      lines.push(`${BAR}  ${label} ${query}\x1b[7m \x1b[27m`);

      if (errorMessage) {
        lines.push(`│  \x1b[31m⚠ ${errorMessage}\x1b[39m`);
      }
      if (loading) {
        lines.push(`│  ${DIM}Searching…${DIM_OFF}`);
      } else if (predictions.length > 0) {
        const visible = predictions.slice(0, 7);
        visible.forEach((p, i) => {
          const sub = p.secondaryText ? ` ${DIM}${p.secondaryText}${DIM_OFF}` : "";
          if (i === selected) {
            lines.push(`│  ${CYAN}●${OFF} ${p.mainText}${sub}`);
          } else {
            lines.push(`│  ○ ${p.mainText}${sub}`);
          }
        });
        lines.push(`│  ${DIM}↑/↓ select · enter confirm · esc cancel${DIM_OFF}`);
      } else if (query.trim().length >= 2 && searchedQuery === query.trim()) {
        lines.push(`│  ${DIM}No places found — keep typing${DIM_OFF}`);
      } else if (query.length > 0) {
        lines.push(`│  ${DIM}Type at least 2 characters…${DIM_OFF}`);
      }

      out.write(lines.join("\n") + "\n");
      renderedLines = lines.length;
    }

    function cleanup() {
      if (debounceTimer) clearTimeout(debounceTimer);
      controller?.abort();
      process.stdin.removeListener("keypress", onKeypress);
      if (process.stdin.isTTY) {
        try {
          process.stdin.setRawMode(false);
        } catch {
          // ignore
        }
      }
      process.stdin.pause();
    }

    function finish(result: PlaceLocation | null) {
      if (done) return;
      done = true;
      cleanup();
      clearRendered();
      if (result) {
        out.write(`${BAR}  ${label} ${result.name}, ${result.formattedAddress}\n`);
      } else {
        out.write(`${BAR}  ${label} ${DIM}cancelled${DIM_OFF}\n`);
      }
      resolve(result);
    }

    function scheduleSearch() {
      if (debounceTimer) clearTimeout(debounceTimer);
      controller?.abort();
      controller = null;
      loading = false;
      errorMessage = null;

      const q = query.trim();
      if (q.length < 2) {
        predictions = [];
        selected = 0;
        searchedQuery = "";
        render();
        return;
      }

      render();
      debounceTimer = setTimeout(() => {
        const seq = ++requestSeq;
        const ac = new AbortController();
        controller = ac;
        loading = true;
        render();

        searchPlaces(q, ac.signal)
          .then((results) => {
            if (done || seq !== requestSeq) return;
            predictions = results;
            selected = 0;
            searchedQuery = q;
            loading = false;
            errorMessage = null;
            render();
          })
          .catch((err: unknown) => {
            if (done || seq !== requestSeq) return;
            if (err instanceof DOMException && err.name === "AbortError") return;
            predictions = [];
            selected = 0;
            searchedQuery = q;
            loading = false;
            errorMessage = err instanceof Error ? err.message : String(err);
            render();
          });
      }, DEBOUNCE_MS);
    }

    async function choose(p: Prediction) {
      if (done) return;
      if (debounceTimer) clearTimeout(debounceTimer);
      controller?.abort();
      loading = true;
      errorMessage = null;
      predictions = [];
      query = "";
      render();
      out.write(`${BAR}  ${label} ${query || p.mainText} ${DIM}loading place details…${DIM_OFF}\n`);
      renderedLines += 1;
      try {
        const place = await getPlaceDetails(p.placeId);
        finish(place);
      } catch (err) {
        if (done) return;
        loading = false;
        errorMessage = err instanceof Error ? err.message : String(err);
        query = p.mainText;
        searchedQuery = "";
        render();
      }
    }

    function onKeypress(str: string | undefined, key: readline.Key) {
      if (done) return;

      if (key?.ctrl && key.name === "c") {
        finish(null);
        return;
      }
      if (key?.name === "escape") {
        finish(null);
        return;
      }

      if (key?.name === "return" || key?.name === "enter") {
        if (predictions.length > 0 && !loading) {
          void choose(predictions[selected]);
        }
        return;
      }

      if (key?.name === "up") {
        if (predictions.length > 0) {
          const count = Math.min(predictions.length, 7);
          selected = (selected - 1 + count) % count;
          render();
        }
        return;
      }
      if (key?.name === "down") {
        if (predictions.length > 0) {
          const count = Math.min(predictions.length, 7);
          selected = (selected + 1) % count;
          render();
        }
        return;
      }
      if (key?.name === "backspace") {
        if (query.length > 0) {
          const chars = Array.from(query);
          chars.pop();
          query = chars.join("");
          predictions = [];
          selected = 0;
          scheduleSearch();
        }
        return;
      }
      if (key?.name === "delete") {
        return;
      }

      // Printable characters (ignore control/meta combos and escape sequences)
      if (str && !key?.ctrl && !key?.meta && !key?.sequence?.startsWith("\x1b")) {
        query += str;
        predictions = [];
        selected = 0;
        scheduleSearch();
      }
    }

    // Leave a blank line above the prompt, matching clack's built-in prompt spacing.
    out.write("\n");

    // Draw the initial prompt and start listening.
    render();
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("keypress", onKeypress);
  });
}
