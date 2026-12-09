/**
 * Turns the web report form into the API's report-create request.
 *
 * The API wants numeric infraction/vehicle-type ids, a `location` object,
 * `incident_datetime` and a client-generated `id`, and it only takes evidence
 * inline (one image, processed and stored by the server) or through
 * presigned uploads attached afterwards. The form keeps codes and local
 * files, so this module bridges the two.
 */
import { api } from '@/lib/api';
import type { ReportFormData, EvidenceFile } from '@/hooks/use-report-form';

type Catalogue = { id: number; code: string }[];

interface CreatedReport {
  id: string;
  short_id: string;
}

export interface SubmitResult {
  report: CreatedReport;
  /** Extra evidence files that could not be attached. */
  failedEvidence: number;
}

/** Random (version 4) UUID; crypto.randomUUID needs a secure context. */
export function generateReportId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (typeof c?.randomUUID === 'function') {
    return c.randomUUID();
  }
  const b = new Uint8Array(16);
  c?.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function items(raw: unknown): Catalogue {
  if (Array.isArray(raw)) return raw as Catalogue;
  return ((raw as { items?: Catalogue })?.items ?? []) as Catalogue;
}

async function idForCode(path: string, code: string): Promise<number | undefined> {
  const list = items(await api.get<unknown>(path));
  const wanted = code.trim().toUpperCase();
  return list.find((entry) => entry.code?.toUpperCase() === wanted)?.id;
}

// The form offers a few categories the API does not have.
const CATEGORY_TO_API: Record<string, string | undefined> = {
  private: 'private',
  public: 'public',
  taxi: 'public',
  diplomatic: 'diplomatic',
  commercial: 'commercial',
};

const MAX_SIDE = 1920;
const INLINE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

function readAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',', 2)[1] ?? '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** JPEG of at most MAX_SIDE pixels, so the request stays small. */
async function compressImage(file: File): Promise<{ base64: string; type: string } | null> {
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.85),
    );
    if (!blob) return null;
    return { base64: await readAsBase64(blob), type: 'image/jpeg' };
  } catch {
    // Formats the browser cannot decode (e.g. HEIC in Chrome).
    if (INLINE_TYPES.includes(file.type) && file.size <= 8 * 1024 * 1024) {
      return { base64: await readAsBase64(file), type: file.type };
    }
    return null;
  }
}

async function attachUploadedEvidence(reportId: string, evidence: EvidenceFile): Promise<void> {
  const contentType = evidence.file.type || (evidence.type === 'video' ? 'video/mp4' : 'image/jpeg');
  const presign = await api.post<{ upload_url: string; public_url: string }>('/uploads/presign', {
    filename: evidence.file.name || `evidence-${evidence.id}`,
    content_type: contentType,
    file_size: evidence.file.size,
  });
  const put = await fetch(presign.upload_url, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    body: evidence.file,
  });
  if (!put.ok) throw new Error(`Upload failed (${put.status})`);
  const params = new URLSearchParams({
    evidence_type: evidence.type,
    url: presign.public_url,
    mime_type: contentType,
    file_size: String(evidence.file.size),
  });
  await api.post(`/reports/${reportId}/evidence?${params.toString()}`);
}

/**
 * Creates the report. Pass the same `reportId` when retrying the same
 * submission: the API then returns the stored report instead of a duplicate.
 */
export async function submitReport(
  form: ReportFormData,
  evidences: EvidenceFile[],
  reportId: string,
): Promise<SubmitResult> {
  const [infractionId, vehicleTypeId] = await Promise.all([
    idForCode('/infractions', form.infractionCode),
    form.vehicleType ? idForCode('/vehicle-types', String(form.vehicleType)) : undefined,
  ]);
  if (infractionId === undefined) {
    throw new Error(`Unknown infraction ${form.infractionCode}`);
  }

  const images = evidences.filter((e) => e.type === 'image');
  const main = images[0];
  const inline = main ? await compressImage(main.file) : null;

  const report = await api.post<CreatedReport>('/reports', {
    id: reportId,
    infraction_id: infractionId,
    vehicle_plate: form.vehiclePlate.trim() || undefined,
    vehicle_type_id: vehicleTypeId,
    vehicle_category: CATEGORY_TO_API[form.vehicleCategory] ?? undefined,
    location: {
      lat: form.latitude,
      lon: form.longitude,
      address: form.address || undefined,
    },
    incident_datetime: form.incidentDateTime || new Date().toISOString(),
    source: 'web',
    evidence_image_base64: inline?.base64,
    evidence_media_type: inline?.type,
  });

  const rest = evidences.filter((e) => !(inline && e === main));
  const results = await Promise.allSettled(rest.map((e) => attachUploadedEvidence(report.id, e)));
  return {
    report,
    failedEvidence: results.filter((r) => r.status === 'rejected').length,
  };
}

/** Readable message from an API error (FastAPI sends `detail`). */
export function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error) return error.message;
  const detail = (error as { detail?: unknown })?.detail;
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail) && detail[0]?.msg) return String(detail[0].msg);
  const message = (error as { message?: unknown })?.message;
  return typeof message === 'string' ? message : fallback;
}
