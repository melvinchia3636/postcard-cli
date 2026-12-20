#!/usr/bin/env bun
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  autocomplete,
  cancel,
  confirm,
  intro,
  isCancel,
  log,
  note,
  outro,
  select,
  spinner,
  text,
} from "@clack/prompts";
import { CURRENCIES } from "./currencies.ts";
import {
  ingestPostcard,
  type AcquisitionMethod,
  type IngestResult,
} from "./ingest.ts";
import { promptLocation, type PlaceLocation } from "./places.ts";
import { scanPostcard } from "./scan.ts";

const ACQUISITION_METHOD_OPTIONS: Array<{
  value: AcquisitionMethod;
  label: string;
}> = [
  { value: "bought", label: "Bought" },
  { value: "free", label: "Free" },
  { value: "gifted", label: "Gifted" },
];

const CURRENCY_OPTIONS = Object.entries(CURRENCIES).map(([code, name]) => ({
  value: code,
  label: `${code} - ${name}`,
}));

const HELP = `
postcard-ingest — scan and ingest a postcard into the collection

Usage:
  postcard-ingest ingest                  Interactive scan + upload flow
  postcard-ingest scan [file.png]         Scan only and save a PNG
                                          (default: next number in ~/Downloads)
  postcard-ingest --help                  Show this help

Scanning captures directly from the scanner, auto-cropped and straightened.

Environment (loaded from .env next to this project):
  POSTCARD_INGEST_TOKEN     Token sent with the multipart upload
  GOOGLE_MAPS_API_KEY       Google Places API (New) key for location search
`;

// Load the project's .env regardless of the current working directory,
// so the CLI can be run from anywhere (e.g. via a symlink in ~/.local/bin).
function loadDotEnv() {
  const envPath = path.resolve(import.meta.dir, "..", ".env");
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, "utf8");
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}
loadDotEnv();

async function scanSide(
  side: "front" | "back",
  outDir: string,
): Promise<string | null> {
  const ready = await confirm({
    message: `Place the ${side.toUpperCase()} of the postcard on the scanner, then confirm to scan`,
    initialValue: true,
  });
  if (isCancel(ready) || !ready) return null;

  const s = spinner();
  s.start(`Scanning ${side}`);
  try {
    const file = await scanPostcard({ dir: outDir, dpi: 300, rotationCCW: 90 });
    s.stop(`${side[0].toUpperCase()}${side.slice(1)} scanned`);
    return file;
  } catch (err) {
    s.stop(`Scanning ${side} failed`);
    throw err;
  }
}

function todayLocalISO(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function validateDate(value: string): string | undefined {
  const v = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return "Use YYYY-MM-DD format";
  const [y, m, d] = v.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return "Not a valid calendar date";
  }
  return undefined;
}

function validatePrice(value: string): string | undefined {
  const v = value.trim();
  if (v === "") return "Price is required";
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return "Enter a number greater than 0";
  return undefined;
}

function printResult(result: IngestResult) {
  if (result.ok) {
    process.stdout.write(`\n\x1b[32m● Success — HTTP ${result.status} ${result.statusText}\x1b[39m\n`);
    return;
  }
  process.stdout.write(`\n\x1b[31m● Failed — HTTP ${result.status} ${result.statusText}\x1b[39m\n`);
  if (result.json !== undefined) {
    process.stdout.write(JSON.stringify(result.json, null, 2) + "\n");
  } else if (result.body.trim()) {
    process.stdout.write(result.body.trim() + "\n");
  }
}

function expandOutPath(raw: string): string {
  let p = raw.trim();
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
    p = p.slice(1, -1);
  }
  p = p.replace(/\\ /g, " ");
  if (p === "~") p = os.homedir();
  else if (p.startsWith("~/")) p = path.join(os.homedir(), p.slice(2));
  let full = path.resolve(p);
  if (!full.toLowerCase().endsWith(".png")) full += ".png";
  return full;
}

async function scanOnly(args: string[]) {
  if (args.length > 1) {
    console.error("Usage: postcard-ingest scan [file.png]");
    process.exit(2);
  }

  const target = args[0] ? expandOutPath(args[0]) : null;
  intro("Postcard scan");

  const ready = await confirm({
    message: "Place the postcard on the scanner, then confirm to scan",
    initialValue: true,
  });
  if (isCancel(ready) || !ready) return cancel("Cancelled");

  const s = spinner();
  s.start("Scanning");
  let saved = "";
  try {
    if (target) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "postcard-scan-"));
      try {
        const tmpFile = await scanPostcard({ dir: tmpDir, dpi: 300, rotationCCW: 90 });
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.renameSync(tmpFile, target);
        saved = target;
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    } else {
      const dir = path.join(os.homedir(), "Downloads");
      fs.mkdirSync(dir, { recursive: true });
      saved = await scanPostcard({ dir, dpi: 300, rotationCCW: 90 });
    }
  } catch (err) {
    s.stop("Scanning failed");
    throw err;
  }
  s.stop("Scanned");
  outro(`Saved ${saved}`);
}

async function ingestFlow() {
  const token = process.env.POSTCARD_INGEST_TOKEN;
  if (!token) {
    console.error("POSTCARD_INGEST_TOKEN is not set (check .env)");
    process.exit(1);
  }
  if (!process.env.GOOGLE_MAPS_API_KEY) {
    console.error("GOOGLE_MAPS_API_KEY is not set (check .env)");
    process.exit(1);
  }

  const scanDir = fs.mkdtempSync(path.join(os.tmpdir(), "postcard-cli-"));
  const cleanup = () => {
    try {
      fs.rmSync(scanDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  };

  try {
    intro("Postcard ingest");

    // 1. Scan front and back directly from the scanner.
    const frontImage = await scanSide("front", scanDir);
    if (frontImage === null) return cancel("Cancelled");
    const backImage = await scanSide("back", scanDir);
    if (backImage === null) return cancel("Cancelled");

    // 2. Size
    const size = await select({
      message: "Size",
      options: [
        { value: "5", label: "5" },
        { value: "6", label: "6" },
        { value: "7", label: "7" },
      ],
    });
    if (isCancel(size)) return cancel("Cancelled");

    // 3. Material
    const material = await select({
      message: "Material",
      options: [
        { value: "paper", label: "Paper" },
        { value: "wood", label: "Wood" },
        { value: "metal", label: "Metal" },
      ],
    });
    if (isCancel(material)) return cancel("Cancelled");

    // 4. Acquired date
    const acquiredDate = await text({
      message: "Acquired date (YYYY-MM-DD)",
      initialValue: todayLocalISO(),
      placeholder: todayLocalISO(),
      validate(value) {
        return validateDate(value ?? "");
      },
    });
    if (isCancel(acquiredDate)) return cancel("Cancelled");

    // 5. Subject: location or topic
    const isLocation = await confirm({
      message: "Does this postcard represent a location?",
      initialValue: true,
    });
    if (isCancel(isLocation)) return cancel("Cancelled");

    let location: PlaceLocation | null = null;
    let topic: string | null = null;
    if (isLocation) {
      location = await promptLocation();
      if (location === null) return cancel("Cancelled");
    } else {
      const topicInput = await text({
        message: "Topic",
        placeholder: "e.g. Architecture",
        validate(value) {
          return (value ?? "").trim() === "" ? "Topic is required" : undefined;
        },
      });
      if (isCancel(topicInput)) return cancel("Cancelled");
      topic = String(topicInput).trim();
    }

    // 6. Optional place of acquisition
    const addAcquisitionLocation = await confirm({
      message: "Add a place of acquisition?",
      initialValue: false,
    });
    if (isCancel(addAcquisitionLocation)) return cancel("Cancelled");

    let acquisitionLocation: PlaceLocation | null = null;
    if (addAcquisitionLocation) {
      acquisitionLocation = await promptLocation("Place of acquisition");
      if (acquisitionLocation === null) return cancel("Cancelled");
    }

    // 7. Acquisition method
    const acquisitionMethod = await select<AcquisitionMethod>({
      message: "Acquisition method",
      initialValue: "bought",
      options: ACQUISITION_METHOD_OPTIONS,
    });
    if (isCancel(acquisitionMethod)) return cancel("Cancelled");

    // 8. Price and currency (only when bought)
    let price: number | null = null;
    let currency: string | null = null;
    if (acquisitionMethod === "bought") {
      const priceInput = await text({
        message: "Price",
        placeholder: "e.g. 2.50",
        validate(value) {
          return validatePrice(value ?? "");
        },
      });
      if (isCancel(priceInput)) return cancel("Cancelled");
      price = Number(priceInput.trim());

      const currencyCode = await autocomplete({
        message: "Currency",
        options: CURRENCY_OPTIONS,
        placeholder: "Type to search currencies...",
        maxItems: 8,
        filter(search, option) {
          const q = search.trim().toLowerCase();
          if (!q) return true;
          return `${option.value} ${option.label ?? ""}`.toLowerCase().includes(q);
        },
      });
      if (isCancel(currencyCode)) return cancel("Cancelled");
      currency = String(currencyCode);
    }

    const acquisitionMethodLabel =
      ACQUISITION_METHOD_OPTIONS.find((o) => o.value === acquisitionMethod)?.label ??
      acquisitionMethod;

    // 9. Confirm
    const summary = [
      `Front:       scanned (${frontImage})`,
      `Back:        scanned (${backImage})`,
      `Size:        ${size}`,
      `Material:    ${material}`,
      `Acquired:    ${String(acquiredDate).trim()}`,
      ...(isLocation && location
        ? [
            `Location:    ${location.name}, ${location.formattedAddress}`,
            `             ${location.location.latitude}, ${location.location.longitude}`,
          ]
        : [`Topic:       ${topic}`]),
      `Method:      ${acquisitionMethodLabel}`,
      ...(acquisitionLocation
        ? [
            `Acquired at: ${acquisitionLocation.name}, ${acquisitionLocation.formattedAddress}`,
            `             ${acquisitionLocation.location.latitude}, ${acquisitionLocation.location.longitude}`,
          ]
        : []),
      ...(price !== null
        ? [`Price:       ${price}${currency ? ` ${currency}` : ""}`]
        : currency
          ? [`Currency:    ${currency}`]
          : []),
    ].join("\n");
    note(summary, "Review");

    const proceed = await confirm({ message: "Upload this postcard?" });
    if (isCancel(proceed) || !proceed) return cancel("Cancelled");

    // 10. Upload
    const s = spinner();
    s.start("Uploading postcard");
    let result: IngestResult;
    try {
      result = await ingestPostcard({
        token,
        frontImage,
        backImage,
        size: String(size),
        material: String(material),
        acquiredDate: String(acquiredDate).trim(),
        isLocation,
        location,
        topic,
        acquisitionLocation,
        acquisitionMethod,
        price,
        currency,
      });
    } catch (err) {
      s.stop("Upload failed");
      log.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    }
    s.stop(result.ok ? "Uploaded" : "Server rejected the upload");
    printResult(result);

    if (result.ok) {
      outro("Postcard ingested.");
    } else {
      process.exit(1);
    }
  } finally {
    cleanup();
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(HELP.trimStart());
    return;
  }
  const command = args[0];
  if (!command) {
    process.stdout.write(HELP.trimStart());
    return;
  }
  if (command === "scan") {
    await scanOnly(args.slice(1));
    return;
  }
  if (command === "ingest") {
    if (args.length > 1) {
      console.error(`Unknown argument: ${args[1]}\n`);
      process.stdout.write(HELP.trimStart());
      process.exit(2);
    }
    await ingestFlow();
    return;
  }
  console.error(`Unknown command: ${command}\n`);
  process.stdout.write(HELP.trimStart());
  process.exit(2);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
