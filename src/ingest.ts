import { basename as baseName } from "node:path";

export const INGEST_URL = "https://d09kkw9e24ge.melvinchia.dev/postcards/entries/ingest";

export type AcquisitionMethod = "bought" | "free" | "gifted";

export interface IngestPayload {
  token: string;
  frontImage: string;
  backImage: string;
  size: string;
  material: string;
  acquiredDate: string;
  isLocation: boolean;
  location?: unknown | null;
  topic?: string | null;
  acquisitionLocation?: unknown | null;
  acquisitionMethod?: AcquisitionMethod | null;
  price?: number | null;
  currency?: string | null;
}

export interface IngestResult {
  ok: boolean;
  status: number;
  statusText: string;
  body: string;
  json: unknown;
}

export async function ingestPostcard(payload: IngestPayload): Promise<IngestResult> {
  const form = new FormData();
  form.append("token", payload.token);
  form.append("front_image", Bun.file(payload.frontImage), baseName(payload.frontImage));
  form.append("back_image", Bun.file(payload.backImage), baseName(payload.backImage));
  form.append("size", payload.size);
  form.append("material", payload.material);
  form.append("acquired_date", payload.acquiredDate);
  form.append("is_location", payload.isLocation ? "true" : "false");
  if (payload.location !== undefined && payload.location !== null) {
    form.append("location", JSON.stringify(payload.location));
  }
  if (payload.topic) {
    form.append("topic", payload.topic);
  }
  if (payload.acquisitionLocation !== undefined && payload.acquisitionLocation !== null) {
    form.append("acquisition_location", JSON.stringify(payload.acquisitionLocation));
  }
  if (payload.acquisitionMethod) {
    form.append("acquisition_method", payload.acquisitionMethod);
  }
  if (payload.price !== undefined && payload.price !== null) {
    form.append("price", String(payload.price));
  }
  if (payload.currency) {
    form.append("currency", payload.currency);
  }

  const res = await fetch(INGEST_URL, {
    method: "POST",
    body: form,
  });

  const body = await res.text();
  let json: unknown = undefined;
  try {
    json = JSON.parse(body);
  } catch {
    // keep raw text
  }

  return {
    ok: res.ok,
    status: res.status,
    statusText: res.statusText,
    body,
    json,
  };
}
