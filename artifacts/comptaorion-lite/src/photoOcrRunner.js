import workerPath from 'tesseract.js/dist/worker.min.js?url';
import corePath from 'tesseract.js-core/tesseract-core-lstm.wasm.js?url';
import coreSimdPath from 'tesseract.js-core/tesseract-core-simd-lstm.wasm.js?url';
import frenchDataPath from '@tesseract.js-data/fra/4.0.0_best_int/fra.traineddata.gz?url';
import { parsePhotoText } from './photoOcr.js';

let frenchDataPromise = null;

async function sha256(file) {
  const bytes = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function supportsSimd() {
  try {
    return WebAssembly.validate(new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123,
      3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
    ]));
  } catch {
    return false;
  }
}

async function loadFrenchData() {
  if (!frenchDataPromise) {
    frenchDataPromise = fetch(frenchDataPath)
      .then(async (response) => {
        if (!response.ok) throw new Error('language-data');
        return new Uint8Array(await response.arrayBuffer());
      })
      .catch((error) => {
        frenchDataPromise = null;
        throw error;
      });
  }
  return frenchDataPromise;
}

async function preprocess(file) {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return file;
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    const longest = Math.max(bitmap.width, bitmap.height);
    const scale = longest > 2400 ? 2400 / longest : longest < 1400 ? Math.min(2, 1400 / longest) : 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return file;
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    const pixels = image.data;
    for (let i = 0; i < pixels.length; i += 4) {
      const gray = 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2];
      const contrasted = Math.max(0, Math.min(255, (gray - 128) * 1.18 + 128));
      pixels[i] = contrasted;
      pixels[i + 1] = contrasted;
      pixels[i + 2] = contrasted;
    }
    context.putImageData(image, 0, 0);
    return canvas;
  } catch {
    return file;
  } finally {
    bitmap?.close?.();
  }
}

function resultScore(result, parsed) {
  const text = result?.data?.text || '';
  const confidence = Number(result?.data?.confidence || 0);
  const fields = [parsed.draft.montant, parsed.draft.dateDepense, parsed.draft.reference, parsed.draft.fournisseur]
    .filter((value) => value !== null && value !== '').length;
  return confidence + fields * 18 + Math.min(25, text.trim().length / 20);
}

export async function recognizePhotoLocally(file, { defaultCurrency = 'XOF', onProgress } = {}) {
  const [hash, frenchData, prepared, tesseract] = await Promise.all([
    sha256(file),
    loadFrenchData(),
    preprocess(file),
    import('tesseract.js'),
  ]);

  const worker = await tesseract.createWorker(
    [{ code: 'fra', data: frenchData }],
    1,
    {
      workerPath,
      corePath: supportsSimd() ? coreSimdPath : corePath,
      cacheMethod: 'none',
      logger: (message) => {
        if (message.status === 'recognizing text') onProgress?.(Math.round((message.progress || 0) * 100));
      },
    },
  );

  try {
    await worker.setParameters({
      tessedit_pageseg_mode: '6',
      preserve_interword_spaces: '1',
    });
    const first = await worker.recognize(prepared);
    const firstParsed = parsePhotoText(first.data.text, { defaultCurrency });
    let chosen = first;
    let parsed = firstParsed;

    // Une seconde lecture sur l’image originale seulement si le prétraitement
    // semble avoir nui à la reconnaissance.
    if (prepared !== file && (Number(first.data.confidence || 0) < 55 || !firstParsed.draft.montant || !firstParsed.draft.dateDepense)) {
      const second = await worker.recognize(file);
      const secondParsed = parsePhotoText(second.data.text, { defaultCurrency });
      if (resultScore(second, secondParsed) > resultScore(first, firstParsed)) {
        chosen = second;
        parsed = secondParsed;
      }
    }

    const confidence = Number(chosen.data.confidence || 0);
    const warnings = [...parsed.warnings];
    if (confidence > 0 && confidence < 55) {
      warnings.unshift('La photo semble difficile à lire ; comparez chaque champ avec la pièce.');
    }
    return { hash, draft: parsed.draft, warnings, confidence };
  } finally {
    await worker.terminate().catch(() => {});
  }
}
